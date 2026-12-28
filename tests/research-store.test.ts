import { randomBytes } from "node:crypto";
import { createPool, createResearchPool } from "../src/db";
import { migrate } from "../src/migrate";
import { DatasetUnavailable, withResearchDataset } from "../src/research/store";

const schema = "research_test_" + randomBytes(8).toString("hex");
const writer = createPool();
const reader = createResearchPool();
writer.options.options = reader.options.options = "-c search_path=" + schema;
reader.options.max = 1;

beforeAll(async () => {
  const result = await writer.query("SELECT current_database() AS name");
  if (result.rows[0].name !== "clinic_test") throw new Error("Expected clinic_test.");
  await writer.query(`CREATE SCHEMA ${schema}`);
  await migrate(writer);
});

afterAll(async () => {
  await reader.end();
  await writer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await writer.end();
});

beforeEach(async () => {
  await writer.query("TRUNCATE pipeline_runs CASCADE");
});

async function dataset(status: "succeeded" | "failed" | "running", active = false) {
  const file = { input: 1, accepted: 1, accepted_with_warnings: 0, rejected: 0, duplicate_removed: 0, rules: {} };
  const summary = { patients: file, conditions: file, medications: file, observations: file };
  const run = await writer.query(`
    INSERT INTO pipeline_runs (status, active, summary, started_at, completed_at, failure_code)
    VALUES ($1, $2, $3, now(), CASE WHEN $1 <> 'running' THEN now() END,
            CASE WHEN $1 = 'failed' THEN 'parse_error' END) RETURNING run_id`, [status, active, summary]);
  const id = run.rows[0].run_id;
  const values = [id, randomBytes(32)];
  await writer.query("INSERT INTO patients (run_id, patient_id) VALUES ($1, $2)", values);
  await writer.query("INSERT INTO conditions (run_id, patient_id, code) VALUES ($1, $2, '44054006')", values);
  await writer.query("INSERT INTO medications (run_id, patient_id, code) VALUES ($1, $2, '860975')", values);
  await writer.query(`INSERT INTO observations (run_id, patient_id, code, value_type, source_value)
    VALUES ($1, $2, '4548-4', 'numeric', 6)`, values);
  return id;
}

test("no active run is unavailable and releases the only connection", async () => {
  await dataset("failed");
  const read = jest.fn();
  await expect(withResearchDataset(reader, read)).rejects.toBeInstanceOf(DatasetUnavailable);
  expect(read).not.toHaveBeenCalled();
  expect(reader.idleCount).toBe(1);
});

test("all views expose only the same successful active run", async () => {
  await dataset("running");
  await dataset("failed");
  await dataset("succeeded");
  const active = await dataset("succeeded", true);
  await withResearchDataset(reader, async db => {
    expect((await db.query("SELECT run_id FROM research_dataset")).rows).toEqual([{ run_id: active }]);
    for (const view of ["research_patients", "research_conditions", "research_medications", "research_observations"]) {
      expect((await db.query(`SELECT count(*)::int AS n FROM ${view}`)).rows[0].n).toBe(1);
    }
  });
});

test("research role cannot read source tables or issues and cannot write", async () => {
  await dataset("succeeded", true);
  for (const table of ["pipeline_runs", "patients", "conditions", "medications", "observations", "data_quality_issues"]) {
    await expect(reader.query(`SELECT * FROM ${table}`)).rejects.toMatchObject({ code: "42501" });
  }
  await expect(reader.query("SELECT gender FROM research_patients")).rejects.toMatchObject({ code: "42703" });
  await expect(reader.query("DELETE FROM patients WHERE false")).rejects.toMatchObject({ code: "25006" });
  const privileges = await reader.query(`
    SELECT has_table_privilege('patients', 'INSERT,UPDATE,DELETE') AS writable`);
  expect(privileges.rows[0].writable).toBe(false);
  await withResearchDataset(reader, async db => {
    expect((await db.query("SHOW transaction_read_only")).rows[0].transaction_read_only).toBe("on");
    expect((await db.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe("15s");
  });
});

test("publication between reads changes only the next transaction's snapshot", async () => {
  const first = await dataset("succeeded", true);
  const second = await dataset("succeeded");
  const query = "SELECT run_id FROM research_dataset";
  await withResearchDataset(reader, async db => {
    expect((await db.query(query)).rows[0].run_id).toBe(first);
    const publisher = await writer.connect();
    try {
      await publisher.query("BEGIN");
      await publisher.query("UPDATE pipeline_runs SET active = false WHERE active");
      await publisher.query("UPDATE pipeline_runs SET active = true WHERE run_id = $1", [second]);
      await publisher.query("COMMIT");
    } finally {
      publisher.release(true);
    }
    expect((await db.query(query)).rows[0].run_id).toBe(first);
  });
  const current = await withResearchDataset(reader, async db => (await db.query(query)).rows[0].run_id);
  expect(current).toBe(second);
});

test("timeouts and driver errors are sanitized and the connection is reusable", async () => {
  await dataset("succeeded", true);
  await expect(withResearchDataset(reader, async db => {
    await db.query("SET LOCAL statement_timeout = '10ms'");
    await db.query("SELECT pg_sleep(1)");
  })).rejects.toThrow(/^dataset_unavailable$/);
  await expect(withResearchDataset(reader, db => db.query("SELECT private_detail FROM research_dataset")))
    .rejects.toThrow(/^dataset_unavailable$/);
  expect(await withResearchDataset(reader, async db => (await db.query("SELECT 1")).rowCount)).toBe(1);
  expect(reader.idleCount).toBe(1);
});
