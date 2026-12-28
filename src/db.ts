import { Pool } from "pg";
import { z } from "zod";

const settings = z.object({
  POSTGRES_PASSWORD: z.string().trim().min(1),
  POSTGRES_PORT: z.coerce.number().int().min(1).max(65535).default(55432),
});

export function createPool(env = process.env) {
  const config = settings.safeParse(env);
  if (!config.success) {
    throw new Error("Check POSTGRES_PASSWORD and POSTGRES_PORT.");
  }

  return new Pool({
    host: "127.0.0.1",
    port: config.data.POSTGRES_PORT,
    user: "clinic",
    password: config.data.POSTGRES_PASSWORD,
    database: env.NODE_ENV === "test" ? "clinic_test" : "clinic",
    connectionTimeoutMillis: 5000,
  });
}
