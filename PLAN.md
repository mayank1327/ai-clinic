# Dumroo Mini Clinical Data Platform

**Status — Q2 verified.** Manual review and commit pending. Q3 has not started.

The operator imports four CSVs into one PostgreSQL database. Researchers query the latest verified dataset through a count-only API. The required diabetes question is the end-to-end test.

## How we will work

1. Mayank manually reviews, stages and commits all changes. Codex must never run `git add`, `git commit` or `git push`. All commit messages below are suggestions only. Never submit automatically.
2. Implement one agreed module at a time in checklist order. Stay within its scope. Write simple, readable TypeScript with clear responsibilities and meaningful names. Avoid unnecessary abstractions, dependencies, boilerplate and excessive comments.
3. Write and run relevant automated tests alongside each module. Cover important business rules, edge cases and failures. Use small representative fixtures derived from the supplied synthetic data during development. Run the full dataset at integration milestones.
4. Review the changes for correctness and privacy, fix issues and rerun affected checks before reporting completion. Report unresolved failures as pending and leave the module unchecked.
5. Update this checklist and the AI usage log with actual results, assistance, mistakes and decisions only. Mark the module complete after successful verification and self-review. Leave its commit reference pending until Mayank commits, then record the verified reference at the next update.
6. Report briefly using **Implemented**, **Tests and actual results**, **Important decisions** (if relevant), **Pending issues** (if any) and **Suggested commit message**. Avoid repetition, long explanations, full file listings and dependency descriptions unless requested.
7. Stop after each module and wait for Mayank's explicit instruction before continuing.

Keep source data, derived records, secrets and private reports outside Git. Prioritize the required flows. Defer bonuses, a frontend, uploads and deployment.

## Proposed layout

```text
PLAN.md                     Checklist and working AI log
README.md                   Setup, commands, rules and API examples
package.json, package-lock.json, tsconfig.json, jest.config.cjs
compose.yaml, .env.example, .gitignore
migrations/                 Numbered SQL files, one per table
src/
  db.ts, migrate.ts         Connection pool and migration runner
  cli.ts, server.ts         CLI and HTTP entry points
  pipeline/                 Intake, shared rules, four file handlers, reporting and publishing
  research/                 Contracts, filters, count query and Express app
tests/                      Derived fixtures, database, CLI and API checks
docs/                       Demo notes, Postman collection and one-page submission
```

Paths below are relative to the repository. Add matching tests under `tests/` with each module. Use plain TypeScript functions and parameterized SQL. Keep one application and one database.

## Step 0 — Basic project setup

- [x] **S0 — Establish a reproducible local environment** · root configuration, `src/db.ts`, `src/migrate.ts`
  - Set Git exclusions before staging. Initialize Git, strict TypeScript, Node scripts, PostgreSQL via Docker Compose, validated environment settings and a small transactional migration runner. Use pg, csv-parse, Commander, Zod, Pino, Express, Jest and Supertest.
  - Separate test and development databases. Keep secrets out of defaults, errors and logs. Refuse destructive test setup against the development database.
  - **Verify** a clean install, type check, database connection, repeated migration command and smoke test. Check ignored data and secret paths with Git.
  - **Commit** `chore: set up TypeScript, PostgreSQL and integration tests`

## Part 1 — Dataset processing

### Data

Review each table separately before writing its migration. Record each source field's purpose, privacy risk and keep, transform or omit decision in `README.md`. Decide types, nullability and constraints there. The fields below are proposals. Omit unnecessary demographics, financial details and free text unless their research value justifies retention.

For each schema check, migrate a fresh test database and exercise valid and invalid inserts. Use text for clinical codes, calendar dates for clinical dates and generated internal keys for events. Each child references the same run's patient through `(run_id, patient_id)`. Index child lookups by run and patient. Avoid redundant indexes.

- [x] **D1 — Track imports** · `migrations/001_pipeline_runs.sql`
  - Store run ID, status, timestamps, active flag, summary and safe failure code. Allow only successful runs to be active. A partial unique index permits at most one active run.
  - **Verify** two inactive runs coexist. A second active run and an active failed run both fail.
  - **Commit** `feat: track import runs and enforce a single active dataset`

