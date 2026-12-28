import { createPool } from "../src/db";
import { migrate } from "../src/migrate";

test("rejects missing credentials and invalid ports", () => {
  expect(() => createPool({})).toThrow("POSTGRES_PASSWORD");
  expect(() => createPool({ ...process.env, POSTGRES_PORT: "65536" })).toThrow("POSTGRES_PORT");
});

describe("PostgreSQL setup", () => {
  const pool = createPool();

  beforeAll(async () => {
    const result = await pool.query("SELECT current_database() AS name");
    if (result.rows[0].name !== "clinic_test") {
      throw new Error("Refusing to run setup outside clinic_test.");
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  test("running migrations twice leaves one entry per file", async () => {
    await migrate(pool);
    const first = await pool.query("SELECT filename FROM schema_migrations ORDER BY filename");
    await migrate(pool);
    const second = await pool.query("SELECT filename FROM schema_migrations ORDER BY filename");
    expect(second.rows).toEqual(first.rows);
  });

  test("a failed migration rolls back earlier changes in the batch", async () => {
    await expect(migrate(pool, "tests/rollback")).rejects.toMatchObject({ code: "22012" });
    const result = await pool.query("SELECT to_regclass('setup_rollback_probe') AS probe");
    expect(result.rows[0].probe).toBeNull();
    const history = await pool.query("SELECT filename FROM schema_migrations WHERE filename = '001_probe.sql'");
    expect(history.rows).toHaveLength(0);
  });
});
