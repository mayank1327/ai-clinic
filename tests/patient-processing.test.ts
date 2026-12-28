import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { createPool } from "../src/db";
import { migrate } from "../src/migrate";
import { calendarDate } from "../src/pipeline/dates";
import { createProtector } from "../src/pipeline/privacy";
import { startPatients } from "../src/pipeline/patients";
import type { CsvRecord } from "../src/pipeline/intake";

const pool = createPool();
const key = randomBytes(32).toString("hex");
const protector = createProtector(key);
let db: PoolClient;
let runId: string;

async function newRun(): Promise<string> {
  const result = await db.query("INSERT INTO pipeline_runs DEFAULT VALUES RETURNING run_id");
  return result.rows[0].run_id;
}

beforeAll(async () => {
  const result = await pool.query("SELECT current_database() AS name");
  if (result.rows[0].name !== "clinic_test") throw new Error("Expected clinic_test.");
  await migrate(pool);
});
beforeEach(async () => {
  db = await pool.connect();
  await db.query("BEGIN");
  runId = await newRun();
});
afterEach(async () => {
  await db.query("ROLLBACK");
  db.release();
});
afterAll(() => pool.end());

function row(rowNumber: number, Id: string, changes: Record<string, string> = {}): CsvRecord {
  return { rowNumber, fields: {
    Id, FIRST: "private-marker", BIRTHDATE: "2000-02-29", DEATHDATE: "", GENDER: "F", ...changes,
  }};
}

async function processRows(...batches: CsvRecord[][]) {
  const service = await startPatients(db, runId, protector);
  for (const records of batches) await service.write({ sourceFile: "patients.csv", records });
  return service.finish();
}

async function patients() {
  const result = await db.query(`
    SELECT patient_id, birth_date::text, death_date::text, gender FROM patients WHERE run_id = $1`, [runId]);
  return result.rows;
}

test("patient tokens are stable across imports and separate across namespaces and keys", async () => {
  const reference = protector.reference("patient", "test-a");
  expect(reference).toHaveLength(32);
  expect(createProtector(key).reference("patient", " test-a ")).toEqual(reference);
  expect(protector.reference("encounter", "test-a")).not.toEqual(reference);
  expect(createProtector(randomBytes(32).toString("hex")).reference("patient", "test-a")).not.toEqual(reference);
  for (let i = 0; i < 2; i++) {
    if (i) runId = await newRun();
    await processRows([row(2, "test-a")]);
    expect((await patients())[0].patient_id).toEqual(reference);
  }
});

test("exact repeats across batches are removed, all versions of a conflicting ID are rejected", async () => {
  const result = await processRows(
    [row(2, "a"), row(3, "b")], [row(4, "a"), row(5, "b")],
    [row(6, "b", { FIRST: "changed-private-marker" })],
  );
  expect(result).toEqual({ issueCount: 4, summary: {
    input: 5, accepted: 1, accepted_with_warnings: 0, duplicate_removed: 1, rejected: 3,
    rules: { exact_duplicate: 1, conflicting_patient: 3 },
  }});
  expect(await patients()).toEqual([expect.objectContaining({ patient_id: protector.reference("patient", "a") })]);
  const issues = await db.query(`
    SELECT row_number::int, rule_code FROM data_quality_issues WHERE run_id = $1 ORDER BY row_number`, [runId]);
  expect(issues.rows.map(r => r.row_number)).toEqual([3, 4, 5, 6]);
  expect(issues.rows[1].rule_code).toBe("exact_duplicate");
});

test("fingerprints use the original timestamps even if both normalize to the same day", async () => {
  const result = await processRows([row(2, "a", { BIRTHDATE: "2000-01-01T10:00:00Z" })],
    [row(3, "a", { BIRTHDATE: "2000-01-01T11:00:00Z" })]);
  expect(result.summary.rules).toEqual({ conflicting_patient: 2 });
  expect(await patients()).toHaveLength(0);
});

test("rejects missing, placeholder and damaged IDs and structurally broken records", async () => {
  const result = await processRows([row(2, " "), row(3, "null"), row(4, "bad\0id"),
    { rowNumber: 5, ruleCode: "invalid_value", error: "column_count" }]);
  expect(result.summary).toMatchObject({ rejected: 4, rules: { missing_patient: 1, invalid_value: 3 } });
  expect(await patients()).toHaveLength(0);
});

