/**
 * Tables the server creates itself (CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS), ensured at every
 * start in EVERY environment (owner 2026-10-29): Replit's publish compares the development database with
 * production and offers to DROP whatever exists only in production, so both are kept identical. Idempotent.
 */
import type { pool as dbPool } from "@workspace/db";
import { ensureSubscribersTable } from "./subscribers";
import { ensureOwnerStrategyTable } from "./owner-strategy";

// strategy_paper_trades is no longer written (the old background PAPER), but it exists in production with its
// history: it is still created here so the publish never offers to drop it.
const STRATEGY_PAPER_DDL = `CREATE TABLE IF NOT EXISTS strategy_paper_trades (
  source_signal_id text PRIMARY KEY,
  symbol text NOT NULL,
  pattern_id text,
  signal_at timestamp with time zone,
  entry_price numeric,
  peak_price numeric,
  exit_price numeric,
  source_status text,
  closed_at timestamp with time zone,
  first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
)`;

export async function ensureRuntimeTables(pool: typeof dbPool): Promise<void> {
  await ensureSubscribersTable(pool);
  await ensureOwnerStrategyTable(pool);
  await pool.query(STRATEGY_PAPER_DDL);
}
