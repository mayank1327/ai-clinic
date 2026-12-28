# AI Clinic

Local setup requires Node.js 24 and Docker Compose. From the project root, run the
first command only on a fresh checkout. Keep the generated password local.
The default port is 55432. See `.env.example` for settings.

```sh
(umask 077; set -C; printf 'POSTGRES_PASSWORD=%s\nPSEUDONYM_KEY=%s\nRESEARCH_PASSWORD=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env)
npm ci
docker compose up -d --wait
npm run typecheck
npm run migrate
npm test
```

Compose initializes `clinic` and `clinic_test` on the first start of its volume.
Changing the password in the file alone will not change an existing database.
Jest uses `clinic_test`. Both migration and test commands compile TypeScript first.
Use `docker compose stop` to stop PostgreSQL without removing local data.

## Research database access

For existing checkouts, add a separate random `RESEARCH_PASSWORD` to the
ignored `.env` before migration. Generate it once with `openssl rand -hex 32`.
Migration 007 creates the local `clinic_research` login once per PostgreSQL
cluster. Development and test databases share the login. Keep the password
stable. Editing the file alone does not rotate an existing role's password.

Use `createResearchPool()` and `withResearchDataset` for internal reads.
Only the research views expose clinical fields to this login. Each operation
checks availability and reads one snapshot in a read-only repeatable-read
transaction. Connection acquisition is limited to 5 seconds, each statement
to 15 seconds and idle transactions to 30 seconds. No active run or a failed
database operation produces `dataset_unavailable`. The login can read protected
row-level fields needed for counts, so keep its credentials server-side.

## Run the import

After setup, extract the supplied ZIP locally. Point the command at the folder
that directly contains `patients.csv`, `conditions.csv`, `medications.csv` and
`observations.csv`. Run from the project root with the database running.

```sh
npm run pipeline -- --data-dir ./clinical-data
```

Replace `./clinical-data` with any matching folder, quoting paths with spaces.
Keep sensitive information out of folder names. npm normally echoes its
arguments. Use `npm --silent run pipeline -- --data-dir ./clinical-data` to
suppress npm's command banner while keeping the import report.

The command compiles TypeScript, checks all headers and processes one file
per transaction. Only after verification does it switch the active run in
a short transaction. A failed reimport leaves the last successful run active.
Older runs and completed files from failed attempts occupy database space.
Only one import can run at a time. Ctrl+C requests cancellation at the next
checkpoint, which can take time during a database operation. An abandoned
run is marked interrupted on the next import.

The report lists counts per file. Input equals accepted without warnings
plus rows accepted with warnings, rejected rows and duplicates. Stored equals
the two accepted counts combined. Rule counts are distinct affected records
and can overlap. Issues include corrections. Use the run number and filename
to trace record numbers internally in `data_quality_issues`. The CLI prints
only safe metadata and aggregates. Duration excludes the build. Peak RSS
measures the Node import process, excluding PostgreSQL and Docker.

| Exit | Meaning |
|---|---|
| 0 | Success or help |
| 1 | Configuration, build or unexpected failure |
| 2 | Usage, input or parsing failure |
| 3 | Verification failed |
| 4 | Database failure |
| 5 | Another import is running |
| 130 | Import interrupted at a checkpoint |

## Import runs

Each row in `pipeline_runs` describes one import. No source identifiers, filenames
from user input, paths, patient values or exception messages belong here.

| Field | Purpose and constraints |
|---|---|
| `run_id` | Generated bigint primary key for linking records to one import. |
| `status` | Required text. Starts as `running`, ends as `succeeded` or `failed`. |
| `started_at`, `completed_at` | Finite timestamps with time zone. Start defaults to the current time. Completion is required only for terminal states and cannot precede start. |
| `active` | Required boolean, initially false. A partial unique index allows at most one active row. Only a successful run can be active. |
| `failure_code` | Nullable text. Required only on failure and limited to predefined codes, never raw errors. |
| `summary` | Required JSONB, initially an empty object. Stores aggregate counts per file. Successful runs require patients, conditions, medications and observations. Other states can report a subset. |

