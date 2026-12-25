/**
 * CAB trading strategies (owner 2026-10-28), the same set for the owner and every subscriber:
 *   follow_cab — everything as CAB says (its stop, protection and close);
 *   take5 / take8 / take10 — the whole position is closed at +5 / +8 / +10 % from the entry;
 *   patterns — only the chosen patterns (1–4 of 4), with an exit chosen separately.
 * BTC always follows CAB (it has its own ladder in CAB).
 */
export const TRADE_PATTERNS = Object.freeze([
  "stealth_breakout", "neon_support_bounce", "impulse_buy", "liquidation_cascade",
] as const);
export type TradePattern = typeof TRADE_PATTERNS[number];

export const TRADE_PATTERN_LABELS: Readonly<Record<TradePattern, string>> = Object.freeze({
  stealth_breakout: "Stealth Breakout",
  neon_support_bounce: "ABNeon Support",
  impulse_buy: "Impulse Buy",
  liquidation_cascade: "Liquidation Cascade",
});

export const EXIT_CHOICES = Object.freeze({
  follow_cab: { label: "Как CAB", exitStrategy: "source" },
  take5: { label: "Полная фиксация на +5%", exitStrategy: "full_take_5pct" },
  take8: { label: "Полная фиксация на +8%", exitStrategy: "full_take_8pct" },
  take10: { label: "Полная фиксация на +10%", exitStrategy: "full_take_10pct" },
});
export type ExitChoice = keyof typeof EXIT_CHOICES;

export const TRADING_STRATEGIES = Object.freeze({
  follow_cab: { label: "Полностью следовать за ботом", available: true },
  take5: { label: "Полная фиксация на +5%", available: true },
  take8: { label: "Полная фиксация на +8%", available: true },
  take10: { label: "Полная фиксация на +10%", available: true },
  patterns: { label: "По паттернам", available: true },
});
export type TradingStrategyId = keyof typeof TRADING_STRATEGIES;

export type StrategyChoice = { strategy?: string | null; patternExit?: string | null; patterns?: string | string[] | null };
export type ResolvedStrategy = Readonly<{
  strategy: TradingStrategyId;
  exitStrategy: string;
  patternExit?: ExitChoice;
  patterns?: TradePattern[];
  allowedPatterns: ReadonlySet<TradePattern> | null;
}>;

/** Normalizes a stored pattern list ("a,b" text or array) to a sorted array without repeats. */
export function parsePatterns(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return [...new Set(list.map((v) => String(v).trim()).filter(Boolean))].sort();
}

const has = <T extends object>(o: T, k: string | null | undefined): k is Extract<keyof T, string> =>
  typeof k === "string" && Object.hasOwn(o, k);

/** Validates a choice; throws a TypeError with a machine-readable message on an invalid one. */
export function resolveTradingStrategy({ strategy, patternExit = null, patterns = null }: StrategyChoice = {}): ResolvedStrategy {
  if (!has(TRADING_STRATEGIES, strategy)) throw new TypeError("unknown_strategy");
  if (strategy !== "patterns") {
    return Object.freeze({ strategy, exitStrategy: EXIT_CHOICES[strategy].exitStrategy, allowedPatterns: null });
  }
  if (!has(EXIT_CHOICES, patternExit)) throw new TypeError("pattern_exit_required");
  const list = parsePatterns(patterns);
  if (list.length < 1 || list.length > TRADE_PATTERNS.length || list.some((p) => !(TRADE_PATTERNS as readonly string[]).includes(p)))
    throw new TypeError("patterns_must_be_1_to_4_of_4");
  const chosen = list as TradePattern[];
  return Object.freeze({ strategy, exitStrategy: EXIT_CHOICES[patternExit].exitStrategy,
    patternExit, patterns: chosen, allowedPatterns: new Set(chosen) });
}

/** One-line description for the journal and the cabinet. */
export function describeTradingStrategy(resolved: ResolvedStrategy | null | undefined): string {
  if (!resolved) return "—";
  if (resolved.strategy !== "patterns") return TRADING_STRATEGIES[resolved.strategy].label;
  return `По паттернам: ${(resolved.patterns ?? []).map((p) => TRADE_PATTERN_LABELS[p]).join(", ")} · ` +
    EXIT_CHOICES[resolved.patternExit!].label;
}