- [x] **D2 — Define protected patients** · `migrations/002_patients.sql`
  - Use a composite primary key on run and protected patient ID, with a run foreign key. Allow missing birth and death dates. Reject stored dates in impossible order. Exclude direct identifiers.
  - **Verify** the same reference works across runs and fails twice within one run. Check nullable dates and inspect columns for identifying fields.
  - **Commit** `feat: define protected patients per import run`

- [x] **D3 — Preserve diagnosis history** · `migrations/003_conditions.sql`
  - Store event key, patient link, code, safe description and optional start and stop. Require a usable code or description. Index run, code and patient. Allow repeated diagnoses.
  - **Verify** repeated events survive, blank identities fail and a cross-run patient link fails.
  - **Commit** `feat: store diagnosis events with patient integrity checks`

- [x] **D4 — Preserve prescription history** · `migrations/004_medications.sql`
  - Store event key, patient link, RxNorm code, safe formulation, generic ingredients and nullable start and stop. Require medicine identity. Support multiple ingredients without multiplying prescription rows. Index run, patient and start for earliest-use queries.
  - **Verify** repeated prescriptions, combination products and missing dates are representable. Reject an unknown patient.
  - **Commit** `feat: model prescriptions and generic ingredients`

- [x] **D5 — Separate numeric and qualitative results** · `migrations/005_observations.sql`
  - Store event key, patient link, date, test identity, result type and either a normalized decimal with canonical unit or a controlled qualitative result. Keep unresolved measurements out of comparable numeric fields. Index run, test, patient and date.
  - **Verify** a valid percentage and a unitless qualitative result pass. Mixed result types and comparable values without units fail.
  - **Commit** `feat: model typed observations and normalized measurements`

- [x] **D6 — Make row decisions auditable** · `migrations/006_data_quality_issues.sql`
  - Store issue key, run foreign key, file, record number, field, rule, safe reason and action. Index run, file and record number. Allow multiple issues per row without requiring a patient link.
  - **Verify** an orphan rejection and two warnings for one row are traceable without storing raw values.
  - **Commit** `feat: record safe row-level data quality issues`

### Logic

- [x] **D7 — Read and validate the folder** · `src/pipeline/intake.ts`, `tests/intake.test.ts`
  - Preflight the four files and headers before yielding batches. Preserve decoded fields, logical record numbers and repeats. Emit safe width errors and warnings for header-only child files. Stop on unreadable input, invalid headers, header-only patients or broken CSV structure.
  - **Verify** reordered headers, quoting, blanks, malformed records, numbering, backpressure, cancellation and full-folder counts.
  - **Commit** `feat: stream and validate clinical CSV inputs`

- [x] **D8 — Establish trusted patient links** · `src/pipeline/patients.ts`, `privacy.ts`
  - Shared processing rules for D8–D11, deferred from structural intake by request. Validate calendar dates before removing time without timezone conversion. Check protected full-row fingerprints across batches before normalization, including timestamps. Keep memory bounded and test impossible dates, repeats and distinct same-day events.
  - Generate stable secret-backed references with separate namespaces for patients and any retained encounter or payer links. Reject blank IDs, remove exact repeats and quarantine all conflicting versions of an ID before processing children. Never match by name.
  - Keep patients without events. Flag unusable dates, preserve reliable fields and exclude uncertain ages from age filters. A blank death date proves nothing about survival.
  - **Verify** stable reruns, namespace separation, conflicting IDs across batches, missing birth dates and absence of source identifiers in stored results and logs.
  - **Commit** `feat: validate patients and protect source identifiers`

- [x] **D9 — Load diagnoses** · `src/pipeline/conditions.ts`
  - Apply the known-patient check to every child file. Reject unknown or quarantined links. Preserve separate episodes, flag incomplete date pairs and retain usable diagnoses with missing dates. A blank stop does not establish active disease.
  - **Verify** orphan handling, repeated codes, conflicting dates and description-only diagnoses. Only the specified code qualifies for the mandatory diagnosis.
  - **Commit** `feat: ingest diagnoses and preserve distinct clinical events`