Each file has a nonnegative integer `input` equal to the sum of `accepted`,
`accepted_with_warnings`, `rejected` and `duplicate_removed`. Sum across files
for run totals. The `rules` object maps internal lowercase rule codes to affected
row counts. Each count is bounded by that file's input. Counts may overlap.
Only use application-defined codes. The database checks their format, not their meaning.

These constraints check the stored state. Comparing counts to source records,
enforcing lifecycle transitions and switching datasets atomically belong to the
publishing step.

## Patients

A patient belongs to one import through the required `run_id bigint` foreign key
to `pipeline_runs`. The primary key on `(run_id, patient_id)` supports lookups
by run or by run and patient. It allows the same protected identity in later
imports. No additional index is needed for these lookups.

| patients.csv columns | Decision | Research use or reason for omission |
|---|---|---|
| Id | Replace with required `patient_id bytea` | A stable 32-byte token links clinical events without retaining the source ID. |
| BIRTHDATE | Keep as nullable `birth_date date` | Exact age on any event date requires the birthday. |
| DEATHDATE | Keep as nullable `death_date date` | Supports time to recorded death after an event. Missing does not mean alive. |
| GENDER | Keep as nullable `gender text` | Compare treatment or testing rates by recorded gender. Do not infer sex or restrict categories to this sample. |
| SSN, DRIVERS, PASSPORT | Omit | Direct identifiers are unnecessary for linking records. |
| PREFIX, FIRST, LAST, SUFFIX, MAIDEN | Omit | Names and titles add identification risk without a clinical purpose. |
| BIRTHPLACE, ADDRESS, CITY, COUNTY, ZIP, LAT, LON | Omit | Location details can identify people. No geographic analysis is required. |
| STATE | Omit | No regional comparison is defined. This sample contains one state. |
| MARITAL | Omit | A personal attribute with no defined use or effective date. |
| RACE, ETHNICITY | Omit | A disparities study could justify these sensitive fields. No such analysis is currently defined, and combinations can reveal small groups. |
| HEALTHCARE_EXPENSES, HEALTHCARE_COVERAGE | Omit | No cost study is defined. The amounts are highly distinctive and lack event timing. |

In this copy, 2,000 of 3,539 patients lack a death date. Every expense total is
unique. These are observations about the input, not constraints on future files.

Dates must be finite and death cannot precede birth when both are known.
Gender must contain a non-whitespace character when present. The database
checks token length only. The patient processor generates a secret-backed token independent of the run,
normalizes missing values and flags unreliable dates and unrecognized gender labels. Exact dates and stable tokens still pose
linkage risk. Keep them internal and return aggregate results only.

## Conditions

Each diagnosis event gets a generated `event_id bigint` primary key. Its required
`run_id bigint` and protected patient reference must match one row in `patients`
through a composite foreign key.

| conditions.csv column | Stored field | Reason |
|---|---|---|
| PATIENT | Required `patient_id bytea` | Use the same protected identity as the parent patient within this run. |
| ENCOUNTER | Nullable `encounter_id bytea` | Link related events using a 32-byte token in a separate encounter namespace. A missing visit does not invalidate a diagnosis. |
| CODE | Nullable `code text` | Preserve the clinical code exactly for diagnosis queries. |
| DESCRIPTION | Nullable `description text` | Keep a safe clinical label for interpretation. A label alone cannot establish a specific SNOMED code. |
| START | Nullable `start_date date` | Preserve known onset dates. An undated diagnosis can still support an any-date query. |
| STOP | Nullable `stop_date date` | Preserve known end dates. Missing does not establish ongoing disease. |

At least one of code and description is required. Store absent fields as null,
never whitespace. Dates must be finite and stop cannot precede start. In the
supplied 35,874 rows, 22,007 lack STOP and nine events start and stop on the
same day. There are 2,401 repeated patient/code pairs and no exact row repeats.

The nonunique index on `(run_id, code, patient_id)` supports diagnosis counts.
The index on `(run_id, patient_id)` supports patient history and foreign key
checks without requiring a code. Neither collapses events. Source duplicate
detection, token generation, safe label handling and invalid-date decisions
belong to processing.

## Medications

Each prescription has a generated `event_id bigint` primary key and a required
`run_id bigint`. A composite foreign key links the run and patient to one
patient record. Repeated prescriptions, including same-day events, remain
distinct. All fields below except the patient link are nullable.

