import { randomBytes } from "node:crypto";
import { resolveDrug } from "../src/pipeline/drugs";
import type { CsvRecord } from "../src/pipeline/intake";
import { startMedications } from "../src/pipeline/medications";
import { createProtector } from "../src/pipeline/privacy";
import { processingDb } from "./processing-db";

test.each([
  ["amLODIPine 2.5 MG Oral Tablet", ["amlodipine"]],
  ["Amlodipine 5 MG Oral Tablet", ["amlodipine"]],
  ["Metformin HCl 850 MG Oral Tablet", ["metformin"]],
  ["Amoxicillin 250 MG / Clavulanate 125 MG Oral Tablet", ["amoxicillin", "clavulanate"]],
  ["Acetaminophen/Hydrocodone", ["acetaminophen", "hydrocodone"]],
  ["Metformin 500 MG / Canagliflozin 50 MG Oral Tablet", ["metformin", "canagliflozin"]],
  ["Acetaminophen 21.7 MG/ML / Dextromethorphan Hydrobromide 1 MG/ML / doxylamine succinate 0.417 MG/ML Oral Solution",
    ["acetaminophen", "dextromethorphan", "doxylamine"]],
] as const)("maps all ingredients in %s", (label, expected) => {
  expect(resolveDrug(null, label)).toEqual({ description: label, names: expected });
});

test("uses reviewed codes alone but never infers a complete mapping from partial or conflicting evidence", () => {
  expect(resolveDrug("860975", "").names).toEqual(["metformin"]);
  expect(resolveDrug("860975", "Amlodipine 5 MG Oral Tablet").names).toBeNull();
  expect(resolveDrug("860975", "Metformin 500 MG / unknown 50 MG Oral Tablet").names).toBeNull();
  expect(resolveDrug(null, "NotMetformin 500 MG").names).toBeNull();
  expect(resolveDrug("748962", "Camila 28 Day Pack").names).toBeNull();
});

describe("medication import", () => {
  const fixture = processingDb();
  const protector = createProtector(randomBytes(32).toString("hex"));
  let runId: string;

  beforeEach(async () => {
    runId = await fixture.newRun();
    await fixture.client.query("INSERT INTO patients (run_id, patient_id) VALUES ($1, $2)",
      [runId, protector.reference("patient", "known")]);
  });

  function row(rowNumber: number, changes: Record<string, string> = {}): CsvRecord {
    return { rowNumber, fields: {
      PATIENT: "known", ENCOUNTER: "visit", START: "2020-01-01", STOP: "",
      CODE: "860975", DESCRIPTION: "24 HR Metformin hydrochloride 500 MG Extended Release Oral Tablet",
      DISPENSES: "", REASONCODE: "", ...changes,
    }};
  }

  async function load(...batches: CsvRecord[][]) {
    const service = await startMedications(fixture.client, runId, protector);
    for (const records of batches) await service.write({ sourceFile: "medications.csv", records });
    return service.finish();
  }

  test("exact repeats across batches are removed before timestamp precision is lost", async () => {
    const result = await load([row(2)], [row(3), row(4, { START: "2020-01-01T23:15:00-08:00" })]);
    expect(result.summary).toEqual({
      input: 3, accepted: 2, accepted_with_warnings: 0, rejected: 0, duplicate_removed: 1,
      rules: { drug_normalized: 2, date_normalized: 1, exact_duplicate: 1 },
    });
    const events = await fixture.client.query(`
      SELECT encounter_id, generic_names, start_date::text, stop_date, reason_code, dispenses
      FROM medications WHERE run_id = $1`, [runId]);
    expect(events.rows).toHaveLength(2);
    for (const event of events.rows) expect(event).toEqual({
      encounter_id: protector.reference("encounter", "visit"), generic_names: ["metformin"],
      start_date: "2020-01-01", stop_date: null, reason_code: null, dispenses: null,
    });
  });

  test("missing, impossible and reversed starts stay unknown alongside later prescriptions", async () => {
    const result = await load([row(2, { START: "" }), row(3, { START: "2021-02-29" }),
      row(4, { STOP: "2019-12-01" }), row(5, { START: "2023-05-01", STOP: "invalid" })]);
    expect(result.summary).toMatchObject({
      accepted_with_warnings: 4, rules: { missing_value: 1, invalid_date: 2, date_order: 1 },
    });
    const { rows } = await fixture.client.query(`
      SELECT count(*)::int AS total, count(start_date)::int AS dated, count(stop_date)::int AS stops,
        min(start_date)::text AS earliest_known, bool_or(start_date IS NULL) AS uncertain
      FROM medications WHERE run_id = $1 AND generic_names @> ARRAY['metformin']`, [runId]);
    expect(rows[0]).toEqual({ total: 4, dated: 1, stops: 0, earliest_known: "2023-05-01", uncertain: true });
  });

  test("preserves safe unresolved products and excludes sensitive text and invalid optional fields", async () => {
    const result = await load([row(2, { CODE: "748962", DESCRIPTION: "Camila 28 Day Pack" }),
      row(3, { CODE: "999999", DESCRIPTION: "private narrative", REASONCODE: "private reason", DISPENSES: "-1" }),
      row(4, { CODE: "562251", DESCRIPTION: "Amoxicillin 250 MG / Clavulanate 125 MG Oral Tablet",
        REASONCODE: "44054006", DISPENSES: "2" })]);
    expect(result.summary).toMatchObject({ accepted: 1, accepted_with_warnings: 2,
      rules: { drug_normalized: 1, unmapped_drug: 2, unsafe_text: 1, invalid_value: 1 } });
    expect(result.issueCount).toBe(6);
    const { rows } = await fixture.client.query(`
      SELECT description, generic_names, dispenses, reason_code FROM medications WHERE run_id = $1 ORDER BY code`, [runId]);
    expect(rows[0]).toMatchObject({ generic_names: ["amoxicillin", "clavulanate"], dispenses: 2, reason_code: "44054006" });
    expect(rows[1]).toMatchObject({ description: "Camila 28 Day Pack", generic_names: null });
    expect(rows[2]).toEqual({ description: null, generic_names: null, dispenses: null, reason_code: null });
  });

  test("rejects missing identities and references that exist only in another run", async () => {
    await fixture.client.query("INSERT INTO patients (run_id, patient_id) VALUES ($1, $2)",
      [await fixture.newRun(), protector.reference("patient", "elsewhere")]);
    const result = await load([row(2, { PATIENT: "" }), row(3, { PATIENT: "elsewhere" }),
      row(4, { CODE: "", DESCRIPTION: "" })]);
    expect(result.summary).toMatchObject({ rejected: 3,
      rules: { missing_patient: 1, unknown_patient: 1, missing_identity: 1 } });
    expect(result.issueCount).toBe(3);
  });
});
