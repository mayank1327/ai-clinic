# AI Clinic

Local setup requires Node.js 24 and Docker Compose. From the project root, run the
first command only on a fresh checkout. Keep the generated password local.
The default port is 55432. See `.env.example` for settings.

```sh
(umask 077; set -C; printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)" > .env)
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