| medications.csv column | Decision and purpose |
|---|---|
| PATIENT | Replace with protected `patient_id bytea` for same-run linkage. |
| ENCOUNTER | Replace with a 32-byte `encounter_id bytea` token for visit-level linkage. |
| PAYER | Omit. No insurer comparison requires this additional linkage. |
| CODE | Keep RxNorm `code text` to distinguish products. |
| DESCRIPTION | Keep the original safe `description text` for dose and formulation. At least one of code or description must be present. |
| START | Keep finite `start_date date` for earliest exposure. Missing starts leave timing uncertain. |
| STOP | Keep finite `stop_date date` for duration. It cannot precede a known start. |
| BASE_COST | Omit. Product price is unnecessary for exposure research. |
| PAYER_COVERAGE | Omit. Reimbursement adds sensitive insurance information. |
| DISPENSES | Keep nonnegative `dispenses integer` for dispensing frequency. It does not establish consumption. |
| TOTALCOST | Omit. No spending analysis is defined and precise totals can help identify records. |
| REASONCODE | Keep `reason_code text` for indication studies. It does not establish a diagnosis in conditions. |
| REASONDESCRIPTION | Omit. In this file each reason code has one label. Avoid retaining extra text. A future label-only reason cannot be queried with this schema. |

The nullable `generic_names text[]` holds verified ingredients together on one
prescription. Null means unresolved. A populated array must be one-dimensional
and contain no null or empty elements. D10 handles normalization, missing
values, conflicting dates and duplicate decisions.

The B-tree on `(run_id, patient_id, start_date)` supports patient history and
earliest known starts. The GIN index on `generic_names` supports containment
queries for an ingredient in both single and combination products. A minimum
alone ignores missing dates and cannot establish eligibility in that case.

Across 371,210 rows, 9,428 patient/code pairs repeat, 11,819 stops are blank,
70 stops precede their start day and 83,270 rows lack both reason fields.
Three medication codes have more than one description.

## Observations

Each result has a generated `event_id bigint` primary key. The required
`run_id bigint` and patient token reference the same row in `patients`.
Repeated readings can share a patient, test, date and value.

| observations.csv column | Stored field and reason |
|---|---|
| PATIENT | Required protected `patient_id bytea` for same-run linkage. |
| ENCOUNTER | Optional 32-byte `encounter_id bytea` token for visit linkage. |
| DATE | Optional finite `observation_date date`. Undated results cannot establish timing. |
| CODE | `code text` preserves punctuation and supports exact test filters. |
| DESCRIPTION | Safe `description text` preserves test context. Require a nonblank code or description. |
| TYPE | Required `value_type text` distinguishes numeric and text results. |
| VALUE | Keep a finite `source_value numeric` for numeric results so conversions can be checked. For text keep only a controlled `qualitative_code text`, never the raw narrative. |
| UNITS | Optional `source_unit text` preserves safe original measurement units or qualitative markers. |

Numeric results may have a finite `normalized_value numeric` with a
`normalized_unit text`. Both must be present together and require a source
unit. Leave both null for unresolved measurements. Comparisons use only the
normalized pair for the requested test. Text results cannot have numeric fields
or normalized units. The database checks category syntax only. D11 must allow
only reviewed categories per test, validate labels and units, convert compatible
measurements and record exclusions. No raw text fallback is available.

**Source review.** Of 1,480,409 rows, 1,372,101 were numeric and 108,308 text.
There were 155 test codes, 69,531 missing encounters and 51,831 blank units,
all on text rows. Another 1,539 text rows used the literal unit `null`.
All 482 negative readings were bone-density T-scores. The 2,144 ECG results
were distinct long strings. Exclude unreviewed payloads from storage.
Full-row comparison found 1,249 extra copies. D11 handles repeats before
normalization, without a uniqueness constraint on clinical fields.

| Numeric test codes with multiple units | Observed units |
|---|---|
| 10834-0 | g/L and g/dL |
| 6768-6, 1742-6, 1920-8 | U/L and [iU]/L |
| 33914-3 | mL/min/{1.73_m2} and mL/min |

