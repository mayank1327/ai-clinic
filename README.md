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
