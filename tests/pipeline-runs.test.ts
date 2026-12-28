import type { PoolClient } from "pg";
import { createPool } from "../src/db";
import { migrate } from "../src/migrate";

const empty = {
  input: 0, accepted: 0, accepted_with_warnings: 0, rejected: 0, duplicate_removed: 0, rules: {},
};
const patients = {
  input: 4, accepted: 1, accepted_with_warnings: 1, rejected: 1, duplicate_removed: 1,
  rules: { missing_date: 3, invalid_date_pair: 2 },
};
const summary = { patients, conditions: empty, medications: empty, observations: empty };

const pool = createPool();
let db: PoolClient;

beforeAll(async () => {
  const result = await pool.query("SELECT current_database() AS name");
  if (result.rows[0].name !== "clinic_test") throw new Error("Expected clinic_test.");
  await migrate(pool);
});

beforeEach(async () => {
  db = await pool.connect();
  await db.query("BEGIN");
});

afterEach(async () => {
  await db.query("ROLLBACK");
  db.release();
});

afterAll(() => pool.end());

test("new runs have distinct IDs and start inactive with no completion or failure", async () => {
  const { rows } = await db.query("INSERT INTO pipeline_runs (active) VALUES (DEFAULT), (DEFAULT) RETURNING *");
  expect(rows[0].run_id).not.toBe(rows[1].run_id);
  expect(rows[0]).toMatchObject({
    status: "running", started_at: expect.any(Date), completed_at: null,
    active: false, failure_code: null, summary: {},
  });
});

test("a failed run can retain partial statistics and a safe failure code", async () => {
  await db.query(`INSERT INTO pipeline_runs (status, started_at, completed_at, failure_code, summary)
    VALUES ('failed', now(), now(), 'parse_error', $1)`, [{ patients }]);
});

test("multiple completed runs can coexist but only one can be active", async () => {
  const { rows } = await db.query(`
    INSERT INTO pipeline_runs (status, started_at, completed_at, summary)
    VALUES ('succeeded', now(), now(), $1), ('succeeded', now(), now(), $1)
    RETURNING run_id`, [summary]);
  const activate = "UPDATE pipeline_runs SET active = true WHERE run_id = $1";
  await db.query(activate, [rows[0].run_id]);
  await expect(db.query(activate, [rows[1].run_id])).rejects.toMatchObject({
    code: "23505", constraint: "one_active_run",
  });
});

test("a running import can finish and replace the active dataset", async () => {
  for (let i = 0; i < 2; i++) {
    const { rows } = await db.query("INSERT INTO pipeline_runs DEFAULT VALUES RETURNING run_id");
    await db.query("UPDATE pipeline_runs SET active = false WHERE active");
    await db.query(`
      UPDATE pipeline_runs
      SET status = 'succeeded', completed_at = clock_timestamp(), summary = $1, active = true
      WHERE run_id = $2`, [summary, rows[0].run_id]);
    const active = await db.query("SELECT run_id FROM pipeline_runs WHERE active");
    expect(active.rows).toEqual(rows);
  }
});

test.each([
  ["unknown status", "done", null, false, null],
  ["running with end", "running", "2026-01-02", false, null],
  ["active running", "running", null, true, null],
  ["missing end", "succeeded", null, false, null],
  ["end before start", "succeeded", "2025-12-31", false, null],
  ["infinite end", "succeeded", "infinity", false, null],
  ["failure code on success", "succeeded", "2026-01-02", false, "parse_error"],
  ["missing failure code", "failed", "2026-01-02", false, null],
  ["free text failure", "failed", "2026-01-02", false, "arbitrary error details"],
  ["active failure", "failed", "2026-01-02", true, "input_error"],
])("rejects %s", async (_, status, end, active, failure) => {
  await expect(db.query(`
    INSERT INTO pipeline_runs (status, started_at, completed_at, active, failure_code, summary)
    VALUES ($1, '2026-01-01', $2, $3, $4, $5)`, [status, end, active, failure, summary]))
    .rejects.toMatchObject({ code: "23514" });
});

test.each([
  ["missing file", { patients }],
  ["unexpected file", { ...summary, other: empty }],
  ["missing fields", { ...summary, patients: {} }],
  ["unbalanced outcomes", { ...summary, patients: { ...patients, input: 5 } }],
  ["negative count", { ...summary, patients: { ...patients, accepted: -1, rejected: 3 } }],
  ["fractional count", { ...summary, patients: { ...patients, accepted: 0.5, rejected: 1.5 } }],
  ["string count", { ...summary, patients: { ...patients, accepted: "1" } }],
  ["null count", { ...summary, patients: { ...patients, accepted: null } }],
  ["invalid rules", { ...summary, patients: { ...patients, rules: [] } }],
  ["negative rule count", { ...summary, patients: { ...patients, rules: { missing_date: -1 } } }],
  ["extra detail", { ...summary, patients: { ...patients, message: "unstructured" } }],
  ["excess rule count", { ...summary, patients: { ...patients, rules: { missing_date: 5 } } }],
  ["free text rule", { ...summary, patients: { ...patients, rules: { "raw details": 1 } } }],
])("rejects a successful summary with %s", async (_, invalid) => {
  await expect(db.query(`
    INSERT INTO pipeline_runs (status, started_at, completed_at, summary)
    VALUES ('succeeded', now(), now(), $1)`, [invalid]))
    .rejects.toMatchObject({ code: "23514", constraint: "run_summary" });
});
