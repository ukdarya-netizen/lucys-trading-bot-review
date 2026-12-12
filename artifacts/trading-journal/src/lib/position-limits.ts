/**
 * Owner 2026-12-06: the largest position one trade may have — margin × leverage (10x), in the account's money.
 * CAB up to 5 000, Nihilist up to 10 000; Bitcoin Margin Master has its own size. The same numbers are in
 * api-server/src/executor/size-limits.ts, which refuses such a setting and stops new trades over it.
 */
export const POSITION_LIMITS: Readonly<Record<string, number>> = { cab: 5_000, nihilist: 10_000 };

/** The limit the position is over (margin × leverage), or null. */
export function overLimit(source: string, margin: number | null, leverage: number): { position: number; limit: number } | null {
  const limit = POSITION_LIMITS[source];
  if (limit === undefined || margin === null || !(margin > 0)) return null;
  const position = margin * leverage;
  return position > limit * (1 + 1e-9) ? { position, limit } : null;
}

export const limitMoney = (v: number) => Math.round(v).toLocaleString("ru-RU");
