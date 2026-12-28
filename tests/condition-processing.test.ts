import { randomBytes } from "node:crypto";
import { processingDb } from "./processing-db";
import { startPatients } from "../src/pipeline/patients";
import { startConditions } from "../src/pipeline/conditions";
import { createProtector } from "../src/pipeline/privacy";
import type { CsvRecord } from "../src/pipeline/intake";

const fixture = processingDb();
const protector = createProtector(randomBytes(32).toString("hex"));
let runId: string;

async function loadPatient(id: string) {
  const run = await fixture.newRun();
  const patients = await startPatients(fixture.client, run, protector);
  await patients.write({ sourceFile: "patients.csv", records: [
    { rowNumber: 2, fields: { Id: id, BIRTHDATE: "2000-01-01", DEATHDATE: "", GENDER: "F" } },
  ] });
  await patients.finish();
  return run;
}

beforeEach(async () => {
  runId = await loadPatient("known");
});

function row(rowNumber: number, changes: Record<string, string> = {}): CsvRecord {
  return { rowNumber, fields: {
    PATIENT: "known", ENCOUNTER: "visit", START: "2020-01-01", STOP: "",
    CODE: "44054006", DESCRIPTION: "Diabetes", ...changes,
  }};
}

async function processRows(...batches: CsvRecord[][]) {
  const service = await startConditions(fixture.client, runId, protector);
  for (const records of batches) await service.write({ sourceFile: "conditions.csv", records });
  return service.finish();
}

test("missing, unknown and cross-run patients are rejected without leaking input", async () => {
  await loadPatient("other-run");
  const result = await processRows([row(2, { PATIENT: "" }), row(3, { PATIENT: "private-id" }),
    row(4, { PATIENT: "other-run" }), { rowNumber: 5, ruleCode: "invalid_value", error: "column_count" }]);
  expect(result.summary).toMatchObject({
    accepted: 0, rejected: 4, rules: { missing_patient: 1, unknown_patient: 2, invalid_value: 1 },
  });
  const issues = await fixture.client.query("SELECT * FROM data_quality_issues WHERE run_id = $1", [runId]);
  expect(issues.rows).toHaveLength(4);
  expect(JSON.stringify(issues.rows)).not.toMatch(/private-id|other-run/);
});

test("deduplicates across batches before dates collapse and preserves separate encounters", async () => {
  const result = await processRows([row(2), row(3, { ENCOUNTER: "second" })],
    [row(4), row(5, { START: "2020-01-01T23:00:00-08:00" })]);
  expect(result.summary).toEqual({
    input: 4, accepted: 3, accepted_with_warnings: 0, duplicate_removed: 1, rejected: 0,
    rules: { exact_duplicate: 1, date_normalized: 1 },
  });
  const events = await fixture.client.query(`
    SELECT encounter_id FROM conditions WHERE run_id = $1 AND code = '44054006'
    AND start_date = '2020-01-01' AND stop_date IS NULL`, [runId]);
  expect(events.rows).toHaveLength(3);
  expect(events.rows).toContainEqual({ encounter_id: protector.reference("encounter", "second") });
  const run = await fixture.client.query("SELECT summary FROM pipeline_runs WHERE run_id = $1", [runId]);
  expect(run.rows[0].summary).toMatchObject({ patients: { accepted: 1 }, conditions: result.summary });
});

test("retains partial evidence without inferring codes or storing unreviewed text", async () => {
  const result = await processRows([
    row(2, { CODE: "" }), row(3, { CODE: "12345678", DESCRIPTION: "private narrative" }),
    row(4, { CODE: "", DESCRIPTION: "" }), row(5, { DESCRIPTION: "" }),
  ]);
  expect(result.summary).toMatchObject({ accepted_with_warnings: 3, rejected: 1,
    rules: { missing_value: 2, unsafe_text: 1, missing_identity: 1 } });
  const events = await fixture.client.query("SELECT code, description FROM conditions WHERE run_id = $1", [runId]);
  expect(events.rows).toHaveLength(3);
  expect(events.rows).toEqual(expect.arrayContaining([
    { code: null, description: "Diabetes" }, { code: "12345678", description: null },
    { code: "44054006", description: null },
  ]));
});

test("keeps diagnoses with missing or inconsistent dates and counts affected rows once", async () => {
  const result = await processRows([row(2, { START: "", ENCOUNTER: "" }),
    row(3, { STOP: "2020-02-30" }), row(4, { STOP: "2019-01-01" }),
    row(5, { START: "bad", STOP: "bad" })]);
  expect(result.issueCount).toBe(5);
  expect(result.summary).toMatchObject({ accepted_with_warnings: 4, rejected: 0,
    rules: { invalid_date: 2, missing_value: 1, date_order: 1 } });
  const dates = await fixture.client.query(`
    SELECT count(start_date)::int AS starts, count(stop_date)::int AS stops
    FROM conditions WHERE run_id = $1`, [runId]);
  expect(dates.rows[0]).toEqual({ starts: 1, stops: 0 });
});

test("a header-only child produces a reconciled empty summary", async () => {
  expect((await processRows([])).summary).toEqual({
    input: 0, accepted: 0, accepted_with_warnings: 0, rejected: 0, duplicate_removed: 0, rules: {},
  });
});