test("multiple missing fields produce two issues but one warning row and one affected row per rule", async () => {
  const result = await processRows([row(2, "a", { BIRTHDATE: "", GENDER: "" }), row(3, "b")]);
  expect(result).toEqual({ issueCount: 2, summary: {
    input: 2, accepted: 1, accepted_with_warnings: 1, rejected: 0, duplicate_removed: 0,
    rules: { missing_value: 1 },
  }});
  const run = await db.query("SELECT summary FROM pipeline_runs WHERE run_id = $1", [runId]);
  expect(run.rows[0].summary.patients).toEqual(result.summary);
  expect(await patients()).toContainEqual(expect.objectContaining({ birth_date: null, gender: null }));
});

test.each([
  ["1900-02-29", "2020-01-01", null, "2020-01-01", "invalid_date"],
  ["2000-02-29", "2020-02-30", "2000-02-29", null, "invalid_date"],
  ["2001-01-01", "2000-12-31", null, null, "date_order"],
])("unreliable dates %s and %s preserve usable information", async (birth, death, b, d, rule) => {
  const result = await processRows([row(2, "a", { BIRTHDATE: birth!, DEATHDATE: death! })]);
  expect(result.summary.rules).toEqual({ [rule!]: 1 });
  expect((await patients())[0]).toMatchObject({ birth_date: b, death_date: d });
});

test("corrections preserve written days, normalize gender and count as accepted", async () => {
  const result = await processRows([row(2, "a", {
    BIRTHDATE: "2000-02-29T23:30:00-08:00", DEATHDATE: "2020-01-01T00:30:00+05:30", GENDER: " m ",
  })]);
  expect(result.issueCount).toBe(3);
  expect(result.summary).toMatchObject({ accepted: 1, rules: { date_normalized: 1, category_normalized: 1 } });
  expect((await patients())[0]).toMatchObject({ birth_date: "2000-02-29", death_date: "2020-01-01", gender: "M" });
});

test("sensitive inputs never reach patient attributes, issues, summaries or error messages", async () => {
  const privateId = "original-private-id";
  const result = await processRows([row(2, privateId, { GENDER: "private-marker", BIRTHDATE: privateId })]);
  const issues = await db.query("SELECT * FROM data_quality_issues WHERE run_id = $1", [runId]);
  expect(JSON.stringify([await patients(), issues.rows, result])).not.toMatch(/private-marker|original-private-id/);
  expect(() => createProtector(privateId)).toThrow(/^PSEUDONYM_KEY must contain 32 hex-encoded bytes\.$/);
  await expect(processRows([row(3, privateId)])).rejects.toThrow(/^Cannot initialize patient processing\.$/);
});

test("database errors do not expose the offending batch", async () => {
  await expect(processRows([row(2, "sensitive"), row(2, "other")]))
    .rejects.toThrow(/^Cannot process patient batch\.$/);
});

test.each(["2021-02-29", "2000-02-29T24:00:00Z", "2000-01-01T01:65:00", "0000-01-01", "2000-13-01"])(
  "rejects invalid calendar input %s", raw => expect(calendarDate(raw)).toBeNull(),
);

test("mixed outcomes reconcile and rejected versions do not contribute warnings", async () => {
  const result = await processRows(
    [row(2, "a"), row(3, "b", { GENDER: " " }), row(4, "c", { BIRTHDATE: "bad" })],
    [row(5, "b", { GENDER: " " }), row(6, "c"), row(7, ""), row(8, "d", { GENDER: "x" })],
  );
  expect(result.summary).toEqual({
    input: 7, accepted: 2, accepted_with_warnings: 1, rejected: 3, duplicate_removed: 1,
    rules: { missing_value: 1, conflicting_patient: 2, missing_patient: 1, exact_duplicate: 1, category_normalized: 1 },
  });
  expect(await patients()).toHaveLength(3);
});

test("a finished service cannot reuse another run's temporary table", async () => {
  const first = await startPatients(db, runId, protector);
  await first.write({ sourceFile: "patients.csv", records: [row(2, "a")] });
  await first.finish();
  const next = await startPatients(db, await newRun(), protector);
  await expect(first.write({ sourceFile: "patients.csv", records: [row(3, "b")] })).rejects.toThrow("finished");
  await expect(first.finish()).rejects.toThrow("finished");
  await expect(next.write({ sourceFile: "conditions.csv", records: [] })).rejects.toThrow("patient batch");
});
