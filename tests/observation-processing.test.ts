import { randomBytes } from "node:crypto";
import type { CsvRecord } from "../src/pipeline/intake";
import { startObservations } from "../src/pipeline/observations";
import { createProtector } from "../src/pipeline/privacy";
import { measurementUnit } from "../src/pipeline/units";
import { processingDb } from "./processing-db";

const fixture = processingDb();
const protector = createProtector(randomBytes(32).toString("hex"));
let runId: string;

beforeEach(async () => {
  runId = await fixture.newRun();
  await fixture.client.query("INSERT INTO patients (run_id, patient_id) VALUES ($1, $2)",
    [runId, protector.reference("patient", "known")]);
});

function row(rowNumber: number, changes: Record<string, string> = {}): CsvRecord {
  return { rowNumber, fields: {
    PATIENT: "known", ENCOUNTER: "visit", DATE: "2020-01-01", CODE: "4548-4",
    DESCRIPTION: "Hemoglobin A1c/Hemoglobin.total in Blood", TYPE: "numeric", VALUE: "5.71", UNITS: "%",
    ...changes,
  }};
}

async function load(...batches: CsvRecord[][]) {
  const service = await startObservations(fixture.client, runId, protector);
  for (const records of batches) await service.write({ sourceFile: "observations.csv", records });
  return service.finish();
}

test("preserves exact decimal globulin values and distinct equivalent readings across batches", async () => {
  const globulin = { CODE: "10834-0", DESCRIPTION: "Globulin", VALUE: "3.141592653589793238", UNITS: "g/dL" };
  const result = await load([row(2, globulin)], [row(3, globulin),
    row(4, { ...globulin, VALUE: "31.41592653589793238", UNITS: "g/L" })]);
  expect(result.summary).toMatchObject({ accepted: 2, duplicate_removed: 1,
    rules: { exact_duplicate: 1, unit_normalized: 1 } });
  const stored = await fixture.client.query(`
    SELECT count(DISTINCT normalized_value)::int AS results, count(DISTINCT source_value)::int AS sources
    FROM observations WHERE run_id = $1 AND normalized_unit = 'g/L' AND normalized_value = 31.41592653589793238`,
    [runId]);
  expect(stored.rows[0]).toEqual({ results: 1, sources: 2 });
});

test.each([
  ["1742-6", "[iU]/L", "U/L"],
  ["1920-8", "[iU]/L", "U/L"],
  ["6768-6", "[iU]/L", "U/L"],
  ["33914-3", "mL/min", "mL/min/{1.73_m2}"],
])("keeps ambiguous units separate for %s", (code, source, target) => {
  expect(measurementUnit(code, source)).toEqual({ source, target: null, factor: null });
  expect(measurementUnit(code, target)).toEqual({ source: target, target, factor: 1 });
});

test("same-day HbA1c tests remain distinct and use written dates without an encounter", async () => {
  const first = { DATE: "2020-01-01T23:30:00-08:00", ENCOUNTER: "" };
  const result = await load([row(2, first)], [row(3, first), row(4, { DATE: "2020-01-01T15:00:00Z" })]);
  expect(result.summary).toMatchObject({ accepted: 2, duplicate_removed: 1, rules: { date_normalized: 2 } });
  const stored = await fixture.client.query(`
    SELECT encounter_id FROM observations WHERE run_id = $1 AND observation_date = '2020-01-01'
    AND code = '4548-4' AND normalized_unit = '%' AND normalized_value > 5.7`, [runId]);
  expect(stored.rows).toHaveLength(2);
  expect(stored.rows).toContainEqual({ encounter_id: null });
  expect(stored.rows).toContainEqual({ encounter_id: protector.reference("encounter", "visit") });
});

test("invalid dates and unresolved units preserve source evidence but cannot support timed comparisons", async () => {
  const result = await load([row(2, { DATE: "", UNITS: "" }), row(3, { DATE: "2023-02-29", UNITS: "unknown" }),
    row(4, { CODE: "5811-5", DESCRIPTION: "Specific gravity of Urine by Test strip", UNITS: "{nominal}" })]);
  expect(result.summary).toMatchObject({ accepted_with_warnings: 3,
    rules: { missing_value: 1, invalid_date: 1, unresolved_unit: 2 } });
  expect(result.issueCount).toBe(5);
  const stored = await fixture.client.query(`
    SELECT count(source_value)::int AS retained, count(normalized_value)::int AS comparable,
           count(observation_date)::int AS dated FROM observations WHERE run_id = $1`, [runId]);
  expect(stored.rows[0]).toEqual({ retained: 3, comparable: 0, dated: 1 });
});

test("invalid numbers, incompatible units and wrong types are rejected, negative scores survive", async () => {
  const result = await load([row(2, { VALUE: "NaN" }), row(3, { VALUE: "5.7%" }),
    row(4, { UNITS: "mg/dL" }), row(5, { TYPE: "text" }),
    row(6, { CODE: "38265-5", DESCRIPTION: "DXA [T-score] Bone density", VALUE: "-1.2", UNITS: "{T-score}" })]);
  expect(result.summary).toMatchObject({ rejected: 4, accepted: 1,
    rules: { invalid_value: 3, incompatible_unit: 1 } });
});

test("only approved test-specific categories survive, without unrestricted text", async () => {
  const text = { CODE: "72166-2", DESCRIPTION: "Tobacco smoking status NHIS", TYPE: "text", UNITS: "" };
  const result = await load([
    row(2, { ...text, VALUE: "Former smoker" }), row(3, { ...text, VALUE: "Never smoker", UNITS: "null" }),
    row(4, { ...text, VALUE: "private narrative" }), row(5, { ...text, VALUE: "Yes" }),
    row(6, { ...text, CODE: "29303009", DESCRIPTION: "Electrocardiographic procedure", VALUE: "private payload" }),
  ]);
  expect(result.summary).toMatchObject({ accepted: 2, rejected: 3,
    rules: { category_normalized: 2, unsafe_text: 3 } });
  const stored = await fixture.client.query(`
    SELECT qualitative_code, source_unit FROM observations WHERE run_id = $1 ORDER BY qualitative_code`, [runId]);
  expect(stored.rows).toEqual([{ qualitative_code: "former_smoker", source_unit: null },
    { qualitative_code: "never_smoker", source_unit: null }]);
  const issues = await fixture.client.query("SELECT * FROM data_quality_issues WHERE run_id = $1", [runId]);
  expect(JSON.stringify(issues.rows)).not.toContain("private");
});

test("patient references must belong to this run", async () => {
  await fixture.client.query("INSERT INTO patients (run_id, patient_id) VALUES ($1, $2)",
    [await fixture.newRun(), protector.reference("patient", "elsewhere")]);
  const result = await load([row(2, { PATIENT: "" }), row(3, { PATIENT: "elsewhere" })]);
  expect(result.summary).toMatchObject({ rejected: 2, rules: { missing_patient: 1, unknown_patient: 1 } });
});
