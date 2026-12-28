import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool } from "../src/db";
import { migrate } from "../src/migrate";
import { runPipeline } from "../src/pipeline/publish";
import { headers } from "./csv-headers";

// Publication commits between files, so isolate these tests from all other test runs.
const schema = "publication_" + randomBytes(8).toString("hex");
const pool = createPool();
pool.options.options = "-c search_path=" + schema;
let directory: string;

function csv(file: keyof typeof headers, ...rows: string[]) {
  return writeFile(join(directory, file), [headers[file], ...rows].join("\n") + "\n");
}

function patient(id: string, birth = "2000-01-01", gender = "F") {
  const fields: Record<string, string> = { Id: id, BIRTHDATE: birth, GENDER: gender };
  return headers["patients.csv"].split(",").map(name => fields[name] ?? "").join(",");
}

async function runs() {
  return (await pool.query(`
    SELECT run_id, status, active, failure_code, summary FROM pipeline_runs ORDER BY run_id
  `)).rows;
}

beforeAll(async () => {
  const result = await pool.query("SELECT current_database() AS name");
  if (result.rows[0].name !== "clinic_test") throw new Error("Expected clinic_test.");
  process.env.PSEUDONYM_KEY = randomBytes(32).toString("hex");
});

beforeEach(async () => {
  await pool.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  directory = await mkdtemp(join(tmpdir(), "clinic-publication-"));
  const diagnosis = "2020-01-01,,test,,44054006,Diabetes";
  await csv("patients.csv", patient("test"), patient("second", "", ""));
  await csv("conditions.csv", diagnosis, diagnosis, "malformed", "2020-01-01,,orphan,,44054006,Diabetes");
  await csv("medications.csv", "2021-01-01,,test,,,860975,24 HR Metformin hydrochloride 500 MG Extended Release Oral Tablet,,,,,,");
  await csv("observations.csv", "2021-01-02,test,,4548-4,Hemoglobin A1c/Hemoglobin.total in Blood,5.8,%,numeric");
});

afterEach(async () => {
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await rm(directory, { recursive: true, force: true });
});
afterAll(() => pool.end());

test("publishes all four files and distinguishes issues from affected records", async () => {
  const { runId, files } = await runPipeline(pool, directory);
  expect(files.patients).toMatchObject({ input: 2, accepted: 1, accepted_with_warnings: 1,
    issueCount: 2, affectedRows: 1, rules: { missing_value: 1 } });
  expect(files.conditions).toMatchObject({ input: 4, accepted: 1, rejected: 2, duplicate_removed: 1,
    rules: { invalid_value: 1, unknown_patient: 1, exact_duplicate: 1 } });
  expect(files.medications.accepted).toBe(1);
  expect(files.observations.accepted).toBe(1);
  expect(await runs()).toMatchObject([{ run_id: runId, status: "succeeded", active: true }]);
});

test("preflight failure creates no import", async () => {
  await rm(join(directory, "observations.csv"));
  await expect(runPipeline(pool, directory)).rejects.toMatchObject({ code: "input_error" });
  expect(await runs()).toEqual([]);
});

test("a first run with no usable patients cannot become active", async () => {
  await csv("patients.csv", patient(""));
  await expect(runPipeline(pool, directory)).rejects.toMatchObject({ code: "validation_error" });
  expect(await runs()).toMatchObject([{ status: "failed", active: false,
    failure_code: "validation_error", summary: { patients: { rejected: 1 } } }]);
});

test("reimports replace the active dataset without mixing history", async () => {
  const first = await runPipeline(pool, directory);
  const second = await runPipeline(pool, directory);
  expect(await runs()).toMatchObject([
    { run_id: first.runId, active: false, status: "succeeded" },
    { run_id: second.runId, active: true, status: "succeeded" },
  ]);
  const result = await pool.query(`
    SELECT run_id FROM pipeline_runs JOIN conditions USING (run_id)
    JOIN medications USING (run_id, patient_id) JOIN observations USING (run_id, patient_id)
    WHERE active AND status = 'succeeded'`);
  expect(result.rows).toEqual([{ run_id: second.runId }]);
});

test("a late parse failure rolls back its file and preserves completed summaries", async () => {
  const first = await runPipeline(pool, directory);
  await csv("observations.csv", ...Array(1800).fill(
    "2021-01-02,test,,4548-4,Hemoglobin A1c/Hemoglobin.total in Blood,5.8,%,numeric"), '"private text');
  await expect(runPipeline(pool, directory)).rejects.toMatchObject({
    code: "parse_error", message: "observations.csv: parse_error",
  });
  const [previous, failed] = await runs();
  expect(previous).toMatchObject({ run_id: first.runId, active: true });
  expect(failed).toMatchObject({ active: false, status: "failed", failure_code: "parse_error" });
  expect(Object.keys(failed.summary).sort()).toEqual(["conditions", "medications", "patients"]);
  const result = await pool.query("SELECT run_id FROM observations");
  expect(result.rows).toEqual([{ run_id: first.runId }]);
});

test("a failed activation rolls back deactivation of the previous dataset", async () => {
  const first = await runPipeline(pool, directory);
  await pool.query(`
    CREATE FUNCTION block_activation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'private database detail'; END $$;
    CREATE TRIGGER block_activation BEFORE UPDATE ON pipeline_runs
      FOR EACH ROW WHEN (NEW.active) EXECUTE FUNCTION block_activation()`);
  await expect(runPipeline(pool, directory)).rejects.toMatchObject({ message: "database_error" });
  expect(await runs()).toMatchObject([
    { run_id: first.runId, active: true },
    { status: "failed", active: false, failure_code: "database_error", summary: { observations: { input: 1 } } },
  ]);
});

