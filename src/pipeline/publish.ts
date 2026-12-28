import type { Pool, PoolClient } from "pg";
import { readCsvFiles, IntakeError, type SourceFile } from "./intake";
import { startPatients } from "./patients";
import { startConditions } from "./conditions";
import { startMedications } from "./medications";
import { startObservations } from "./observations";
import { createProtector } from "./privacy";
import { ProcessingDatabaseError } from "./processing";
import { ReconciliationError, verifyRun } from "./report";

const processors = {
  "patients.csv": startPatients,
  "conditions.csv": startConditions,
  "medications.csv": startMedications,
  "observations.csv": startObservations,
};

type Failure = "input_error" | "parse_error" | "validation_error" | "interrupted" |
  "database_error" | "internal_error" | "import_busy";

export class PipelineError extends Error {
  constructor(readonly code: Failure, readonly runId?: string, readonly sourceFile?: SourceFile) {
    super(sourceFile ? `${sourceFile}: ${code}` : code);
  }
}

async function beginRun(db: PoolClient): Promise<string> {
  // A session lock spans file commits and is released if the importing process dies.
  const lock = await db.query("SELECT pg_try_advisory_lock(hashtext('ai-clinic:import')) AS acquired");
  if (!lock.rows[0].acquired) throw new PipelineError("import_busy");
  await db.query(`
    UPDATE pipeline_runs SET status = 'failed', completed_at = clock_timestamp(), failure_code = 'interrupted'
    WHERE status = 'running'`);
  const run = await db.query("INSERT INTO pipeline_runs DEFAULT VALUES RETURNING run_id");
  return run.rows[0].run_id;
}

export async function runPipeline(pool: Pool, directory: string, signal?: AbortSignal,
  progress?: (stage: SourceFile | "verifying" | "publishing") => void) {
  let db: PoolClient | undefined;
  let runId: string | undefined;
  let current: SourceFile | undefined;
  let disconnected = false;
  const inputs = new Map<SourceFile, number>();
  try {
    const protector = createProtector();
    for await (const { sourceFile, batches } of readCsvFiles(directory)) {
      signal?.throwIfAborted();
      if (!db) {
        db = await pool.connect();
        db.on("error", () => { disconnected = true; });
        runId = await beginRun(db);
      }
      current = sourceFile;
      progress?.(sourceFile);
      await db.query("BEGIN");
      const service = await processors[sourceFile](db, runId!, protector);
      let count = 0;
      for await (const batch of batches) {
        signal?.throwIfAborted();
        count += batch.records.length;
        await service.write(batch);
      }
      await service.finish();
      signal?.throwIfAborted();
      await db.query("COMMIT");
      inputs.set(sourceFile, count);
    }
    current = undefined;
    if (!db || !runId) throw new ReconciliationError();
    progress?.("verifying");
    const { files, summary } = await verifyRun(db, runId, inputs);
    signal?.throwIfAborted();

    progress?.("publishing");
    await db.query("BEGIN");
    await db.query("UPDATE pipeline_runs SET active = false WHERE active");
    const published = await db.query(`
      UPDATE pipeline_runs SET active = true, status = 'succeeded', completed_at = clock_timestamp()
      WHERE run_id = $1 AND status = 'running' AND summary = $2::jsonb
    `, [runId, JSON.stringify(summary)]);
    if (published.rowCount !== 1) throw new ReconciliationError();
    signal?.throwIfAborted();
    await db.query("COMMIT");
    return { runId, files };
  } catch (error) {
    if (error instanceof PipelineError) throw error;
    const code = signal?.aborted ? "interrupted"
      : error instanceof IntakeError ? (error.code === "invalid_csv" ? "parse_error" : "input_error")
      : error instanceof ReconciliationError ? "validation_error"
      : disconnected || error instanceof ProcessingDatabaseError || (error instanceof Error && "code" in error)
        ? "database_error" : "internal_error";
    if (db && runId && !disconnected) {
      try {
        if (db.getTransactionStatus() !== "I") await db.query("ROLLBACK");
        await db.query(`
          UPDATE pipeline_runs SET status = 'failed', completed_at = clock_timestamp(), failure_code = $2
          WHERE run_id = $1 AND status = 'running'
        `, [runId, code]);
      } catch {
        // An unavailable database leaves the inactive run for recovery on the next import.
      }
    }
    throw new PipelineError(code, runId, error instanceof IntakeError ? error.sourceFile : current);
  } finally {
    // Retire the dedicated session so its import lock cannot return to the pool.
    db?.release(true);
  }
}
