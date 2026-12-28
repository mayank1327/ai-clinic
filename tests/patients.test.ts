import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { createPool } from "../src/db";
import { migrate } from "../src/migrate";

const pool = createPool();
const token = randomBytes(32);
const insert = "INSERT INTO patients (run_id, patient_id) VALUES ($1, $2)";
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

test("only the approved columns exist and optional fields default to null", async () => {
  const result = await db.query(insert + " RETURNING *", [runId, token]);
  expect(result.rows[0]).toEqual({
    run_id: runId, patient_id: token, birth_date: null, death_date: null, gender: null,
  });
});

test("the same protected identity can appear in different runs", async () => {
  await db.query(insert, [runId, token]);
  await db.query(insert, [await newRun(), token]);
});

test("a run can hold multiple distinct patients but no duplicate identity", async () => {
  await db.query(insert, [runId, token]);
  await db.query(insert, [runId, randomBytes(32)]);
  await expect(db.query(insert, [runId, token])).rejects.toMatchObject({ code: "23505" });
});

test("rejects a reference to a missing run", async () => {
  await db.query("DELETE FROM pipeline_runs WHERE run_id = $1", [runId]);
  await expect(db.query(insert, [runId, token])).rejects.toMatchObject({ code: "23503" });
});

test("a referenced run cannot be deleted", async () => {
  await db.query(insert, [runId, token]);
  await expect(db.query("DELETE FROM pipeline_runs WHERE run_id = $1", [runId]))
    .rejects.toMatchObject({ code: "23503" });
});

test.each([
  ["missing run", null, token, "23502"],
  ["missing token", "current", null, "23502"],
  ["short token", "current", randomBytes(31), "23514"],
  ["long token", "current", randomBytes(33), "23514"],
] as const)("rejects %s", async (_, run, id, code) => {
  await expect(db.query(insert, [run ? runId : null, id])).rejects.toMatchObject({ code });
});

const withAttributes = `
  INSERT INTO patients (run_id, patient_id, birth_date, death_date, gender)
  VALUES ($1, $2, $3, $4, $5)`;

test.each([
  ["birth only", "2000-01-01", null],
  ["death only", null, "2020-01-01"],
  ["same-day birth and death", "2000-01-01", "2000-01-01"],
  ["ordered dates", "2000-01-01", "2020-01-01"],
])("allows %s", async (_, birth, death) => {
  await db.query(withAttributes, [runId, token, birth, death, "F"]);
});

test.each([
  ["reversed dates", "2020-01-01", "2000-01-01", null],
  ["infinite birth", "-infinity", null, null],
  ["infinite death", null, "infinity", null],
  ["blank gender", null, null, "  "],
])("rejects %s", async (_, birth, death, gender) => {
  await expect(db.query(withAttributes, [runId, token, birth, death, gender]))
    .rejects.toMatchObject({ code: "23514" });
});
