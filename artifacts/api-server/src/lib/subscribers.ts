/**
 * The subscribers table and what is read from a subscriber row: the account he trades on, his CAB strategy,
 * his position size profile and the label of his cabinet in Telegram.
 */
import type { pool as dbPool } from "@workspace/db";
import { TRADING_STRATEGIES, resolveTradingStrategy, type ResolvedStrategy } from "./trading-strategy";

type Pool = typeof dbPool;
type Row = Record<string, unknown>;

// The subscribers table creates itself (same definition as
// lib/db/src/schema/subscribers.ts), so no drizzle push is needed: a push
// would also try to rewrite unrelated constraints in the production DB.
const SUBSCRIBERS_DDL = `CREATE TABLE IF NOT EXISTS subscribers (
  id serial PRIMARY KEY NOT NULL,
  clerk_user_id text NOT NULL,
  email text,
  name text,
  status text DEFAULT 'pending' NOT NULL,
  requested_at timestamp with time zone DEFAULT now() NOT NULL,
  decided_at timestamp with time zone,
  decided_by text,
  strategy text,
  api_key_encrypted text,
  api_secret_encrypted text,
  api_key_last4 text,
  api_key_verified_at timestamp with time zone,
  api_key_error text,
  trading_enabled boolean DEFAULT false NOT NULL,
  trading_started_at timestamp with time zone,
  trading_stopped_at timestamp with time zone,
  runtime_status text,
  runtime_reason text,
  runtime_at timestamp with time zone,
  version integer DEFAULT 0 NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT subscribers_clerk_user_id_unique UNIQUE (clerk_user_id)
)`;
// Columns added after the first release; ADD COLUMN IF NOT EXISTS is idempotent.
const SUBSCRIBERS_UPGRADES = [
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS allocation_mode text DEFAULT 'percent' NOT NULL",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS allocation_value numeric DEFAULT '1' NOT NULL",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS leverage integer DEFAULT 10 NOT NULL",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS margin_mode text DEFAULT 'ISOLATED' NOT NULL",
  // Strategy "patterns": exit choice and 1-4 chosen patterns ("a,b").
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS pattern_exit text",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS patterns text",
  // REAL account (owner 2026-10-28).
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS trading_account text DEFAULT 'vst' NOT NULL",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS real_allowed boolean DEFAULT false NOT NULL",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS real_key_verified_at timestamp with time zone",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS key_is_owner_main boolean DEFAULT false NOT NULL",
  // Last trading state announced in Telegram ("real:on", "vst:off", ...).
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS trading_notice text",
  // Telegram and subscription term, as CAB (owner 2026-11-03).
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS telegram_chat_id text",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS telegram_username text",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS subscribed_until timestamp with time zone",
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS expiry_notice text",
  // Which signal sources the person trades: "cab", "nihilist" or "cab,nihilist" (owner 2026-11-03).
  "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS trade_sources text DEFAULT 'cab' NOT NULL",
];
const ensuredPools = new WeakMap<Pool, Promise<true>>();

/** Idempotent; the first call per pool creates the table, later calls reuse the result. */
export function ensureSubscribersTable(pool: Pool): Promise<true> {
  let pending = ensuredPools.get(pool);
  if (!pending) {
    pending = (async () => {
      await pool.query(SUBSCRIBERS_DDL);
      for (const statement of SUBSCRIBERS_UPGRADES) await pool.query(statement);
      return true as const;
    })();
    pending.catch(() => ensuredPools.delete(pool));
    ensuredPools.set(pool, pending);
  }
  return pending;
}

/** The bots' public names: everything a subscriber reads uses them (the owner's own texts keep CAB / Нигилист). */
export const PUBLIC_BOT_NAME: Readonly<Record<string, string>> = Object.freeze({
  cab: "Crypto Alts Bullet", nihilist: "Nihilyst Crypto Trading", btc: "Bitcoin Margin Master",
});

/** The owner's text for a subscriber: the bots' short internal names replaced by their public names. */
export function withPublicBotNames(text: string): string {
  return text.replace(/\bCAB\b/g, PUBLIC_BOT_NAME.cab!)
    .replace(/Нигилист[а-яё]*/g, PUBLIC_BOT_NAME.nihilist!)
    .replace(/Bitcoin MM\b/g, PUBLIC_BOT_NAME.btc!);
}

/** Strategies a subscriber can pick (owner 2026-10-28; the same set as the owner's). */
export const SUBSCRIBER_STRATEGIES = TRADING_STRATEGIES;

/** The subscriber's stored choice, resolved; null when it is not valid. */
export function subscriberTradingStrategy(row: Row): ResolvedStrategy | null {
  try {
    return resolveTradingStrategy({ strategy: row.strategy as string, patternExit: row.pattern_exit as string | null,
      patterns: row.patterns as string | null });
  } catch { return null; }
}

/** The account this subscriber trades on: "real" only when chosen. */
export function subscriberAccount(row: Row | null | undefined): "vst" | "real" {
  return row?.trading_account === "real" ? "real" : "vst";
}

/** "Кабинет · <name or e-mail>" — whose account traded. */
export function subscriberTelegramLabel(row: Row): string {
  const who = String(row.name || row.email || `#${row.id}`).replace(/[^\p{L}\p{N}@#._\- ]/gu, "").trim().slice(0, 40);
  return `Кабинет · ${who || `#${row.id}`}`;
}

// ---- position size profile ----
// allocation.mode "percent": margin per trade = balance * value / 100; "amount": value in the account's asset.
const MARGIN_MODES = Object.freeze(["ISOLATED", "CROSSED"] as const);
export const SUBSCRIBER_LEVERAGE_CHOICES = Object.freeze([1, 2, 3, 5, 10, 15, 20, 25]);
export const ALLOCATION_LIMITS = Object.freeze({
  percent: Object.freeze({ min: 0.1, max: 100 }),
  amount: Object.freeze({ min: 1, max: 1_000_000 }),
});
type PositionProfile = Readonly<{ leverage: number; marginMode: typeof MARGIN_MODES[number];
  allocation: Readonly<{ mode: keyof typeof ALLOCATION_LIMITS; value: number }> }>;

/** Validates and freezes a profile; throws a RangeError with a machine-readable message otherwise. */
export function normalizePositionProfile(input: { leverage?: unknown; marginMode?: unknown; allocation?: { mode?: unknown; value?: unknown } }): PositionProfile {
  const leverage = Number(input?.leverage);
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) throw new RangeError("position_profile_leverage_invalid");
  const marginMode = String(input?.marginMode ?? "");
  if (!(MARGIN_MODES as readonly string[]).includes(marginMode)) throw new RangeError("position_profile_margin_mode_invalid");
  const mode = String(input?.allocation?.mode ?? "");
  const value = Number(input?.allocation?.value);
  if (mode !== "percent" && mode !== "amount") throw new RangeError("position_profile_allocation_mode_invalid");
  const limits = ALLOCATION_LIMITS[mode];
  if (!Number.isFinite(value) || value < limits.min || value > limits.max) throw new RangeError("position_profile_allocation_value_invalid");
  return Object.freeze({ leverage, marginMode: marginMode as PositionProfile["marginMode"], allocation: Object.freeze({ mode, value }) });
}
