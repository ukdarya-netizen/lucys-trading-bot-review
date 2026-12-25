/**
 * The owner's own CAB strategy (owner 2026-10-28). One row; the table creates itself (no drizzle push).
 * Default take5 — what the owner's bot did before a choice was saved.
 */
import type { pool as dbPool } from "@workspace/db";
import { resolveTradingStrategy, type ResolvedStrategy, type StrategyChoice } from "./trading-strategy";

type Pool = typeof dbPool;

const DDL = `CREATE TABLE IF NOT EXISTS owner_trading_strategy (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  strategy text NOT NULL DEFAULT 'take5',
  pattern_exit text,
  patterns text,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
)`;
const DEFAULT: StrategyChoice = Object.freeze({ strategy: "take5", patternExit: null, patterns: null });
const ensured = new WeakMap<Pool, Promise<true>>();

export function ensureOwnerStrategyTable(pool: Pool): Promise<true> {
  let pending = ensured.get(pool);
  if (!pending) {
    pending = pool.query(DDL).then(() => true as const);
    pending.catch(() => ensured.delete(pool));
    ensured.set(pool, pending);
  }
  return pending;
}

export async function loadOwnerStrategy(pool: Pool): Promise<ResolvedStrategy & { updatedAt: Date | null }> {
  await ensureOwnerStrategyTable(pool);
  const { rows } = await pool.query<{ strategy: string; pattern_exit: string | null; patterns: string | null; updated_at: Date }>(
    "SELECT strategy, pattern_exit, patterns, updated_at FROM owner_trading_strategy WHERE id = 1");
  const row = rows[0];
  const choice = row ? { strategy: row.strategy, patternExit: row.pattern_exit, patterns: row.patterns } : DEFAULT;
  return { ...resolveTradingStrategy(choice), updatedAt: row?.updated_at ?? null };
}

/** Validates and saves; returns the resolved strategy. */
export async function saveOwnerStrategy(pool: Pool, choice: StrategyChoice): Promise<ResolvedStrategy> {
  const resolved = resolveTradingStrategy(choice);
  await ensureOwnerStrategyTable(pool);
  await pool.query(
    `INSERT INTO owner_trading_strategy (id, strategy, pattern_exit, patterns, updated_at)
     VALUES (1, $1, $2, $3, now())
     ON CONFLICT (id) DO UPDATE SET strategy = EXCLUDED.strategy,
       pattern_exit = EXCLUDED.pattern_exit, patterns = EXCLUDED.patterns, updated_at = now()`,
    [resolved.strategy, resolved.patternExit ?? null, resolved.patterns?.join(",") ?? null],
  );
  return resolved;
}
