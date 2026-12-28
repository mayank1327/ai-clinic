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

const formulation = "Amoxicillin 250 MG / Clavulanate 125 MG Oral Tablet";
const ingredients = ["amoxicillin", "clavulanate"];

type Prescription = {
  run?: string;
  id?: Buffer;
  code?: string;
  description?: string;
  names?: (string | null)[] | string[][];
  start?: string | null;
  stop?: string;
  visit?: Buffer;
  dispenses?: number;
  reason?: string;
};

function prescribe(row: Prescription) {
  return db.query(`
    INSERT INTO medications (run_id, patient_id, code, description, generic_names,
                             start_date, stop_date, encounter_id, dispenses, reason_code)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [row.run ?? runId, row.id ?? patient, row.code, row.description, row.names,
      row.start, row.stop, row.visit, row.dispenses, row.reason]);
}

test("one combination prescription can be found by either ingredient", async () => {
  await prescribe({
    description: formulation, names: ingredients, visit: encounter, dispenses: 1,
    start: "2020-01-01", stop: "2020-01-01",
  });
  for (const ingredient of ingredients) {
    const result = await db.query(`
      SELECT description, generic_names, encounter_id, dispenses
      FROM medications WHERE run_id = $1 AND generic_names @> ARRAY[$2]::text[]`,
      [runId, ingredient]);
    expect(result.rows).toEqual([{
      description: formulation, generic_names: ingredients, encounter_id: encounter, dispenses: 1,
    }]);
  }
});

test("an unmapped code alone is sufficient with missing optional fields", async () => {
  const result = await prescribe({ code: "860975" });
  expect(result.rows[0]).toMatchObject({
    code: "860975", description: null, generic_names: null, start_date: null,
    stop_date: null, encounter_id: null, dispenses: null, reason_code: null,
  });
});

test("repeated prescriptions preserve distinct events, unknown starts and earliest known dates", async () => {
  for (const start of ["2021-01-01", null, "2020-01-01", "2020-01-01"]) {
    await prescribe({ code: "860975", names: ["metformin"], start, stop: "2022-01-01",
      dispenses: 2, reason: "44054006" });
  }
  await prescribe({ description: formulation, names: ingredients, start: "2019-01-01" });
  const result = await db.query(`
    SELECT count(DISTINCT event_id)::int AS events, count(start_date)::int AS dated,
           min(start_date)::text AS earliest, min(reason_code) AS reason
    FROM medications WHERE run_id = $1 AND patient_id = $2 AND generic_names @> $3::text[]`,
    [runId, patient, ["metformin"]]);
  expect(result.rows[0]).toEqual({ events: 4, dated: 3, earliest: "2020-01-01", reason: "44054006" });
});

test("rejects a patient from a different existing run", async () => {
  const other = await db.query("INSERT INTO pipeline_runs DEFAULT VALUES RETURNING run_id");
  await expect(prescribe({ run: other.rows[0].run_id, code: "860975" }))
    .rejects.toMatchObject({ code: "23503" });
});

test("rejects an unknown patient", async () => {
  await expect(prescribe({ id: randomBytes(32), code: "860975" }))
    .rejects.toMatchObject({ code: "23503" });
});

test.each<[string, Prescription]>([
  ["missing source identity", { names: ingredients }],
  ["blank code", { code: " " }],
  ["blank description", { description: "\t" }],
  ["empty ingredients", { description: formulation, names: [] }],
  ["null ingredient", { description: formulation, names: [null] }],
  ["empty ingredient", { description: formulation, names: [""] }],
  ["nested ingredients", { description: formulation, names: [ingredients] }],
  ["reversed dates", { description: formulation, start: "2021-01-01", stop: "2020-01-01" }],
  ["infinite start", { description: formulation, start: "-infinity" }],
  ["infinite stop", { description: formulation, stop: "infinity" }],
  ["invalid encounter", { description: formulation, visit: randomBytes(31) }],
  ["negative dispenses", { description: formulation, dispenses: -1 }],
  ["blank reason code", { description: formulation, reason: " " }],
])("rejects %s", async (_, row) => {
  await expect(prescribe(row)).rejects.toMatchObject({ code: "23514" });
});
