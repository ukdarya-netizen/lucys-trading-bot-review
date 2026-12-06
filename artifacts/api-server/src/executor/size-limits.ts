/**
 * Owner 2026-12-06: the largest position one trade may have — margin × leverage, in the account's money
 * (USDT on REAL, VST on VST). CAB up to 5 000, Nihilist up to 10 000; Bitcoin Margin Master has its own
 * size and no limit here. A setting over the limit is not saved; when a percentage of the deposit grows
 * over it while trading, new trades of that bot are not opened and the user is told to change the size.
 * The same numbers are in trading-journal/src/lib/position-limits.ts (the cabinet's warning).
 */
export const POSITION_LIMITS: Readonly<Record<string, number>> = { cab: 5_000, nihilist: 10_000 };

/** Telegram / cabinet names: the owner sees her own short names, subscribers the public bot names. */
export const OWNER_NAME: Readonly<Record<string, string>> = { cab: "CAB", nihilist: "Нигилист" };
export const PUBLIC_NAME: Readonly<Record<string, string>> = { cab: "Crypto Alts Bullet", nihilist: "Nihilyst Crypto Trading" };

export type LimitBreach = { source: string; position: number; limit: number };

/** The position a margin gives at this leverage, when it is over the bot's limit; null when within it (or no limit). */
export function positionOverLimit(source: string, margin: number, leverage: number): LimitBreach | null {
  const limit = POSITION_LIMITS[source];
  if (limit === undefined || !(margin > 0) || !(leverage > 0)) return null;
  const position = margin * leverage;
  return position > limit * (1 + 1e-9) ? { source, position, limit } : null;
}

const money = (v: number) => Math.round(v).toLocaleString("ru-RU").replace(/ /g, " ");

/** One line for the settings form: why the size is not accepted. */
export function limitRefusal(b: LimitBreach, asset: string, names: Readonly<Record<string, string>> = PUBLIC_NAME): string {
  return `Позиция ${names[b.source] ?? b.source} при таком размере ≈ ${money(b.position)} ${asset} — больше лимита ${money(b.limit)} ${asset}. ` +
    `Уменьшите сумму или процент от депозита.`;
}

/** The Telegram warning when trading of a bot stops because the size has grown over its limit. */
export function limitPauseText(b: LimitBreach, asset: string, margin: number, leverage: number, names: Readonly<Record<string, string>>): string {
  const name = names[b.source] ?? b.source;
  return `${name}: торговля приостановлена — превышен лимит суммы позиции.\n` +
    `По вашему размеру сделки позиция ≈ ${money(b.position)} ${asset} (маржа ${money(margin)} × ${leverage}x), лимит ${money(b.limit)} ${asset}.\n` +
    `Новые сделки ${name} не открываются. Измените сумму или процент от депозита в настройках.`;
}
