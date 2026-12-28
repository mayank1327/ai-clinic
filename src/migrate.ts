import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import { createPool } from "./db";

export async function migrate(pool: Pool, directory = "migrations") {
  const files = (await readdir(directory)).filter(file => file.endsWith(".sql")).sort();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (filename text PRIMARY KEY)");
    const applied = await client.query<{ filename: string }>("SELECT filename FROM schema_migrations");
    const seen = new Set(applied.rows.map(row => row.filename));
    for (const file of files) {
      if (seen.has(file)) continue;
      if (file === "007_research_access.sql") {
        const password = process.env.RESEARCH_PASSWORD;
        if (!password?.trim()) throw new Error("RESEARCH_PASSWORD is required.");
        await client.query("SELECT set_config('clinic.research_password', $1, true)", [password]);
      }
      await client.query(await readFile(join(directory, file), "utf8"));
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const pool = createPool();
  try {
    await migrate(pool);
    console.log("Database migrations complete.");
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error("Migration failed. Check database settings, connectivity and migration files.");
    process.exitCode = 1;
  });
}
