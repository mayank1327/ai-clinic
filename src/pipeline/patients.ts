import type { PoolClient } from "pg";
import { calendarDate } from "./dates";
import type { CsvBatch, CsvRecord } from "./intake";
import { createProtector } from "./privacy";

type Protector = ReturnType<typeof createProtector>;
type Issue = {
  field: string | null;
  rule: string;
  action: "warning" | "corrected";
};

function prepare(record: CsvRecord, protector: Protector) {
  const row = record.rowNumber;
  const reject = (rule: string, field: string | null) =>
    ({ row, issues: [{ field, rule, action: "rejected" }] });
  if ("error" in record) return reject(record.ruleCode, null);

  const { fields } = record;
  const id = protector.reference("patient", fields.Id);
  if (!id) return reject(fields.Id.trim() ? "invalid_value" : "missing_patient", "Id");

  const issues: Issue[] = [];
  function date(field: "BIRTHDATE" | "DEATHDATE") {
    const raw = fields[field];
    if (!raw.trim()) {
      if (field === "BIRTHDATE") issues.push({ field, rule: "missing_value", action: "warning" });
      return null;
    }
    const value = calendarDate(raw);
    if (!value) issues.push({ field, rule: "invalid_date", action: "warning" });
    return value;
  }

  let birth = date("BIRTHDATE");
  let death = date("DEATHDATE");
  if (birth && death && death < birth) {
    birth = death = null;
    issues.push({ field: null, rule: "date_order", action: "warning" });
  }
  for (const [field, value] of [["BIRTHDATE", birth], ["DEATHDATE", death]] as const) {
    if (value && value !== fields[field]) {
      issues.push({ field, rule: "date_normalized", action: "corrected" });
    }
  }

  const label = fields.GENDER.trim().toUpperCase();
  const gender = ["F", "M", "X"].includes(label) ? label : null;
  if (!gender) {
    issues.push({ field: "GENDER", rule: label ? "invalid_value" : "missing_value", action: "warning" });
  } else if (gender !== fields.GENDER) {
    issues.push({ field: "GENDER", rule: "category_normalized", action: "corrected" });
  }

  return {
    row, id: id.toString("hex"),
    fingerprint: protector.fingerprint("patients.csv", fields).toString("hex"),
    birth, death, gender, issues,
  };
}

export async function startPatients(db: PoolClient, runId: string, protector = createProtector()) {
  if (db.getTransactionStatus() !== "T") throw new Error("Patient processing requires a transaction.");
  try {
    const run = await db.query(`
      SELECT run_id FROM pipeline_runs
      WHERE run_id = $1 AND status = 'running' AND NOT (summary ? 'patients')
      FOR UPDATE`, [runId]);
    if (!run.rowCount) throw new Error();
    await db.query(`
      CREATE TEMP TABLE patient_stage (
        row_number bigint PRIMARY KEY, patient_id bytea, fingerprint bytea,
        birth_date date, death_date date, gender text, issues jsonb NOT NULL
      ) ON COMMIT DROP`);
  } catch {
    throw new Error("Cannot initialize patient processing.");
  }

  let finished = false;
  return {
    async write(batch: CsvBatch) {
      if (finished) throw new Error("Patient processing already finished.");
      if (batch.sourceFile !== "patients.csv") throw new Error("Expected a patient batch.");
      try {
        const rows = batch.records.map(record => prepare(record, protector));
        await db.query(`
          INSERT INTO patient_stage
          SELECT "row", decode(id, 'hex'), decode(fingerprint, 'hex'), birth, death, gender, issues
          FROM jsonb_to_recordset($1) AS r(
            "row" bigint, id text, fingerprint text, birth date, death date, gender text, issues jsonb
          )`, [JSON.stringify(rows)]);
      } catch {
        throw new Error("Cannot process patient batch.");
      }
    },

    async finish() {
      if (finished) throw new Error("Patient processing already finished.");
      finished = true;
      try {
        return await finalize(db, runId);
      } catch {
        throw new Error("Cannot finalize patient records.");
      }
    },
  };
}

async function finalize(db: PoolClient, runId: string) {
  // A later conflict invalidates every version, including earlier exact copies.
  await db.query(`
    WITH repeated AS (
      SELECT patient_id, min(row_number) AS first_row, count(DISTINCT fingerprint) > 1 AS conflict
      FROM patient_stage WHERE patient_id IS NOT NULL GROUP BY patient_id HAVING count(*) > 1
    )
    UPDATE patient_stage s SET patient_id = NULL, issues = CASE WHEN r.conflict
      THEN '[{"field":"Id","rule":"conflicting_patient","action":"rejected"}]'::jsonb
      ELSE '[{"rule":"exact_duplicate","action":"duplicate_removed"}]'::jsonb END
    FROM repeated r WHERE s.patient_id = r.patient_id AND (r.conflict OR s.row_number <> r.first_row)`);

  const stored = await db.query(`
    INSERT INTO patients (run_id, patient_id, birth_date, death_date, gender)
    SELECT $1, patient_id, birth_date, death_date, gender FROM patient_stage
    WHERE patient_id IS NOT NULL`, [runId]);

  const issues = await db.query(`
    INSERT INTO data_quality_issues (run_id, source_file, row_number, field, rule_code, action)
    SELECT $1, 'patients.csv', row_number, i.field, i.rule, i.action
    FROM patient_stage CROSS JOIN LATERAL jsonb_to_recordset(issues)
      AS i(field text, rule text, action text)`, [runId]);

  const totals = await db.query<{
    input: number; accepted_with_warnings: number; rejected: number; duplicate_removed: number;
  }>(`
    SELECT count(*)::int AS input,
      count(*) FILTER (WHERE issues @> '[{"action":"warning"}]')::int AS accepted_with_warnings,
      count(*) FILTER (WHERE issues @> '[{"action":"rejected"}]')::int AS rejected,
      count(*) FILTER (WHERE issues @> '[{"action":"duplicate_removed"}]')::int AS duplicate_removed
    FROM patient_stage`);
  const rules = await db.query<{ rule_code: string; affected: number }>(`
    SELECT rule_code, count(DISTINCT row_number)::int AS affected
    FROM data_quality_issues WHERE run_id = $1 AND source_file = 'patients.csv' GROUP BY rule_code`, [runId]);
  const counts = totals.rows[0];
  if (!counts.input || stored.rowCount === null) throw new Error();
  const summary = {
    ...counts,
    accepted: stored.rowCount - counts.accepted_with_warnings,
    rules: Object.fromEntries(rules.rows.map(r => [r.rule_code, r.affected])),
  };
  await db.query("UPDATE pipeline_runs SET summary = jsonb_set(summary, '{patients}', $2::jsonb) WHERE run_id = $1",
    [runId, JSON.stringify(summary)]);
  await db.query("DROP TABLE pg_temp.patient_stage");
  return { summary, issueCount: issues.rowCount };
}
