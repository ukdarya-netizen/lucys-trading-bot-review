/**
 * Owner 2026-12-11: a trade size of its own for every pattern of the CAB strategy «По паттернам» — the owner's
 * cabinet and every subscriber's. One way (% of the balance or an amount) for all the patterns, a value each.
 * A pattern without its own size trades the account's general size. Stored as reserved rows of
 * ex_source_settings (no DDL, like nihilist_sides:*): source = cab_pattern_size:<scope>:<pattern>.
 */
import { pool } from "@workspace/db";
import { ensureExecutorTables } from "./store";
import { POSITION_LIMITS } from "./size-limits";

export const SIZE_PATTERNS = ["stealth_breakout", "neon_support_bounce", "impulse_buy", "liquidation_cascade"] as const;
export type Allocation = { mode: "percent" | "amount"; value: number };
export type PatternSizes = Partial<Record<string, Allocation>>;

const PREFIX = "cab_pattern_size:";
const key = (scope: string, pattern: string) => `${PREFIX}${scope}:${pattern}`;
/** Owner → "owner", subscriber → "sub-<id>". */
export const sizeScope = (subscriberId: number | null) => (subscriberId === null ? "owner" : `sub-${subscriberId}`);

export async function getPatternSizes(scope: string): Promise<PatternSizes> {
  await ensureExecutorTables();
  const r = await pool.query<{ source: string; allocation_mode: string; allocation_value: number }>(
    "SELECT source, allocation_mode, allocation_value FROM ex_source_settings WHERE source LIKE $1", [`${PREFIX}${scope}:%`],
  );
  const out: PatternSizes = {};
  for (const row of r.rows) {
    const pattern = row.source.slice(`${PREFIX}${scope}:`.length);
    if (!(SIZE_PATTERNS as readonly string[]).includes(pattern)) continue;
    out[pattern] = { mode: row.allocation_mode === "amount" ? "amount" : "percent", value: Number(row.allocation_value) };
  }
  return out;
}

/** Checks a size map from a request: known patterns, one way, values within the cabinet's limits. */
export function parsePatternSizes(raw: unknown, patterns: string[]): { ok: true; sizes: PatternSizes } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, sizes: {} };
  if (typeof raw !== "object") return { ok: false, message: "Неверные размеры паттернов" };
  const sizes: PatternSizes = {};
  let mode: string | null = null;
  for (const [pattern, v] of Object.entries(raw as Record<string, any>)) {
    if (!patterns.includes(pattern)) continue; // only the chosen patterns are kept
    const m = v?.mode === "amount" ? "amount" : v?.mode === "percent" ? "percent" : null;
    const value = Number(v?.value);
    if (!m || !Number.isFinite(value)) return { ok: false, message: "Неверный размер паттерна" };
    if (mode && m !== mode) return { ok: false, message: "У всех паттернов один способ: % от баланса или сумма" };
    mode = m;
    if (m === "percent" ? !(value >= 0.1 && value <= 100) : !(value >= 1)) {
      return { ok: false, message: "Проверьте размеры: процент от 0.1 до 100, сумма от 1" };
    }
    sizes[pattern] = { mode: m, value };
  }
  return { ok: true, sizes };
}

/** Replaces the scope's sizes: the given patterns are written, the others removed. */
export async function savePatternSizes(scope: string, sizes: PatternSizes): Promise<void> {
  await ensureExecutorTables();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM ex_source_settings WHERE source LIKE $1", [`${PREFIX}${scope}:%`]);
    for (const [pattern, a] of Object.entries(sizes)) {
      if (!a) continue;
      await client.query(
        `INSERT INTO ex_source_settings (source, enabled, allocation_mode, allocation_value, strategy, subscribers, updated_at)
         VALUES ($1, false, $2, $3, 'pattern_size', false, now())`,
        [key(scope, pattern), a.mode, a.value],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const PATTERN_LABEL: Record<string, string> = {
  stealth_breakout: "Stealth Breakout", neon_support_bounce: "ABNeon Support", impulse_buy: "Impulse Buy", liquidation_cascade: "Liquidation Cascade",
};
/** «Impulse Buy 50 · Stealth Breakout 30» — for the Telegram confirmation. */
export function describePatternSizes(sizes: PatternSizes): string {
  const parts = Object.entries(sizes).filter(([, a]) => a).map(([p, a]) => `${PATTERN_LABEL[p] ?? p} ${a!.mode === "percent" ? `${a!.value}%` : a!.value}`);
  return parts.join(" · ");
}

/** The CAB position limit (margin × leverage) a pattern size goes over, with the margin it gives; null when within. */
export function patternSizeOverLimit(sizes: PatternSizes, equity: number | null, leverage: number): { pattern: string; position: number; limit: number } | null {
  const limit = POSITION_LIMITS.cab;
  if (limit === undefined) return null;
  for (const [pattern, a] of Object.entries(sizes)) {
    if (!a) continue;
    const margin = a.mode === "amount" ? a.value : equity !== null ? (equity * a.value) / 100 : null;
    if (margin !== null && margin * leverage > limit * (1 + 1e-9)) return { pattern, position: margin * leverage, limit };
  }
  return null;
}
export const patternLabel = (p: string) => PATTERN_LABEL[p] ?? p;
