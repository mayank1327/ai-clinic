import { Pool } from "pg";
import { z } from "zod";

const settings = z.object({
  POSTGRES_PASSWORD: z.string().trim().min(1),
  POSTGRES_PORT: z.coerce.number().int().min(1).max(65535).default(55432),
});

function connect(env: NodeJS.ProcessEnv, research: boolean) {
  const config = settings.safeParse({
    POSTGRES_PASSWORD: research ? env.RESEARCH_PASSWORD : env.POSTGRES_PASSWORD,
    POSTGRES_PORT: env.POSTGRES_PORT,
  });
  if (!config.success) {
    throw new Error(research ? "Check RESEARCH_PASSWORD and POSTGRES_PORT."
      : "Check POSTGRES_PASSWORD and POSTGRES_PORT.");
  }

  return new Pool({
    host: "127.0.0.1",
    port: config.data.POSTGRES_PORT,
    user: research ? "clinic_research" : "clinic",
    statement_timeout: research ? 15000 : undefined,
    idle_in_transaction_session_timeout: research ? 30000 : undefined,
    password: config.data.POSTGRES_PASSWORD,
    database: env.NODE_ENV === "test" ? "clinic_test" : "clinic",
    connectionTimeoutMillis: 5000,
  });
}

export function createPool(env = process.env) {
  return connect(env, false);
}

export function createResearchPool(env = process.env) {
  const pool = connect(env, true);
  // pg removes disconnected idle clients. Never log the driver's error details.
  pool.on("error", () => console.error("Research database connection lost."));
  return pool;
}
