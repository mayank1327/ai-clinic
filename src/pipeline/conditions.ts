import type { PoolClient } from "pg";
import { conditionLabels } from "./condition-labels";
import type { CsvRecord } from "./intake";
import { createProtector } from "./privacy";
import { datePair, reject, startFile, validateClinicalRows, type Issue, type Protector } from "./processing";

function prepare(record: CsvRecord, protector: Protector) {
  const row = record.rowNumber;
  if ("error" in record) return reject(row, record.ruleCode, null);
  const { fields } = record;
  const id = protector.reference("patient", fields.PATIENT);
  if (!id) return reject(row, "missing_patient", "PATIENT");

  const issues: Issue[] = [];
  const rawCode = fields.CODE.trim();
  const rawLabel = fields.DESCRIPTION.trim();
  const code = /^[0-9]{6,18}$/.test(rawCode) ? rawCode : null;
  const description = conditionLabels.has(rawLabel) ? rawLabel : null;
  if (!code && !description) return reject(row, "missing_identity", null);
  if (!code) issues.push({ field: "CODE", rule: rawCode ? "invalid_value" : "missing_value", action: "warning" });
  if (!description) {
    issues.push({ field: "DESCRIPTION", rule: rawLabel ? "unsafe_text" : "missing_value", action: "warning" });
  }

  const encounter = protector.reference("encounter", fields.ENCOUNTER);
  if (!encounter && fields.ENCOUNTER.trim()) {
    issues.push({ field: "ENCOUNTER", rule: "invalid_value", action: "warning" });
  }
  const [start, stop] = datePair(fields, "START", "STOP", issues);
  return {
    row, id: id.toString("hex"),
    fingerprint: protector.fingerprint("conditions.csv", fields).toString("hex"),
    data: { code, description, encounter: encounter?.toString("hex"), start, stop }, issues,
  };
}

export function startConditions(db: PoolClient, runId: string, protector = createProtector()) {
  return startFile(db, runId, "conditions.csv", row => prepare(row, protector), storeConditions);
}

async function storeConditions(db: PoolClient, runId: string) {
  await validateClinicalRows(db, runId);
  const stored = await db.query(`
    INSERT INTO conditions (run_id, patient_id, encounter_id, code, description, start_date, stop_date)
    SELECT $1, patient_id, decode(data->>'encounter', 'hex'), data->>'code', data->>'description',
           (data->>'start')::date, (data->>'stop')::date
    FROM pg_temp.record_stage WHERE patient_id IS NOT NULL`, [runId]);
  return stored.rowCount;
}
