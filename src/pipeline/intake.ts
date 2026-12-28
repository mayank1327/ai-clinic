import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "csv-parse";

const headers = {
  "patients.csv": [
    "Id", "BIRTHDATE", "DEATHDATE", "SSN", "DRIVERS", "PASSPORT", "PREFIX", "FIRST",
    "LAST", "SUFFIX", "MAIDEN", "MARITAL", "RACE", "ETHNICITY", "GENDER", "BIRTHPLACE",
    "ADDRESS", "CITY", "STATE", "COUNTY", "ZIP", "LAT", "LON", "HEALTHCARE_EXPENSES",
    "HEALTHCARE_COVERAGE",
  ],
  "conditions.csv": ["START", "STOP", "PATIENT", "ENCOUNTER", "CODE", "DESCRIPTION"],
  "medications.csv": [
    "START", "STOP", "PATIENT", "PAYER", "ENCOUNTER", "CODE", "DESCRIPTION",
    "BASE_COST", "PAYER_COVERAGE", "DISPENSES", "TOTALCOST", "REASONCODE", "REASONDESCRIPTION",
  ],
  "observations.csv": ["DATE", "PATIENT", "ENCOUNTER", "CODE", "DESCRIPTION", "VALUE", "UNITS", "TYPE"],
};

export type SourceFile = keyof typeof headers;

export type CsvRecord =
  | { rowNumber: number; fields: Record<string, string> }
  | { rowNumber: number; ruleCode: "invalid_value"; error: "column_count" };

export type CsvBatch = {
  sourceFile: SourceFile;
  records: CsvRecord[];
  warning?: "header_only";
};

export class IntakeError extends Error {
  constructor(readonly sourceFile: SourceFile, readonly code:
    "unreadable_file" | "missing_header" | "duplicate_header" | "unexpected_header" |
    "empty_patients" | "invalid_csv") {
    super(`${sourceFile}: ${code}`);
  }
}

function checkHeader(file: SourceFile, names: string[]) {
  const unique = new Set(names);
  if (unique.size !== names.length) throw new IntakeError(file, "duplicate_header");
  if (headers[file].some(name => !unique.has(name))) throw new IntakeError(file, "missing_header");
  if (names.length !== headers[file].length) throw new IntakeError(file, "unexpected_header");
}

async function* readFileRecords(directory: string, file: SourceFile): AsyncGenerator<CsvRecord> {
  const path = join(directory, file);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new IntakeError(file, "unreadable_file");

  const input = createReadStream(path);
  const parser = parse({
    bom: true,
    relax_column_count: true,
    max_record_size: 256 * 1024,
    // Empty fields do not count towards csv-parse's record size limit.
    cast(value, context) {
      if (context.index >= 256) throw new IntakeError(file, "invalid_csv");
      return value;
    },
  });
  input.on("error", () => parser.destroy(new IntakeError(file, "unreadable_file")));
  input.pipe(parser);

  let names: string[] | undefined;
  let rowNumber = 0;
  try {
    for await (const values of parser) {
      rowNumber++;
      if (!names) {
        checkHeader(file, values);
        names = values;
        continue;
      }
      if (values.length !== names.length) {
        yield { rowNumber, ruleCode: "invalid_value", error: "column_count" };
        continue;
      }
      const fields: Record<string, string> = {};
      for (let i = 0; i < names.length; i++) fields[names[i]] = values[i];
      yield { rowNumber, fields };
    }
    if (!names) throw new IntakeError(file, "missing_header");
    if (rowNumber === 1 && file === "patients.csv") throw new IntakeError(file, "empty_patients");
  } catch (error) {
    if (error instanceof IntakeError) throw error;
    throw new IntakeError(file, "invalid_csv");
  } finally {
    input.destroy();
    parser.destroy();
  }
}

export async function* readCsvFiles(directory: string, batchSize = 500) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError("Invalid batch size");
  const files = [];
  try {
    // Prime each stream once so no records leave intake until every header passes.
    for (const sourceFile of Object.keys(headers) as SourceFile[]) {
      const reader = readFileRecords(directory, sourceFile);
      const first = await reader.next();
      files.push({ sourceFile, reader, first });
    }

    for (const { sourceFile, reader, first } of files) {
      yield { sourceFile, batches: batchesForFile(sourceFile, reader, first, batchSize) };
    }
  } finally {
    for (const { reader } of files) await reader.return(undefined);
  }
}

async function* batchesForFile(
  sourceFile: SourceFile, reader: AsyncGenerator<CsvRecord>, first: IteratorResult<CsvRecord>, batchSize: number,
): AsyncGenerator<CsvBatch> {
  if (first.done) {
    yield { sourceFile, records: [], warning: "header_only" };
    return;
  }
  let records: CsvRecord[] = [];
  let current: IteratorResult<CsvRecord> = first;
  while (!current.done) {
    records.push(current.value);
    if (records.length === batchSize) {
      yield { sourceFile, records };
      records = [];
    }
    current = await reader.next();
  }
  if (records.length) yield { sourceFile, records };
}

export async function* readCsvBatches(directory: string, batchSize = 500): AsyncGenerator<CsvBatch> {
  for await (const file of readCsvFiles(directory, batchSize)) yield* file.batches;
}
