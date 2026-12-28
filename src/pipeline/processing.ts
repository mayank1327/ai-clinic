import type { PoolClient } from "pg";
import type { CsvBatch, CsvRecord, SourceFile } from "./intake";
import type { createProtector } from "./privacy";
import { calendarDate } from "./dates";

export class ProcessingDatabaseError extends Error {}

function safeFailure(error: unknown, message: string) {
  return error instanceof Error && "code" in error
    ? new ProcessingDatabaseError(message)
    : new Error(message);
}

export type Protector = ReturnType<typeof createProtector>;
export type Issue = {
  field: string | null;
  rule: string;
  action: "warning" | "corrected" | "rejected";
};

export function reject(row: number, rule: string, field: string | null) {
  return { row, issues: [{ field, rule, action: "rejected" }] };
}

export function datePair(fields: Record<string, string>, first: string, last: string, issues: Issue[]) {
  function read(field: string) {
    const raw = fields[field];
    if (!raw.trim()) {
      if (field === first) issues.push({ field, rule: "missing_value", action: "warning" });
      return null;
    }
    const value = calendarDate(raw);
    if (!value) issues.push({ field, rule: "invalid_date", action: "warning" });
    return value;
  }
  const start = read(first);
  const stop = read(last);
  if (start && stop && stop < start) {
    issues.push({ field: null, rule: "date_order", action: "warning" });
    return [null, null] as const;
  }
  for (const [field, value] of [[first, start], [last, stop]] as const) {
    if (value && value !== fields[field]) issues.push({ field, rule: "date_normalized", action: "corrected" });
  }
  return [start, stop] as const;
}

// One file at a time per transaction. Only protected fields and safe issue metadata enter staging.
export async function startFile(
  db: PoolClient, runId: string, file: SourceFile,
  prepare: (record: CsvRecord) => object,
  store: (db: PoolClient, runId: string) => Promise<number | null>,
) {
  const name = file.slice(0, -4);
  const label = name === "patients" ? "patient" : name;
  if (db.getTransactionStatus() !== "T") throw new Error("Processing requires a transaction.");
  try {
    const run = await db.query(`
      SELECT run_id FROM pipeline_runs
      WHERE run_id = $1 AND status = 'running' AND NOT (summary ? $2)
      FOR UPDATE`, [runId, name]);
    if (!run.rowCount) throw new Error();
    await db.query(`
      CREATE TEMP TABLE record_stage (
        row_number bigint PRIMARY KEY, patient_id bytea, fingerprint bytea,
        data jsonb, issues jsonb NOT NULL
      ) ON COMMIT DROP`);
  } catch (error) {
    throw safeFailure(error, `Cannot initialize ${label} processing.`);
  }

  let finished = false;
  return {
    async write(batch: CsvBatch) {
      if (finished) throw new Error("Processing already finished.");
      if (batch.sourceFile !== file) throw new Error(`Expected a ${label} batch.`);
      try {
        const rows = batch.records.map(prepare);
        await db.query(`
          INSERT INTO pg_temp.record_stage
          SELECT "row", decode(id, 'hex'), decode(fingerprint, 'hex'), data, issues
          FROM jsonb_to_recordset($1) AS r("row" bigint, id text, fingerprint text, data jsonb, issues jsonb)
        `, [JSON.stringify(rows)]);
      } catch (error) {
        throw safeFailure(error, `Cannot process ${label} batch.`);
      }
    },

    async finish() {
      if (finished) throw new Error("Processing already finished.");
      finished = true;
      try {
        const stored = await store(db, runId);
        const result = await summarize(db, runId, file, stored);
        await db.query("DROP TABLE pg_temp.record_stage");
        return result;
      } catch (error) {
        throw safeFailure(error, `Cannot finalize ${label} records.`);
      }
    },
  };
}

async function summarize(db: PoolClient, runId: string, file: SourceFile, stored: number | null) {
  const issues = await db.query(`
    INSERT INTO data_quality_issues (run_id, source_file, row_number, field, rule_code, action)
    SELECT $1, $2, row_number, i.field, i.rule, i.action
    FROM pg_temp.record_stage CROSS JOIN LATERAL jsonb_to_recordset(issues)
      AS i(field text, rule text, action text)`, [runId, file]);

  const totals = await db.query<{
    input: number; accepted_with_warnings: number; rejected: number; duplicate_removed: number;
  }>(`
    SELECT count(*)::int AS input,
      count(*) FILTER (WHERE issues @> '[{"action":"warning"}]')::int AS accepted_with_warnings,
      count(*) FILTER (WHERE issues @> '[{"action":"rejected"}]')::int AS rejected,
      count(*) FILTER (WHERE issues @> '[{"action":"duplicate_removed"}]')::int AS duplicate_removed
    FROM pg_temp.record_stage`);
  const rules = await db.query<{ rule_code: string; affected: number }>(`
    SELECT rule_code, count(DISTINCT row_number)::int AS affected
    FROM data_quality_issues WHERE run_id = $1 AND source_file = $2 GROUP BY rule_code`, [runId, file]);
  const counts = totals.rows[0];
  if (stored === null || (!counts.input && file === "patients.csv")) throw new Error();
  const summary = {
    ...counts, accepted: stored - counts.accepted_with_warnings,
    rules: Object.fromEntries(rules.rows.map(r => [r.rule_code, r.affected])),
  };
  await db.query("UPDATE pipeline_runs SET summary = jsonb_set(summary, ARRAY[$2::text], $3::jsonb) WHERE run_id = $1",
    [runId, file.slice(0, -4), JSON.stringify(summary)]);
  return { summary, issueCount: issues.rowCount };
}

export async function removeDuplicates(db: PoolClient) {
  await db.query(`
    WITH repeats AS (
      SELECT row_number, row_number() OVER (PARTITION BY fingerprint ORDER BY row_number) AS occurrence
      FROM pg_temp.record_stage WHERE patient_id IS NOT NULL
    )
    UPDATE pg_temp.record_stage s SET patient_id = NULL,
      issues = '[{"rule":"exact_duplicate","action":"duplicate_removed"}]'::jsonb
    FROM repeats r WHERE s.row_number = r.row_number AND r.occurrence > 1`);
}

export async function validateClinicalRows(db: PoolClient, runId: string) {
  await db.query(`
    UPDATE pg_temp.record_stage s SET patient_id = NULL,
      issues = '[{"field":"PATIENT","rule":"unknown_patient","action":"rejected"}]'::jsonb
    WHERE s.patient_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM patients p WHERE p.run_id = $1 AND p.patient_id = s.patient_id
    )`, [runId]);
  await removeDuplicates(db);
}
