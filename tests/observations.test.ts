import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { createPool } from "../src/db";
import { migrate } from "../src/migrate";

const pool = createPool();
const patient = randomBytes(32);
const encounter = randomBytes(32);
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
  await db.query("INSERT INTO patients (run_id, patient_id) VALUES ($1, $2)", [runId, patient]);
});

afterEach(async () => {
  await db.query("ROLLBACK");
  db.release();
});

afterAll(() => pool.end());

type Observation = {
  run?: string;
  id?: Buffer;
  encounter?: Buffer;
  date?: string;
  code?: string;
  description?: string;
  type: string;
  source?: string;
  sourceUnit?: string;
  category?: string;
  value?: string;
  unit?: string;
};

function insert(row: Observation) {
  return db.query(`
    INSERT INTO observations (run_id, patient_id, encounter_id, observation_date, code,
      description, value_type, source_value, source_unit, qualitative_code,
      normalized_value, normalized_unit)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [row.run ?? runId, row.id ?? patient, row.encounter, row.date, row.code,
      row.description, row.type, row.source, row.sourceUnit, row.category, row.value, row.unit]);
}

const percent = {
  code: "4548-4", type: "numeric", source: "5.71", sourceUnit: "%", value: "5.71", unit: "%",
  date: "2020-01-01", encounter,
};
const qualitative = { code: "63513-6", type: "text", category: "yes" };

test("repeated same-day readings remain separate events", async () => {
  const first = await insert(percent);
  const second = await insert(percent);
  expect(first.rows[0].event_id).not.toBe(second.rows[0].event_id);
  expect(first.rows[0]).toMatchObject({
    code: "4548-4", encounter_id: encounter, normalized_value: "5.71", normalized_unit: "%",
  });
});

test("original and normalized decimals are independently preserved", async () => {
  const result = await insert({
    type: "numeric", code: "10834-0", source: "3.25", sourceUnit: "g/dL", value: "32.5", unit: "g/L",
  });
  expect(result.rows[0]).toMatchObject({
    source_value: "3.25", source_unit: "g/dL", normalized_value: "32.5", normalized_unit: "g/L",
  });
});

test("negative scores can be stored without a date or visit", async () => {
  const result = await insert({
    type: "numeric", code: "38265-5", description: "DXA [T-score] Bone density",
    source: "-1.2", sourceUnit: "{T-score}", value: "-1.2", unit: "{T-score}",
  });
  expect(result.rows[0]).toMatchObject({
    observation_date: null, encounter_id: null, normalized_value: "-1.2",
  });
});

test("unresolved and missing units stay out of numeric comparisons", async () => {
  await insert(percent);
  for (const sourceUnit of [undefined, "unknown"]) {
    await insert({ type: "numeric", code: percent.code, source: "8", sourceUnit });
  }
  const result = await db.query(`
    SELECT count(*)::int AS total, count(*) FILTER (WHERE normalized_value > 5.7)::int AS above
    FROM observations WHERE run_id = $1 AND code = $2`, [runId, percent.code]);
  expect(result.rows[0]).toEqual({ total: 3, above: 1 });
});

test("qualitative results allow absent units or a source marker", async () => {
  await insert(qualitative);
  await insert({ ...qualitative, sourceUnit: "{nominal}" });
});

test("a description can identify a test without a code", async () => {
  await insert({ ...percent, code: undefined, description: "Hemoglobin A1c" });
});

test("rejects a patient from a different run", async () => {
  const other = await db.query("INSERT INTO pipeline_runs DEFAULT VALUES RETURNING run_id");
  await expect(insert({ ...percent, run: other.rows[0].run_id })).rejects.toMatchObject({ code: "23503" });
});

test("rejects an unknown patient", async () => {
  await expect(insert({ ...percent, id: randomBytes(32) })).rejects.toMatchObject({ code: "23503" });
});

test.each<[string, Observation]>([
  ["missing test", { ...percent, code: undefined }],
  ["blank code", { ...percent, code: " " }],
  ["blank description", { ...percent, description: "\t" }],
  ["invalid encounter", { ...percent, encounter: randomBytes(31) }],
  ["infinite date", { ...percent, date: "infinity" }],
  ["unknown type", { ...percent, type: "other" }],
  ["missing numeric source", { ...percent, source: undefined }],
  ["nonfinite source", { ...percent, source: "NaN" }],
  ["infinite result", { ...percent, value: "-Infinity" }],
  ["NaN result", { ...percent, value: "NaN" }],
  ["numeric with category", { ...percent, category: "high" }],
  ["missing category", { ...qualitative, category: undefined }],
  ["unrestricted text", { ...qualitative, category: "a full narrative." }],
  ["text with numeric source", { ...qualitative, source: "1" }],
  ["text with normalized reading", { ...qualitative, sourceUnit: "%", value: "1", unit: "%" }],
  ["normalized reading without source unit", { ...percent, sourceUnit: undefined }],
  ["missing normalized unit", { ...percent, unit: undefined }],
  ["missing normalized value", { ...percent, value: undefined }],
  ["blank normalized unit", { ...percent, unit: " " }],
  ["blank source unit", { ...percent, sourceUnit: " " }],
])("rejects %s", async (_, row) => {
  await expect(insert(row)).rejects.toMatchObject({ code: "23514" });
});
