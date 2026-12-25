/**
 * Last good answer of each source's strategy report (CAB, Nihilist, Bitcoin MM), kept so the pages still show
 * it when a source does not answer. One row per report key in ex_strategy_results.
 */
import { pool } from "@workspace/db";

let ready: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  ready ??= pool.query(`
    CREATE TABLE IF NOT EXISTS ex_strategy_results (
      key text PRIMARY KEY,
      body jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`).then(() => undefined);
  ready.catch(() => { ready = null; });
  return ready;
}

export async function putResult(key: string, body: unknown): Promise<void> {
  await ensureTable();
  await pool.query(
    `INSERT INTO ex_strategy_results (key, body, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`, [key, JSON.stringify(body)]);
}

export async function getResult<T>(key: string): Promise<T | null> {
  await ensureTable();
  const r = await pool.query<{ body: T }>("SELECT body FROM ex_strategy_results WHERE key = $1", [key]);
  return r.rows[0]?.body ?? null;
}
