import type { PoolClient } from "pg";
import { createPool } from "../src/db";
import { migrate } from "../src/migrate";

const pool = createPool();
let db: PoolClient;
let runId: string;

beforeAll(async () => {
  const result = await pool.query("SELECT current_database() AS name");
  if (result.rows[0].name !== "clinic_test") throw new Error("Expected clinic_test.");
  await migrate(pool);
});

beforeEach(async () => {
  db = await pool.connect();
  await db.query("BEGIN");
  const run = await db.query("INSERT INTO pipeline_runs DEFAULT VALUES RETURNING run_id");
  runId = run.rows[0].run_id;
});

afterEach(async () => {
  await db.query("ROLLBACK");
  db.release();
});

afterAll(() => pool.end());

const insert = `
  INSERT INTO data_quality_issues (run_id, source_file, row_number, field, rule_code, action)
  VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`;

test("an orphan rejection requires no patient record and exposes only safe metadata", async () => {
  const result = await db.query(insert, [runId, "conditions.csv", 2, "PATIENT", "unknown_patient", "rejected"]);
  expect(result.rows[0]).toEqual({
    issue_id: expect.any(String), run_id: runId, source_file: "conditions.csv", row_number: "2",
    field: "PATIENT", rule_code: "unknown_patient", action: "rejected",
    reason: "Patient reference was not found in this run.", created_at: expect.any(Date),
  });
});

test("row-wide duplicate removal needs no field", async () => {
  const result = await db.query(insert, [runId, "observations.csv", 4, null, "exact_duplicate", "duplicate_removed"]);
  expect(result.rows[0].field).toBeNull();
});

test("counts issues separately from affected rows even when one rule hits two fields", async () => {
  for (const field of ["START", "STOP"]) {
    await db.query(insert, [runId, "medications.csv", 2, field, "invalid_date", "warning"]);
  }
  await db.query(insert, [runId, "patients.csv", 2, "BIRTHDATE", "invalid_date", "warning"]);
  await db.query(insert, [runId, "medications.csv", 2, "DESCRIPTION", "drug_normalized", "corrected"]);
  const result = await db.query(`
    SELECT count(*)::int AS issues, count(DISTINCT issue_id)::int AS ids,
           count(DISTINCT (source_file, row_number))::int AS affected
    FROM data_quality_issues WHERE run_id = $1 AND rule_code = 'invalid_date'`, [runId]);
  expect(result.rows[0]).toEqual({ issues: 3, ids: 3, affected: 2 });
});

test("an issue cannot reference a missing run", async () => {
  await db.query("DELETE FROM pipeline_runs WHERE run_id = $1", [runId]);
  await expect(db.query(insert, [runId, "patients.csv", 2, "Id", "missing_patient", "rejected"]))
    .rejects.toMatchObject({ code: "23503" });
});

test("callers cannot override the generated reason", async () => {
  await expect(db.query(`
    INSERT INTO data_quality_issues (run_id, source_file, row_number, rule_code, action, reason)
    VALUES ($1, 'patients.csv', 2, 'missing_patient', 'rejected', 'untrusted text')`, [runId]))
    .rejects.toMatchObject({ code: "428C9" });
});

test.each([
  ["path", "/tmp/conditions.csv", 2, null, "invalid_date", "warning", "23514"],
  ["header", "conditions.csv", 1, null, "invalid_date", "warning", "23514"],
  ["negative row", "conditions.csv", -1, null, "invalid_date", "warning", "23514"],
  ["missing row", "conditions.csv", null, null, "invalid_date", "warning", "23502"],
  ["field from another file", "conditions.csv", 2, "BIRTHDATE", "invalid_date", "warning", "23514"],
  ["arbitrary field", "conditions.csv", 2, "untrusted text", "invalid_date", "warning", "23514"],
  ["unknown rule", "conditions.csv", 2, "START", "unregistered_rule", "warning", "23502"],
  ["missing rule", "conditions.csv", 2, "START", null, "warning", "23502"],
  ["unknown action", "conditions.csv", 2, "START", "invalid_date", "ignored", "23514"],
  ["missing action", "conditions.csv", 2, "START", "invalid_date", null, "23502"],
] as const)("rejects %s", async (_, file, row, field, rule, action, code) => {
  await expect(db.query(insert, [runId, file, row, field, rule, action]))
    .rejects.toMatchObject({ code });
});
