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

const insert = `
  INSERT INTO conditions (run_id, patient_id, code, description, encounter_id, start_date, stop_date)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;

test("repeated diagnoses keep distinct event keys and original clinical fields", async () => {
  const values = [runId, patient, "44054006", "Diabetes", encounter, "2020-01-01", null];
  const first = await db.query(insert + " RETURNING *", values);
  const second = await db.query(insert + " RETURNING event_id", values);
  expect(first.rows[0]).toMatchObject({
    code: "44054006", description: "Diabetes", encounter_id: encounter,
  });
  expect(second.rows[0].event_id).not.toBe(first.rows[0].event_id);
});

test("a patient from another existing run cannot satisfy the foreign key", async () => {
  const other = await db.query("INSERT INTO pipeline_runs DEFAULT VALUES RETURNING run_id");
  await expect(db.query(insert, [other.rows[0].run_id, patient, "44054006", null, null, null, null]))
    .rejects.toMatchObject({ code: "23503" });
});

test("a patient with a diagnosis cannot be deleted", async () => {
  await db.query(insert, [runId, patient, "44054006", null, null, null, null]);
  await expect(db.query("DELETE FROM patients WHERE run_id = $1 AND patient_id = $2", [runId, patient]))
    .rejects.toMatchObject({ code: "23503" });
});

test.each([
  ["code only and no dates", "44054006", null, null, null],
  ["description only and stop only", null, "Diabetes", null, "2020-02-01"],
  ["same-day event", "44054006", "Diabetes", "2020-01-01", "2020-01-01"],
  ["ordered dates", "44054006", "Diabetes", "2020-01-01", "2020-02-01"],
])("allows %s without an encounter", async (_, code, description, start, stop) => {
  await db.query(insert, [runId, patient, code, description, null, start, stop]);
});

test.each([
  ["missing patient", null, "44054006", null, null, null, null, "23502"],
  ["unknown patient", randomBytes(32), "44054006", null, null, null, null, "23503"],
  ["missing diagnosis", patient, null, null, null, null, null, "23514"],
  ["blank code", patient, "  ", null, null, null, null, "23514"],
  ["blank description", patient, null, "\t", null, null, null, "23514"],
  ["wrong encounter size", patient, "44054006", null, randomBytes(31), null, null, "23514"],
  ["reversed dates", patient, "44054006", null, null, "2020-02-01", "2020-01-01", "23514"],
  ["infinite start", patient, "44054006", null, null, "-infinity", null, "23514"],
  ["infinite stop", patient, "44054006", null, null, null, "infinity", "23514"],
] as const)("rejects %s", async (_, id, code, description, visit, start, stop, error) => {
  await expect(db.query(insert, [runId, id, code, description, visit, start, stop]))
    .rejects.toMatchObject({ code: error });
});
