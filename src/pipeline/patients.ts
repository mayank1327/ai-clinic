import type { PoolClient } from "pg";
import type { CsvRecord } from "./intake";
import { createProtector } from "./privacy";
import { datePair, reject, removeDuplicates, startFile, type Issue, type Protector } from "./processing";

function prepare(record: CsvRecord, protector: Protector) {
  const row = record.rowNumber;
  if ("error" in record) return reject(row, record.ruleCode, null);

  const { fields } = record;
  const id = protector.reference("patient", fields.Id);
  if (!id) return reject(row, fields.Id.trim() ? "invalid_value" : "missing_patient", "Id");

  const issues: Issue[] = [];
  const [birth, death] = datePair(fields, "BIRTHDATE", "DEATHDATE", issues);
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
    data: { birth, death, gender }, issues,
  };
}

export function startPatients(db: PoolClient, runId: string, protector = createProtector()) {
  return startFile(db, runId, "patients.csv", row => prepare(row, protector), storePatients);
}

async function storePatients(db: PoolClient, runId: string) {
  // Resolve conflicting identities before removing any identical copies.
  await db.query(`
    UPDATE pg_temp.record_stage SET patient_id = NULL,
      issues = '[{"field":"Id","rule":"conflicting_patient","action":"rejected"}]'::jsonb
    WHERE patient_id IN (
      SELECT patient_id FROM pg_temp.record_stage WHERE patient_id IS NOT NULL
      GROUP BY patient_id HAVING count(DISTINCT fingerprint) > 1
    )`);
  await removeDuplicates(db);

  const stored = await db.query(`
    INSERT INTO patients (run_id, patient_id, birth_date, death_date, gender)
    SELECT $1, patient_id, (data->>'birth')::date, (data->>'death')::date, data->>'gender'
    FROM pg_temp.record_stage WHERE patient_id IS NOT NULL`, [runId]);
  return stored.rowCount;
}
