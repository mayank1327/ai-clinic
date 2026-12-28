import type { PoolClient } from "pg";
import { createPool } from "../src/db";
import { migrate } from "../src/migrate";

export function processingDb() {
  const pool = createPool();
  let client: PoolClient;
  beforeAll(async () => {
    const result = await pool.query("SELECT current_database() AS name");
    if (result.rows[0].name !== "clinic_test") throw new Error("Expected clinic_test.");
    await migrate(pool);
  });
  beforeEach(async () => {
    client = await pool.connect();
    await client.query("BEGIN");
  });
  afterEach(async () => {
    await client.query("ROLLBACK");
    client.release();
  });
  afterAll(() => pool.end());

  return {
    get client() { return client; },
    async newRun(): Promise<string> {
      const result = await client.query("INSERT INTO pipeline_runs DEFAULT VALUES RETURNING run_id");
      return result.rows[0].run_id;
    },
  };
}