- [x] **D10 — Normalize medications** · `src/pipeline/medications.ts`, `drugs.ts`
  - Review distinct supplied codes and descriptions. Map verified variants and combination products to generic ingredients. Preserve safe formulation evidence. Flag ambiguous mappings and report coverage. Never infer a drug from an unverified substring or depend on one Metformin code.
  - Missing stop, cost or reason does not invalidate a prescription. Preserve evidence of missing or invalid starts so a later prescription cannot silently become the first.
  - **Verify** formulation variants, combinations, unresolved names, repeats, missing starts and orphan links.
  - **Commit** `feat: normalize drug ingredients and flag uncertain starts`

- [x] **D11 — Normalize observations** · `src/pipeline/observations.ts`, `units.ts`
  - Inventory test and unit pairs, including the five multi-unit codes observed in this copy. Define one canonical unit per numeric test and convert only verified equivalents. Reject incompatible units and invalid numeric values. Flag unresolved units and exclude them from comparisons. Document coverage.
  - Allow safe qualitative results without units and valid observations without encounters. Require a known patient, identifiable test and usable result. Remove exact repeats before conversion.
  - **Verify** equivalent units, wrong units, missing encounters, text results, invalid values and distinct same-day tests.
  - **Commit** `feat: validate observations and normalize lab units by test`

- [x] **D12 — Reconcile and publish a complete run** · `src/pipeline/report.ts`, `publish.ts`
  - Count each input once as accepted, accepted with warnings, rejected or duplicate removed. Report distinct affected rows per rule separately. Record every rejection and removal by file, record number and safe reason.
  - Verify totals and relationships before switching the active run in one transaction. Serialize publication. Failed or interrupted imports remain invisible and the previous successful run stays available.
  - **Verify** a row with two warnings counts once, all file totals balance, a failed switch rolls back and reruns never combine datasets.
  - **Commit** `feat: reconcile import outcomes and publish verified datasets atomically`

### Interface

- [x] **D13 — Run the complete pipeline from one command** · `src/cli.ts`, `package.json`, `README.md`
  - Expose `npm run pipeline -- --data-dir <folder>`. Show safe totals and issue references. Return a nonzero exit code on run failure. Keep paths, IDs and expected counts out of runtime logic.
  - **Verify** a derived fixture, a different folder path, the full supplied dataset, a rerun and an interrupted import. Compare database totals with the CLI and independent source checks. For this copy only, reconcile 1,891,032 input records and investigate any difference from 1,249 exact observation repeats. Record runtime and memory use.
  - **Commit** `feat: expose and verify the one-command dataset import`

## Part 2 — Research queries

### Data

- [x] **Q1 — Define the supported research contract** · `src/research/contracts.ts`, `README.md`
  - Define diagnosis code, generic ingredient, numeric test, operator, value and unit filters. Combine filters with AND. Define age and timing relative to first medication start. Specify count, suppression and safe error responses.
  - **Verify** examples cover each independent filter and the complete mandatory question without requiring arbitrary SQL or individual lookups.
  - **Commit** `docs: define the supported research count contract`

- [x] **Q2 — Restrict database access** · `src/research/store.ts`, database role setup
  - Use a read-only research connection with access limited to required fields. Resolve one active successful run within each count statement. Keep all joins within that run. Bound query execution time.
  - **Verify** writes and issue-log access fail. Missing datasets and database failures report unavailable. A publication during a request cannot mix runs.
  - **Commit** `feat: restrict research reads to a consistent published dataset`

### Logic

- [ ] **Q3 — Validate requests and build reusable filters** · `src/research/filters.ts`
  - Use strict Zod validation, allowlisted operators and bound SQL values. Reject empty filters, identifiers, unsupported fields, nonfinite numbers, incompatible units and timing without an anchor. Bind all lab conditions to the same observation.
  - **Verify** single and combined filters, invalid operators, mismatched lab events, prohibited lookups and SQL-like input.
  - **Commit** `feat: validate research filters and bind query parameters`