Sharing a code does not prove unit equivalence. In particular, the last pair
differs in whether a body surface area is specified.

Two nonunique B-trees cover the main access paths. `(run_id, patient_id,
observation_date)` supports patient histories, date ranges and foreign key
checks. `(run_id, code, normalized_value)` supports test lookup and numeric
ranges. Keeping these separate avoids an extra wide index on every result.
Recheck query plans after the full import.

## Data quality issues

One `data_quality_issues` row records one issue. Only `field` is nullable.

| Fields | Purpose |
|---|---|
| `issue_id bigint`, `run_id bigint` | Generated identity primary key and required reference to the import run. No patient link is required, even for an unknown patient rejection. |
| `source_file text`, `row_number bigint` | One of the four CSV basenames and the original logical CSV record number. The header is 1, data starts at 2 and embedded quoted newlines do not increment the record number. Assign before filtering. |
| `field text` | Exact header name from that file, or null for a whole-record issue. Never store the field value. |
| `rule_code text`, `reason text` | Fixed rule code and database-generated explanation. Unknown codes and caller-supplied explanations are rejected. Extend the mapping by migration before introducing a new code. |
| `action text` | One of rejected, duplicate_removed, warning or corrected. The processing layer selects the action. |
| `created_at timestamptz` | Finite issue creation time, defaulting to the database clock. |

The nonunique indexes on `(run_id, source_file, row_number)` and
`(run_id, rule_code)` support record tracing and per-rule lookups. Both support
filtering by run. Multiple issues may share a record and rule. Within a run,
count issues by issue ID and affected records by distinct (source_file,
row_number) pairs, including when grouping by rule. Do not sum issue counts
to derive terminal row outcomes. Keep this trace internal because record
numbers can link back to source files.

## CSV intake

Consume `readCsvBatches(directory, batchSize)` from `src/pipeline/intake.ts`
with `for await`. Await handling of each batch before requesting the next.
The default is 500 records. The reader opens the four required files and checks
their headers before delivering any rows. It yields patients, conditions,
medications and observations in that order. A batch never spans files.

Use UTF-8 comma-separated files with the exact supplied column names in any
order. A BOM is allowed. Missing, extra or duplicate headers fail preflight.
CSV quoting is decoded. Spaces, empty strings, timestamps and repeated values
are preserved. Never log the resulting fields.

- Each batch identifies its source file. Records start at 2 and count logical
  records, including malformed widths and blank lines. A quoted newline is
  part of its field.
- Wrong-width records carry only their number, `column_count` and the D6 rule
  `invalid_value`. Reading continues. Header-only child files yield an empty
  batch with a `header_only` warning. A header-only patient file is fatal.
- Unreadable files, broken quoting and parser limits are fatal. The parser
  uses a 262,144 record-size setting and a 256-field ceiling to bound malformed
  input. Errors contain only fixed filenames and codes. Preflight cannot
  detect all later failures. Downstream code must discard incomplete runs.
- Intake performs no clinical validation, deduplication, conversion or database
  writes. Consumers control memory use by choosing a reasonable batch size
  and releasing processed batches.

Local verification used a temporary extraction of the supplied ZIP. Parsing,
mapping and checking record numbers took 10.26 seconds, excluding extraction
and persistence, with a 128 MiB JavaScript old-space limit. All 3,784 batches
were at most 500 records. Patients 3,539, conditions 35,874, medications
371,210 and observations 1,480,409 totaled 1,891,032 records with no width
or numbering errors. These counts describe this copy only.

## Patient processing

Use a dedicated random 32-byte `PSEUDONYM_KEY` encoded as 64 hex characters.
For an existing setup missing this setting, generate it once with
`openssl rand -hex 32` and store it only in the ignored local environment.
Changing it changes all links. Never reuse the database password as this key.
Child processors should call `createProtector().reference("patient", rawId)`.
HMAC-SHA-256 uses distinct namespaces for identities and row fingerprints.

Call `startPatients` with a connected client inside a transaction and a fresh
running import. Await `write` for each patient batch, then `finish` before
processing children. The caller owns commit and rollback. Each batch writes
only protected tokens, keyed fingerprints, retained attributes and safe issue
metadata to a temporary table. Set-based SQL resolves the whole file before
inserting patients, recording issues and updating the patients summary.

