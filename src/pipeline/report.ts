import type { PoolClient } from "pg";
import type { SourceFile } from "./intake";

export type FileSummary = {
  input: number;
  accepted: number;
  accepted_with_warnings: number;
  rejected: number;
  duplicate_removed: number;
  rules: Record<string, number>;
};

export class ReconciliationError extends Error {}

export async function verifyRun(db: PoolClient, runId: string, inputs: Map<SourceFile, number>) {
  const run = await db.query(`
    SELECT summary FROM pipeline_runs
    WHERE run_id = $1 AND status = 'running' AND NOT active AND valid_run_summary(summary, true)
  `, [runId]);
  if (!run.rowCount || inputs.size !== 4) throw new ReconciliationError();

  const summary: Record<string, FileSummary> = run.rows[0].summary;
  const files: Record<string, FileSummary & {
    issueCount: number; affectedRows: number; warning?: "header_only";
  }> = {};

  // Table names come only from the fixed list. Verify stored rows independently of staging.
  for (const table of ["patients", "conditions", "medications", "observations"] as const) {
    const filename = `${table}.csv` as const;
    const stats = summary[table];
    if (inputs.get(filename) !== stats.input) throw new ReconciliationError();

    const stored = await db.query(table === "patients" ? `
      SELECT count(*)::int AS total, 0 AS orphans FROM patients WHERE run_id = $1
    ` : `
      SELECT count(*)::int AS total, count(*) FILTER (WHERE p.patient_id IS NULL)::int AS orphans
      FROM ${table} t LEFT JOIN patients p USING (run_id, patient_id) WHERE t.run_id = $1
    `, [runId]);
    const { total, orphans } = stored.rows[0];
    if (orphans || total !== stats.accepted + stats.accepted_with_warnings ||
        (table === "patients" && !total)) throw new ReconciliationError();

    const audit = await db.query(`
      WITH records AS (
        SELECT row_number, count(*) AS issues,
          bool_or(action = 'warning') AS warned,
          bool_or(action = 'rejected') AS rejected,
          bool_or(action = 'duplicate_removed') AS removed
        FROM data_quality_issues WHERE run_id = $1 AND source_file = $2 GROUP BY row_number
      ), rules AS (
        SELECT rule_code, count(DISTINCT row_number) AS affected
        FROM data_quality_issues WHERE run_id = $1 AND source_file = $2 GROUP BY rule_code
      )
      SELECT coalesce(sum(issues), 0)::int AS issues, count(*)::int AS affected,
        (SELECT coalesce(jsonb_object_agg(rule_code, affected), '{}') FROM rules) = $4::jsonb AS rules_match,
        count(*) FILTER (WHERE warned)::int AS warnings,
        count(*) FILTER (WHERE rejected)::int AS rejected,
        count(*) FILTER (WHERE removed)::int AS duplicates,
        bool_or(row_number > $3 OR (removed AND rejected) OR (warned AND (removed OR rejected))) AS invalid
      FROM records
    `, [runId, filename, stats.input + 1, JSON.stringify(stats.rules)]);
    const counts = audit.rows[0];
    if (!counts.rules_match || counts.invalid || counts.warnings !== stats.accepted_with_warnings ||
        counts.rejected !== stats.rejected || counts.duplicates !== stats.duplicate_removed) {
      throw new ReconciliationError();
    }
    files[table] = { ...stats, issueCount: counts.issues, affectedRows: counts.affected };
    if (stats.input === 0) files[table].warning = "header_only";
  }
  return { summary, files };
}