- [ ] **Q4 — Count eligible patients correctly** · `src/research/count.ts`
  - Count each patient once. Require SNOMED 44054006 at any date. Find the earliest Metformin start across all matching prescriptions before applying age or lab filters. Exclude patients whose first start or age cannot be established. Require 18 completed years on that day and LOINC 4548-4 strictly above 5.7% on a later calendar day.
  - **Verify** age 17 versus 18, leap-day birthdays with a documented rule, missing starts, later prescriptions, later diagnoses, same-day versus next-day tests, exactly 5.7, repeated events and different patients satisfying separate filters. Compare the full result with an independent calculation from the source files.
  - **Commit** `feat: count distinct patients using first-prescription eligibility`

- [ ] **Q5 — Enforce disclosure controls** · `src/research/privacy.ts`, `README.md`
  - Apply one response policy to all counts. Return identical suppression for 0–9 and only the aggregate for 10 or more. Never expose patient records, raw query counts in logs, SQL or bindings. Explain how two overlapping counts can reveal one person and how query history, filter restrictions and difference suppression could mitigate this. The brief requires a written explanation only for this multi-query risk.
  - **Verify** 0, 1, 9 and 10, error paths and captured logs. Failures must never appear as zero or suppression.
  - **Commit** `feat: suppress small cohorts and protect research outputs`

### Interface

- [ ] **Q6 — Serve and exercise the REST API** · `src/research/app.ts`, `src/server.ts`, `docs/`
  - Expose one endpoint, `POST /api/v1/research/count`. Limit request size. Return 200 for counts or suppression, 400 for malformed input, 403 for prohibited access, 422 for unsupported combinations, 503 for unavailable data and safe 500 errors otherwise.
  - **Verify** with Supertest and Postman against the published dataset. Exercise each filter, the required question, suppression, invalid requests and unavailable data. Confirm the answer survives a failed reimport and the API works without CSV access.
  - **Commit** `feat: expose the research count API and verify it end to end`

## Part 3 — Final verification and submission

- [ ] **F1 — Rehearse a clean run and demonstrate failures** · `tests/`, `docs/demo.md`
  - Repeat setup from a clean environment. Run all tests, import a different same-layout folder and rerun the supplied dataset. Demonstrate three separately reproducible derived inputs — impossible birth date, unknown patient and incompatible HbA1c unit.
  - **Verify** expected versus actual action, safe reason and impact on valid rows for each case. Recheck the independent cohort calculation, privacy of output and ability to answer a new question using supported filters.
  - **Commit** `test: verify clean setup, bad inputs and research results`

- [ ] **F2 — Prepare the submission package** · `README.md`, `docs/`
  - Prepare setup instructions, a short demo showing the answer and bad inputs, and one page covering design, limits, omissions with reasons and actual AI use. Credit MITRE's Coherent Data Set, CC BY 4.0. Keep detailed working notes separate from the one-page summary.
  - **Verify** commands work as written, the demo is reproducible, the summary fits one page and Git history and deliverables contain no data, secrets or identifying output. Rehearse the 15-minute explanation, new question and small change. Leave submission to Mayank.
  - **Commit** `docs: finalize setup, demo and one-page design and AI summary`

## Working AI usage and verification log

Append one entry per module. Record actual mistakes, rejected suggestions and corrections when they occur. Include the reason, verification evidence and commit reference. Never include patient-level examples or secrets.