- Trim surrounding ID spaces and preserve case. Reject missing IDs, the
  placeholder null, control characters and damaged text. Do not require UUIDs.
  Rows with broken widths are rejected without inspecting identity.
- Compare all original decoded fields by name before any conversions affect
  comparison. For identical copies keep the lowest record number. If any
  version differs, reject all rows for that ID, including repeated copies.
  Even a difference in an omitted field can indicate a conflicting identity.
  Identical copies cannot be distinguished from intentional repetitions.
- Accept ISO dates and timestamps, keeping the written day without offset
  shifts. A missing birth date gets a warning. A blank death date is unknown
  and expected. Clear only an invalid date, retaining a valid counterpart.
  If death precedes birth, clear both and warn. Unknown birth dates cannot
  establish age eligibility.
- Trim and uppercase recorded gender codes F, M and X. Leave missing or
  unrecognized labels null with a warning. Never infer gender from names.
- A correction alone counts as accepted. A retained row with any warnings
  counts once as accepted with warnings. Rejections and duplicate removals
  take precedence. Issue totals count occurrences, rule totals count distinct
  affected records. Never log incoming batches, keys or database parameters.

## Research count contract

`POST /api/v1/research/count` accepts JSON. This section defines the contract
only. The endpoint is not implemented yet.

Supply at least one clinical filter. Each filter can appear once. All filters
must match the same patient in the same active successful run (AND). Count
each patient once, regardless of how many events match.

| Filter | Permitted fields and meaning |
|---|---|
| `diagnosis` | `code` is a nonempty clinical code string. Any diagnosis date qualifies, including dates after treatment. |
| `medication` | `genericName` is one normalized ingredient, including in combination products. Omit `event` for any exposure. Set it to `first_start` to require a reliable earliest start across matching prescriptions. |
| `observation` | Require a test `code`, `operator`, finite numeric `value` and compatible canonical `unit`. Use `lt`, `lte`, `eq`, `gte` or `gt`. All comparisons, including optional timing, apply to one normalized result. Negative thresholds are allowed. |
| `age` | Require `min` in whole nonnegative years and `at` equal to `first_medication_start`. Compare completed years on the first start date. |

Both `age` and the optional observation timing `after_first_medication_start`
require `medication.event` set to `first_start`. A timed result must be on a
strictly later calendar day. Unknown first starts cannot qualify. Missing
birth dates exclude patients from age-based counts only.

Independent request bodies, one per request

```json
{"diagnosis":{"code":"44054006"}}
```
```json
{"medication":{"genericName":"lisinopril"}}
```
```json
{"observation":{"code":"8480-6","operator":"gte","value":120,"unit":"mm[Hg]"}}
```

Mandatory research request

```json
{
  "diagnosis": { "code": "44054006" },
  "medication": { "genericName": "metformin", "event": "first_start" },
  "age": { "min": 18, "at": "first_medication_start" },
  "observation": {
    "code": "4548-4", "operator": "gt", "value": 5.7, "unit": "%",
    "timing": "after_first_medication_start"
  }
}
```

Only the listed fields are permitted. No identifiers, patient exclusions,
arbitrary fields, SQL, individual records or breakdowns. Responses never
echo input, underlying errors or query details. The success count below is
illustrative. Failed queries never return a count.

| HTTP | Meaning | JSON body |
|---|---|---|
| 200 | At least 10 patients | `{"status":"success","count":12}` |
| 200 | Any count from 0 to 9 | `{"status":"suppressed"}` |
| 400 | Malformed request | `{"status":"error","code":"invalid_request"}` |
| 403 | Prohibited filter | `{"status":"error","code":"prohibited_filter"}` |
| 422 | Unsupported combination or unit | `{"status":"error","code":"unsupported_query"}` |
| 503 | No active dataset or database unavailable | `{"status":"error","code":"dataset_unavailable"}` |
| 500 | Unexpected failure | `{"status":"error","code":"internal_error"}` |

Run `npm run typecheck` to check the contract examples. TypeScript checks
request shapes during development. Runtime input validation and disclosure
controls remain separate steps.
