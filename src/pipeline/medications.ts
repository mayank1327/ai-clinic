import type { PoolClient } from "pg";
import { resolveDrug } from "./drugs";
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
  const code = /^\d{1,18}$/.test(rawCode) ? rawCode : null;
  const label = fields.DESCRIPTION.trim();
  const { description, names } = resolveDrug(code, label);
  if (!code && !description) return reject(row, "missing_identity", null);
  if (!code) issues.push({ field: "CODE", rule: rawCode ? "invalid_value" : "missing_value", action: "warning" });
  if (!description) {
    issues.push({ field: "DESCRIPTION", rule: label ? "unsafe_text" : "missing_value", action: "warning" });
  }
  issues.push(names
    ? { field: null, rule: "drug_normalized", action: "corrected" }
    : { field: null, rule: "unmapped_drug", action: "warning" });

  const encounter = protector.reference("encounter", fields.ENCOUNTER);
  if (!encounter && fields.ENCOUNTER.trim()) {
    issues.push({ field: "ENCOUNTER", rule: "invalid_value", action: "warning" });
  }
  const [start, stop] = datePair(fields, "START", "STOP", issues);
  const reason = fields.REASONCODE.trim();
  const reasonCode = /^\d{6,18}$/.test(reason) ? reason : null;
  if (reason && !reasonCode) issues.push({ field: "REASONCODE", rule: "invalid_value", action: "warning" });

  const count = fields.DISPENSES.trim();
  const dispenses = /^\d+$/.test(count) && Number(count) <= 2147483647 ? Number(count) : null;
  if (count && dispenses === null) issues.push({ field: "DISPENSES", rule: "invalid_value", action: "warning" });

  return {
    row, id: id.toString("hex"),
    fingerprint: protector.fingerprint("medications.csv", fields).toString("hex"),
    data: { code, description, generic_names: names, encounter: encounter?.toString("hex"),
      start_date: start, stop_date: stop, dispenses, reason_code: reasonCode },
    issues,
  };
}

export function startMedications(db: PoolClient, runId: string, protector = createProtector()) {
  return startFile(db, runId, "medications.csv", row => prepare(row, protector), storeMedications);
}

async function storeMedications(db: PoolClient, runId: string) {
  await validateClinicalRows(db, runId);
  const stored = await db.query(`
    INSERT INTO medications (run_id, patient_id, encounter_id, code, description, generic_names,
                             start_date, stop_date, dispenses, reason_code)
    SELECT $1, patient_id, decode(m.encounter, 'hex'), m.code, m.description, m.generic_names,
           m.start_date, m.stop_date, m.dispenses, m.reason_code
    FROM pg_temp.record_stage CROSS JOIN LATERAL jsonb_to_record(data) AS m(
      encounter text, code text, description text, generic_names text[],
      start_date date, stop_date date, dispenses integer, reason_code text
    ) WHERE patient_id IS NOT NULL`, [runId]);
  return stored.rowCount;
}
