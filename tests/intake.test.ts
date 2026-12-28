import fs from "node:fs";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCsvBatches, type CsvBatch } from "../src/pipeline/intake";

const headers = {
  "patients.csv": "Id,BIRTHDATE,DEATHDATE,SSN,DRIVERS,PASSPORT,PREFIX,FIRST,LAST,SUFFIX,MAIDEN,MARITAL,RACE,ETHNICITY,GENDER,BIRTHPLACE,ADDRESS,CITY,STATE,COUNTY,ZIP,LAT,LON,HEALTHCARE_EXPENSES,HEALTHCARE_COVERAGE",
  "conditions.csv": "START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION",
  "medications.csv": "START,STOP,PATIENT,PAYER,ENCOUNTER,CODE,DESCRIPTION,BASE_COST,PAYER_COVERAGE,DISPENSES,TOTALCOST,REASONCODE,REASONDESCRIPTION",
  "observations.csv": "DATE,PATIENT,ENCOUNTER,CODE,DESCRIPTION,VALUE,UNITS,TYPE",
};
const condition = "2020-01-01,,test,,44054006,Diabetes";
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clinic-intake-"));
  for (const [file, header] of Object.entries(headers)) {
    const row = header.split(",").map(name => name === "Id" ? "test" : "").join(",");
    await writeFile(join(dir, file), header + "\n" + row + "\n");
  }
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function collect(size = 500) {
  const batches: CsvBatch[] = [];
  for await (const batch of readCsvBatches(dir, size)) batches.push(batch);
  return batches;
}

test("reads the configured folder in dependency order and preserves empty fields", async () => {
  const batches = await collect();
  expect(batches.map(b => b.sourceFile)).toEqual(Object.keys(headers));
  expect(batches[0].records[0]).toMatchObject({ rowNumber: 2, fields: { Id: "test", DEATHDATE: "" } });
  expect(batches[3].records[0]).toMatchObject({ rowNumber: 2, fields: { VALUE: "", UNITS: "" } });
});

test("maps reordered BOM headers, escaped quotes, commas and multiline records without trimming", async () => {
  await writeFile(join(dir, "conditions.csv"),
    '\uFEFFDESCRIPTION,CODE,START,PATIENT,STOP,ENCOUNTER\r\n' +
    '"  label, ""quoted""\r\ncontinued  ",001,2020-02-31,test,,\r\n' +
    'Diabetes,44054006,,test,,');
  const records = (await collect())[1].records;
  expect(records).toEqual([
    { rowNumber: 2, fields: { DESCRIPTION: '  label, "quoted"\r\ncontinued  ', CODE: "001",
      START: "2020-02-31", PATIENT: "test", STOP: "", ENCOUNTER: "" } },
    { rowNumber: 3, fields: { DESCRIPTION: "Diabetes", CODE: "44054006",
      START: "", PATIENT: "test", STOP: "", ENCOUNTER: "" } },
  ]);
});

test.each([
  ["missing_header", ""],
  ["missing_header", "DATE,PATIENT"],
  ["duplicate_header", headers["observations.csv"] + ",DATE"],
  ["unexpected_header", headers["observations.csv"] + ",private_header"],
])("preflight blocks delivery on %s", async (code, header) => {
  await writeFile(join(dir, "observations.csv"), header);
  await expect(readCsvBatches(dir).next()).rejects.toMatchObject({
    code, sourceFile: "observations.csv", message: "observations.csv: " + code,
  });
});

test.each(["missing", "directory"])("preflight rejects a %s in place of the final file", async kind => {
  const path = join(dir, "observations.csv");
  await rm(path);
  if (kind === "directory") await mkdir(path);
  await expect(readCsvBatches(dir).next()).rejects.toMatchObject({
    code: "unreadable_file", sourceFile: "observations.csv",
  });
});

test("a patient header without records is fatal", async () => {
  await writeFile(join(dir, "patients.csv"), headers["patients.csv"] + "\n");
  await expect(collect()).rejects.toMatchObject({ code: "empty_patients" });
});

const testPermissions = process.getuid?.() ? test : test.skip;
testPermissions("an unreadable file fails preflight without disclosing its path", async () => {
  const path = join(dir, "medications.csv");
  await chmod(path, 0);
  await expect(readCsvBatches(dir).next()).rejects.toMatchObject({
    message: "medications.csv: unreadable_file",
  });
});

test("a header-only child yields a visible warning", async () => {
  await writeFile(join(dir, "conditions.csv"), headers["conditions.csv"]);
  expect((await collect())[1]).toEqual({ sourceFile: "conditions.csv", records: [], warning: "header_only" });
});

test("bad widths and blank lines preserve numbering without exposing their fields", async () => {
  await writeFile(join(dir, "conditions.csv"),
    [headers["conditions.csv"], condition, "private,data", "", condition + ",extra", condition].join("\n"));
  const batches = (await collect(2)).filter(b => b.sourceFile === "conditions.csv");
  expect(batches.map(b => b.records.length)).toEqual([2, 2, 1]);
  const rows = batches.flatMap(b => b.records);
  expect(rows.map(r => r.rowNumber)).toEqual([2, 3, 4, 5, 6]);
  expect(rows.slice(1, 4)).toEqual([3, 4, 5].map(rowNumber => ({
    rowNumber, ruleCode: "invalid_value", error: "column_count",
  })));
  expect(rows[4]).toMatchObject({ fields: { CODE: "44054006" } });
});

test.each([
  '"private,unclosed',
  'private"broken',
  "x".repeat(270000),
  ",".repeat(300),
].map((value, index) => [index, value] as const))("fatal CSV case %i returns only safe metadata", async (_, value) => {
  await writeFile(join(dir, "conditions.csv"), headers["conditions.csv"] + "\n" + value);
  await expect(collect()).rejects.toMatchObject({
    code: "invalid_csv", message: "conditions.csv: invalid_csv",
  });
});

test("streams bounded batches before a late parse error and supports early cancellation", async () => {
  await writeFile(join(dir, "conditions.csv"),
    headers["conditions.csv"] + "\n" + (condition + "\n").repeat(20000) + '"unclosed');
  const reader = readCsvBatches(dir, 3);
  await reader.next();
  const batch = await reader.next();
  expect(batch.value.records.map((row: { rowNumber: number }) => row.rowNumber)).toEqual([2, 3, 4]);
  await reader.return(undefined);
  await expect(collect()).rejects.toMatchObject({ code: "invalid_csv" });
});

test("pausing consumption leaves the rest of a large file unread", async () => {
  const path = join(dir, "conditions.csv");
  const contents = headers["conditions.csv"] + "\n" + (condition + "\n").repeat(100000);
  await writeFile(path, contents);
  const streams = jest.spyOn(fs, "createReadStream");
  const reader = readCsvBatches(dir, 2);
  try {
    await reader.next();
    await reader.next();
    const index = streams.mock.calls.findIndex(([name]) => name === path);
    const input: fs.ReadStream = streams.mock.results[index].value;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(input.bytesRead).toBeGreaterThan(0);
    expect(input.bytesRead).toBeLessThan(contents.length);
  } finally {
    await reader.return(undefined);
    streams.mockRestore();
  }
});

test.each([0, -1, 1.5, Infinity])("rejects invalid batch size %s", async size => {
  await expect(collect(size)).rejects.toThrow("Invalid batch size");
});
