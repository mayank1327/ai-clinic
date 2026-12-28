import type { PoolClient } from "pg";
import { calendarDate } from "./dates";
import type { CsvRecord } from "./intake";
import { categories, descriptions, numericTests } from "./observation-vocabulary";
import { createProtector } from "./privacy";
import { reject, startFile, validateClinicalRows, type Issue, type Protector } from "./processing";
import { measurementUnit } from "./units";

const labels = new Set([...descriptions.values()].flat());

function prepare(record: CsvRecord, protector: Protector) {
  const row = record.rowNumber;
  if ("error" in record) return reject(row, record.ruleCode, null);
  const { fields } = record;
  const id = protector.reference("patient", fields.PATIENT);
  if (!id) return reject(row, "missing_patient", "PATIENT");

  const fingerprint = protector.fingerprint("observations.csv", fields).toString("hex");
  const issues: Issue[] = [];
  const rawCode = fields.CODE.trim();
  const code = descriptions.has(rawCode) || /^\d{1,12}(?:-\d)?$/.test(rawCode) ? rawCode : "";
  const label = fields.DESCRIPTION.trim();
  const description = (descriptions.get(code)?.includes(label) ?? labels.has(label)) ? label : null;
  if (!code && !description) return reject(row, "missing_identity", null);
  if (!code) issues.push({ field: "CODE", rule: rawCode ? "invalid_value" : "missing_value", action: "warning" });
  if (!description) {
    issues.push({ field: "DESCRIPTION", rule: label ? "unsafe_text" : "missing_value", action: "warning" });
  }

  const value = fields.VALUE.trim();
  if (!value) return reject(row, "missing_value", "VALUE");
  const rawUnit = fields.UNITS.trim();
  const unit = /^null$/i.test(rawUnit) ? "" : rawUnit;
  const type = fields.TYPE.trim().toLowerCase();
  let result;
  if (type === "numeric") {
    if (descriptions.has(code) && !numericTests.has(code)) return reject(row, "invalid_value", "TYPE");
    if (value.length > 128 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) {
      return reject(row, "invalid_value", "VALUE");
    }
    const measurement = measurementUnit(code, unit);
    if (!measurement) return reject(row, "incompatible_unit", "UNITS");
    if (!measurement.target) {
      issues.push({ field: "UNITS", rule: unit ? "unresolved_unit" : "missing_value", action: "warning" });
    } else if (measurement.target !== unit) {
      issues.push({ field: "UNITS", rule: "unit_normalized", action: "corrected" });
    }
    result = { source_value: value, source_unit: measurement.source,
      normalized_unit: measurement.target, factor: measurement.factor };
  } else if (type === "text") {
    if (numericTests.has(code)) return reject(row, "invalid_value", "TYPE");
    const category = categories.get(code)?.get(value);
    if (!category) return reject(row, "unsafe_text", "VALUE");
    if (unit && unit !== "{nominal}" && !(code === "85318-4" && unit === "ratio")) {
      return reject(row, "incompatible_unit", "UNITS");
    }
    result = { qualitative_code: category, source_unit: unit || null };
    issues.push({ field: "VALUE", rule: "category_normalized", action: "corrected" });
  } else {
    return reject(row, "invalid_value", "TYPE");
  }

  const date = calendarDate(fields.DATE);
  if (!date) {
    issues.push({ field: "DATE", rule: fields.DATE.trim() ? "invalid_date" : "missing_value", action: "warning" });
  } else if (date !== fields.DATE) {
    issues.push({ field: "DATE", rule: "date_normalized", action: "corrected" });
  }
  const encounter = protector.reference("encounter", fields.ENCOUNTER);
  if (!encounter && fields.ENCOUNTER.trim()) {
    issues.push({ field: "ENCOUNTER", rule: "invalid_value", action: "warning" });
  }
  return {
    row, id: id.toString("hex"), fingerprint, issues,
    data: { code: code || null, description, date, encounter: encounter?.toString("hex"), type, ...result },
  };
}

export function startObservations(db: PoolClient, runId: string, protector = createProtector()) {
  return startFile(db, runId, "observations.csv", row => prepare(row, protector), storeObservations);
}

async function storeObservations(db: PoolClient, runId: string) {
  await validateClinicalRows(db, runId);
  const stored = await db.query(`
    INSERT INTO observations (run_id, patient_id, encounter_id, observation_date, code, description,
      value_type, source_value, source_unit, qualitative_code, normalized_value, normalized_unit)
    SELECT $1, patient_id, decode(o.encounter, 'hex'), o.date, o.code, o.description,
      o.type, o.source_value, o.source_unit, o.qualitative_code, o.source_value * o.factor, o.normalized_unit
    FROM pg_temp.record_stage CROSS JOIN LATERAL jsonb_to_record(data) AS o(
      encounter text, date date, code text, description text, type text, source_value numeric,
      source_unit text, qualitative_code text, factor integer, normalized_unit text
    ) WHERE patient_id IS NOT NULL`, [runId]);
  return stored.rowCount;
}