test("independent reconciliation detects a missing stored record before publication", async () => {
  await pool.query(`
    CREATE FUNCTION lose_event() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN DELETE FROM observations WHERE event_id = NEW.event_id; RETURN NEW; END $$;
    CREATE TRIGGER lose_event AFTER INSERT ON observations FOR EACH ROW EXECUTE FUNCTION lose_event()`);
  await expect(runPipeline(pool, directory)).rejects.toMatchObject({ code: "validation_error" });
  expect(await runs()).toMatchObject([{ status: "failed", active: false, failure_code: "validation_error" }]);
});

test("an import lock blocks competitors and an abandoned run is recovered after disconnect", async () => {
  const owner = await pool.connect();
  try {
    await owner.query("SELECT pg_advisory_lock(hashtext('ai-clinic:import'))");
    await owner.query("INSERT INTO pipeline_runs DEFAULT VALUES");
    await expect(runPipeline(pool, directory)).rejects.toMatchObject({ code: "import_busy" });
    expect(await runs()).toMatchObject([{ status: "running", active: false }]);
  } finally {
    owner.release(true);
  }
  await runPipeline(pool, directory);
  expect(await runs()).toMatchObject([
    { status: "failed", failure_code: "interrupted", active: false },
    { status: "succeeded", active: true },
  ]);
});

test("header-only child files are visible in the report without inventing issues", async () => {
  await csv("observations.csv");
  const { files } = await runPipeline(pool, directory);
  expect(files.observations).toMatchObject({
    input: 0, warning: "header_only", issueCount: 0, affectedRows: 0, rules: {},
  });
});

test("incorrect per-rule counts block publication even when outcome totals balance", async () => {
  await pool.query(`
    CREATE FUNCTION corrupt_summary() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.summary = jsonb_set(NEW.summary, '{patients,rules,missing_value}', '2');
      RETURN NEW;
    END $$;
    CREATE TRIGGER corrupt_summary BEFORE UPDATE OF summary ON pipeline_runs
      FOR EACH ROW EXECUTE FUNCTION corrupt_summary()`);
  await expect(runPipeline(pool, directory)).rejects.toMatchObject({ code: "validation_error" });
  expect(await runs()).toMatchObject([{ status: "failed", active: false }]);
});

test("a database failure rolls back the current file including its quality issues", async () => {
  const first = await runPipeline(pool, directory);
  await pool.query(`
    CREATE FUNCTION block_issues() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'private database detail'; END $$;
    CREATE TRIGGER block_issues BEFORE INSERT ON data_quality_issues
      FOR EACH ROW WHEN (NEW.source_file = 'conditions.csv') EXECUTE FUNCTION block_issues()`);
  await expect(runPipeline(pool, directory)).rejects.toMatchObject({ message: "conditions.csv: database_error" });
  const [active, failed] = await runs();
  expect(active).toMatchObject({ run_id: first.runId, active: true });
  expect(failed).toMatchObject({ status: "failed", active: false, failure_code: "database_error" });
  expect(Object.keys(failed.summary)).toEqual(["patients"]);
  const records = await pool.query("SELECT run_id FROM conditions WHERE run_id = $1", [failed.run_id]);
  expect(records.rowCount).toBe(0);
});

function runCli(args: string[], interrupt = false) {
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["dist/src/cli.js", ...args], {
      env: { ...process.env, NODE_ENV: "test", PGOPTIONS: "-c search_path=" + schema },
      timeout: 10000, killSignal: "SIGKILL",
    });
    let output = "";
    child.stdout.on("data", chunk => {
      output += chunk;
      if (interrupt && output.includes("Processing conditions.csv")) {
        interrupt = false;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", chunk => { output += chunk; });
    child.once("error", reject);
    child.once("close", code => resolve({ code, output }));
  });
}

test("CLI reports only aggregate results and handles paths containing spaces", async () => {
  const alternate = join(directory, "alternate folder");
  await mkdir(alternate);
  for (const file of Object.keys(headers)) await copyFile(join(directory, file), join(alternate, file));
  const { code, output } = await runCli(["--data-dir", alternate]);
  expect(code).toBe(0);
  expect(output).toContain("Succeeded | active run");
  expect(output).toContain("conditions.csv | input 4 | accepted 1 | warnings 0 | rejected 2 | duplicates 1 | stored 1");
  expect(output).toContain("Issues 2 | affected rows 1");
  expect(output).toContain("exact_duplicate: 1");
  expect(output).toContain("Duration");
  expect(output).not.toContain(directory);
  expect(output).not.toMatch(/orphan|malformed|44054006|Diabetes|2000-01-01|Metformin/);
});

test("CLI rejects invalid options and missing inputs without echoing arguments", async () => {
  const usage = await runCli(["--private-marker"]);
  expect(usage.code).toBe(2);
  expect(usage.output).not.toContain("private-marker");
  const missing = await runCli(["--data-dir", join(directory, "private-marker")]);
  expect(missing.code).toBe(2);
  expect(missing.output).toContain("input_error");
  expect(missing.output).not.toContain("private-marker");
  expect(await runs()).toEqual([]);
});

test("CLI termination rolls back the current file and keeps the active run", async () => {
  const first = await runPipeline(pool, directory);
  await csv("conditions.csv", ...Array(10000).fill("2020-01-01,,test,,44054006,Diabetes"));
  const stopped = await runCli(["--data-dir", directory], true);
  expect(stopped.code).toBe(130);
  expect(stopped.output).toContain("interrupted");
  expect(await runs()).toMatchObject([
    { run_id: first.runId, active: true },
    { status: "failed", failure_code: "interrupted", active: false },
  ]);
});
