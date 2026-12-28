import type { Pool, PoolClient } from "pg";

export class DatasetUnavailable extends Error {
  constructor() {
    super("dataset_unavailable");
  }
}

// Internal query builders use only the research views. Never accept SQL from a request.
export async function withResearchDataset<T>(
  pool: Pool,
  read: (db: Pick<PoolClient, "query">) => Promise<T>,
): Promise<T> {
  let client: PoolClient | undefined;
  let discard = false;
  try {
    client = await pool.connect();
    client.on("error", onDisconnect);
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const active = await client.query(
      "SELECT 1 FROM research_dataset WHERE current_user = 'clinic_research'"
    );
    if (active.rowCount !== 1) throw new DatasetUnavailable();
    const result = await read(client);
    await client.query("COMMIT");
    return result;
  } catch {
    if (client && !discard) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discard = true;
      }
    }
    throw new DatasetUnavailable();
  } finally {
    client?.off("error", onDisconnect);
    client?.release(discard);
  }

  function onDisconnect() {
    discard = true;
  }
}