| Stage | AI assistance | Decision or correction and reason | Evidence | Commit |
|---|---|---|---|---|
| Understanding review | Compared context, official brief and aggregate CSV findings | Review fields individually for research utility and privacy. Preserve separate clinical events because repeated codes can represent separate visits. | 2,401 repeated patient–diagnosis pairs and no exact condition duplicates. Separate tracker unavailable. | None |
| Planning | Organized the approved scope into sequential modules with acceptance checks | Keep one database, one CLI and one count endpoint. Use this file as the working checklist and AI log. | Planning only. No implementation tests run. | None |
| S0 | Configured Git exclusions, TypeScript, Compose, database access, migrations, Jest and setup notes. Reviewed unstaged files. | Separate clinic_test database with a name check before test migrations. Pinned Jest 30.4.2 following npm audit advice. Moderate development findings fell from 18 to 10 and remain open. | Clean npm ci, typecheck and build passed. PostgreSQL healthy. Ran migrations twice with no application schemas yet. Jest 3/3 passed including rollback. Git exclusions verified. Production audit reported zero findings. | `308914d` |
| D1 | Designed and reviewed pipeline_runs, its summary constraint, partial unique index and integration tests. Documented fields in README. | Derive run totals from reconciled file counts. Allow overlapping rule counts and partial summaries on failure. Limit failures to fixed codes. | Sandbox initially blocked localhost. Authorized rerun passed. Final build and 30/30 tests passed, including 27 D1 cases. Development migration succeeded. | `c6a924b` |
| D2 | Reviewed aggregate completeness and distinct counts for all 25 patient columns. Designed patients, documented retention decisions and tested database constraints. | Keep nullable event-relevant dates and recorded gender. Replace Id with a 32-byte token scoped by run in the primary key. Omit 21 fields to reduce linkage risk. Token generation remains in D8. | Typecheck passed. 17 D2 tests passed, 47/47 overall. Local development migration succeeded. | `915bac0` |
| D3 | Reviewed all six source columns and implemented and tested the conditions schema. | Use a generated event key and nonunique indexes. The 2,401 repeated patient/code pairs included no exact row duplicates. Retain same-day events and allow missing dates. | Typecheck and development migration passed. 16 D3 tests passed, 63/63 overall, including cross-run rejection. | `0a262a2` |
| D4 | Profiled all 13 columns, designed the medication schema and tested combination and repeat prescriptions. Simplified test inputs to named fields. | Keep ingredient arrays, protected encounter links, dispensing counts and reason codes. Omit payer, financial amounts and redundant reason labels. D10 must address 70 reversed date pairs. | Typecheck and development migration passed. 18 D4 tests passed, 81/81 overall. | `297068e` |
| D5 | Profiled all eight observation fields, rechecked full-row repeats and tested the typed observations schema. | Preserve numeric sources and optional comparable pairs. Use category codes instead of unrestricted text. Split patient/date and code/value indexes to support separate query patterns. D11 owns unit mapping and safe categories. | 1,249 extra copies and five multi-unit numeric codes confirmed. Typecheck and development migration passed. 28 D5 tests passed, 109/109 overall. Verified the committed migration and tests despite the D4 commit title. Typecheck and all 109 tests passed again. | `2a88ccb` |
| D6 | Designed the issue schema, reviewed traceability and tested privacy and reporting constraints. | Generate fixed reasons from rule codes, allow only known filenames and headers, and use logical CSV record numbers starting at 2. No patient link or free-text input. | Three same-rule warnings traced to two distinct records. Typecheck and development migration passed. 15 D6 tests passed, 124/124 overall. | `3fdc1d6` |
| D7 | Reviewed schemas, approved rules and CSV headers. Implemented structural streaming intake and tests. Fixed TypeScript narrowing of the iterator result after the initial build failed. | Use strict header sets and logical numbering. Recover wrong-width records as invalid_value without their contents. Preserve dates and repeats for processing. | 22 intake tests and 146/146 overall passed. Timed 1,891,032 records in 3,784 batches in 10.26 s, zero structural or numbering errors. | `4a81126` |
| D8 | Implemented HMAC references, date validation, batch staging, conflict resolution, issue persistence and patient reconciliation. Added a guard against reusing a finished processor. | Reject all conflicting versions. Preserve reliable date fields, clear contradictory pairs, and treat absent death dates as unknown. Keep a separate local secret outside Git. | Typecheck passed. 18 D8 tests and 164/164 overall passed. Isolated clinic_test run processed 3,539 patients in 8 batches in 207.61 ms. All accepted, 0 warnings, rejections, duplicates or corrections. Confirmed 3,539 distinct tokens and rollback. | `9435431` |
| D9 | Implemented condition processing and shared D8/D9 batch, date, duplicate, issue, statistics and test setup helpers. | Check links within the run. Keep 6–18 digit codes and reviewed clinical labels independently. Flag unknown labels without storing free text. Never infer a code from a label. | Typecheck and 169/169 tests passed, including 5 new cases. Rolled back isolated run after 35,874 accepted events in 72 batches, no issues. Database and independent CSV counts both found 382 distinct patients for 44054006. | `24eb0c2` |
| D10 | Reviewed 161 codes and 164 supplied descriptions. Implemented medication processing with a source-derived ingredient catalog and complete-label matching. | Retain unresolved formulations with null ingredients and a warning. Keep missing optional fields null. Clear both dates on reversed pairs. Any unknown start must prevent assuming the earliest dated prescription is first. | 12 new tests, 181/181 passed. Isolated import in 36.18 s, rolled back. 369,709 accepted without warnings, 1,501 with warnings (1,431 unresolved across 16 codes and 70 reversed), 0 rejected or duplicated. 369,779 mapped including 50,500 combination rows. CSV and database agreed on 28,065 Metformin prescriptions for 215 patients. | `26a502d` |
| D11 | Reviewed 155 test codes and 108 test-specific qualitative mappings. Implemented batch processing and independent CSV checks. Consulted [UCUM](https://ucum.org/ucum) and [NIDDK](https://www.niddk.nih.gov/research-funding/research-programs/kidney-clinical-research-epidemiology/laboratory/ckd-drug-dosing-providers) for unit semantics. | Converted 10 globulin g/dL results to g/L by multiplying by 10. Withheld normalized values for 30 enzyme [iU]/L, 14,640 ambiguous GFR and 4,999 nominal measurements. Rejected unreviewed ECG payloads. | Typecheck and 191/191 tests passed. Rolled back isolated import after 102.99 s. 1,457,347 accepted without warnings, 19,669 warned, 2,144 rejected, 1,249 duplicates. Independent counts matched 31,233 retained HbA1c results across 1,786 patients. | `18a504f` |
| D12 | Reviewed the existing uncommitted orchestration and tests. Added rule-level reconciliation, header-only warnings and failure tests. Fixed database exceptions being reported as internal errors after sanitization. | Preflight first, serialize imports with a session lock, commit each file while inactive and switch in a short transaction. Retain committed summaries on failure. Recover abandoned runs on the next import. | Isolated small fixtures. Initial added database failure test exposed incorrect classification. After correction 11 publication tests and 202/202 overall passed, including failed activation, repeated imports, concurrency and reconciliation. Full CLI run deferred to D13. | `82d94ef` |
| D13 | Added CLI progress, reporting, shutdown handling, tests and setup instructions. Switched to dynamic Commander import after a CommonJS/ESM compilation error. | Verified with the supplied ZIP in a temporary clinic_test schema. Used silent npm logging to omit directory arguments. Removed the isolated schema and temporary extraction afterward. | 205/205 tests passed. Two full imports took 186.42 and 176.41 s including build, with Node peaks of 212.5 and 219.8 MiB. Both reconciled 1,891,032 inputs to 1,887,639 stored, 2,144 rejected and 1,249 duplicates. Zero broken links. A malformed reimport exited 2 and left only run 2 active with unchanged counts. | `8659d19` |
| Q1 | Defined TypeScript request and response types and documented independent and combined JSON examples. | Require at least one clinical filter and an explicit first-start event for age or timing. Suppression and errors omit counts. Runtime validation and suppression remain in Q3 and Q5. | npm run typecheck passed with 6 supported requests and 9 expected compile-time rejections. No database or endpoint work. | `4678b4b` |
| Q2 | Added a dedicated research login, active-only views, bounded read-only transactions and isolated database tests. Corrected the idle timeout option after a TypeScript error. | Use a single repeatable-read snapshot per operation. Restrict access to required columns, sanitize failures and release connections on success or rollback. | 5 Q2 tests passed, 210/210 overall. Confirmed access denial, timeout recovery and snapshot stability across publication. Development migration succeeded. | Pending |
