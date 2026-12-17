/**
 * Pure calculations of the executor (no I/O): size, entry price cap, margin
 * top-up that puts liquidation beyond the stop, take price, results.
 */
import { decimalAt, type Contract } from "./bingx";

export type Side = "long" | "short";
export const posSide = (s: Side) => (s === "long" ? "LONG" : "SHORT") as "LONG" | "SHORT";
export const openSide = (s: Side) => (s === "long" ? "BUY" : "SELL");
export const closeSide = (s: Side) => (s === "long" ? "SELL" : "BUY");
const dir = (s: Side) => (s === "long" ? 1 : -1);

/** Max slippage of the entry (limit IOC at ask +0.5% / bid −0.5%). */
export const ENTRY_SLIPPAGE = 0.005;
/** Liquidation must stay at least this far beyond the stop (share of entry). */
export const LIQ_BUFFER = 0.005;
export const SIGNAL_TTL_MS = 10 * 60_000;

export type Sizing = { marginUsd: number; leverage: number };

export function entryQuantity(sz: Sizing, price: number, c: Contract): { qty: string; notional: number } | { error: string } {
  if (!(price > 0)) return { error: "no_price" };
  const qty = decimalAt((sz.marginUsd * sz.leverage) / price, c.quantityPrecision, "floor");
  const q = Number(qty);
  if (!(q > 0) || (c.minQty && q < c.minQty)) return { error: "below_min_quantity" };
  if (c.minNotional && q * price < c.minNotional) return { error: "below_min_notional" };
  return { qty, notional: q * price };
}

export function entryLimitPrice(side: Side, quote: { ask: number; bid: number }, c: Contract, ceiling?: number): string {
  if (side === "long") {
    const p = quote.ask * (1 + ENTRY_SLIPPAGE);
    return decimalAt(ceiling !== undefined ? Math.min(p, ceiling) : p, c.pricePrecision, ceiling !== undefined && p > ceiling ? "floor" : "ceil");
  }
  const p = quote.bid * (1 - ENTRY_SLIPPAGE);
  return decimalAt(ceiling !== undefined ? Math.max(p, ceiling) : p, c.pricePrecision, ceiling !== undefined && p < ceiling ? "ceil" : "floor");
}

/**
 * Owner 2026-12-11 (CAB BSB not opened: «цена ушла больше чем на 0,5%»): how far from the price at the signal the
 * entry may still fill — a tenth of the way to the stop, never less than 0.5 % and never more than 1.5 %
 * (stop −10 % → 1 %, −6 % → 0.6 %, −15 % → 1.5 %). The bot tries up to ENTRY_ATTEMPTS times with a fresh price
 * inside that limit instead of giving up after one missed IOC; above it the price has run away and the trade is
 * not opened — it would be bought at the top of the move with the stop where the source has it.
 */
export const ENTRY_ATTEMPTS = 3;
export function entryPriceLimit(side: Side, price: number, stop: number): { limit: number; pct: number } {
  const stopPct = Math.abs(price - stop) / price;
  const pct = Math.min(0.015, Math.max(ENTRY_SLIPPAGE, stopPct / 10));
  return { limit: side === "long" ? price * (1 + pct) : price * (1 - pct), pct };
}

/**
 * Owner 2026-11-16 (BR: the bot's stop fired, Nihilist's was 1 % away): stops and takes trigger on BingX's LAST
 * price (CONTRACT_PRICE) — the price CAB, Nihilist and Bitcoin MM follow their trades by — not the mark price.
 */
export const TRIGGER_PRICE = "CONTRACT_PRICE";
/** The source's stop on BingX's price step, rounded away from the price: never hit before the source's own stop. */
export function stopAt(side: Side, stop: number, c: Contract): string {
  return decimalAt(stop, c.pricePrecision, side === "long" ? "floor" : "ceil");
}

/** The stop must be on the loss side of the price. */
export function stopValid(side: Side, stop: number, price: number): boolean {
  return side === "long" ? stop < price : stop > price;
}

/**
 * Extra isolated margin so that liquidation is beyond the stop by the buffer.
 * Isolated linear contract: adding Δ moves liquidation by Δ / qty.
 * Returns "0.00" when nothing is needed.
 */
export function topUpAmount(p: {
  side: Side; qty: number; stop: number; liquidation: number | null; entry: number; minIncrease: number; pricePrecision: number;
}): string {
  if (p.liquidation === null) return "0.00";
  const buffer = Math.max(p.entry * LIQ_BUFFER, 10 ** -p.pricePrecision);
  const gap = p.side === "long" ? p.liquidation + buffer - p.stop : p.stop - (p.liquidation - buffer);
  if (gap <= 0) return "0.00";
  const required = gap * p.qty;
  return ((Math.ceil(Math.max(required, p.minIncrease) * 100 - 1e-9) + 1) / 100).toFixed(2);
}

/**
 * Owner 2026-11-25: how much of the ADDED margin can be taken back once the stop stands at or past the
 * bot's own entry. Never more than was added; liquidation must stay beyond the stop by TWICE the top-up
 * buffer (adding Δ moved liquidation by Δ / qty, taking it back moves it the other way) — the gap between
 * the two buffers keeps the next pass from topping it up again. Returns "0.00" when nothing can go back.
 */
export function releaseAmount(p: {
  side: Side; qty: number; stop: number; liquidation: number | null; entry: number; added: number; pricePrecision: number;
}): string {
  if (!(p.added > 0) || !(p.qty > 0)) return "0.00";
  let room = Number.POSITIVE_INFINITY;
  if (p.liquidation !== null) {
    const buffer = 2 * Math.max(p.entry * LIQ_BUFFER, 10 ** -p.pricePrecision);
    const gap = p.side === "long" ? p.stop - buffer - p.liquidation : p.liquidation - buffer - p.stop;
    room = gap > 0 ? gap * p.qty : 0;
  }
  const amount = Math.floor(Math.min(p.added, room) * 100 + 1e-9) / 100;
  return amount >= 0.01 ? amount.toFixed(2) : "0.00";
}

export function liquidationSafe(side: Side, liquidation: number | null, stop: number, entry: number): boolean {
  if (liquidation === null) return true; // BingX gives none = no liquidation risk on this size
  const buffer = entry * LIQ_BUFFER * 0.5; // after the top-up, accept half the planned buffer
  return side === "long" ? liquidation + buffer < stop : liquidation - buffer > stop;
}

export function takePrice(side: Side, entry: number, pct: number, c: Contract): string {
  return decimalAt(entry * (1 + dir(side) * pct / 100), c.pricePrecision, side === "long" ? "ceil" : "floor");
}

export function movePct(side: Side, entry: number, price: number): number {
  return ((price - entry) / entry) * 100 * dir(side);
}

export function pnl(side: Side, entry: number, exit: number, qty: number): number {
  return (exit - entry) * qty * dir(side);
}

/** Strategy → take % (null = follow the source: its stop and its close only). */
export type Strategy = { name: string; takePct: number | null; patterns: Set<string> | null };
const TAKES: Record<string, number | null> = { follow_cab: null, take5: 5, take8: 8, take10: 10 };
export function resolveStrategy(row: { strategy?: string | null; pattern_exit?: string | null; patterns?: string | null } | null): Strategy {
  const name = row?.strategy ?? "take5";
  if (name === "patterns") {
    const list = (row?.patterns ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    return { name, takePct: TAKES[row?.pattern_exit ?? "follow_cab"] ?? null, patterns: list.length ? new Set(list) : null };
  }
  return { name, takePct: name in TAKES ? TAKES[name]! : 5, patterns: null };
}
/** BTC always follows the source (its own ladder at the source). */
export function takeFor(strategy: Strategy, symbol: string): number | null {
  return /^BTC-?USDT$/.test(symbol) ? null : strategy.takePct;
}

/**
 * How the trading bot manages a Nihilist trade (owner 2026-11-03). Same ids
 * and rules as the Nihilist report «Стратегии торговли»
 * (crypto-nihilist analysis/strategy-sim.ts), so a variant chosen there is
 * traded exactly so here. "source" = Nihilist leads: its own stop moves and
 * closes by commands. Every other variant is managed by the trading bot on
 * the live price: be (stop to entry at +be%), take (whole rest at +take%, an
 * exchange order), partial (share at +at%, then stop to entry), trail (from
 * +act% the stop follows the peak at peak − gap p.p.); holding time as
 * Nihilist (from the signal's exitRules.maxHoldHours).
 */
export type Mgmt = {
  id: string; label: string; be: number | null; take: number | null;
  /** price (owner 2026-12-12, CAB Stealth): the partial is taken at this price; `at` is then derived from the entry. */
  partial: { at: number; share: number; price?: number | null } | null; trail: { act: number; gap: number } | null;
  /** The trailing starts only after the partial (CAB Stealth: the runner trails, the whole position does not). */
  trailAfterPartial?: boolean;
};
/** CAB's exit numbers from its signal (payload.exitRules), owner 2026-12-12. null = not sent / not usable. */
export type CabExit = {
  be: number | null; trailAct: number | null; trailGap: number | null; maxHoldH: number | null;
  /** Stealth: 50% (coreFraction) closed at this price, the rest to B.U. and its own trailing (runnerAct / runnerGap). */
  coreTakePrice: number | null; coreFraction: number | null; runnerAct: number | null; runnerGap: number | null;
};
export type CabRealExitPolicy = { mgmt: Mgmt; maxHoldH: number };
const mg = (id: string, label: string, p: Partial<Omit<Mgmt, "id" | "label">>): Mgmt =>
  ({ id, label, be: p.be ?? null, take: p.take ?? null, partial: p.partial ?? null, trail: p.trail ?? null });
export const CAB_REAL_MGMT_ID = "cab_real_partial_v1";
/**
 * REAL CAB policy (owner 2026-12-17): every pattern takes 50% at +10%; the rest is managed by CAB's own numbers from the
 * signal (break-even, trailing, holding time). Stealth keeps no break-even before the partial: the rest goes to
 * break-even at the partial and trails by CAB's runner numbers. Outside REAL a Stealth trade that follows CAB keeps
 * CAB's own plan (its share at its take price). The policy is stored in the trade's mgmt text (prefix CAB_REAL_V2), so
 * every later pass manages the trade by the numbers it opened with; older open trades keep their stored policy.
 */
export const CAB_REAL_V2 = "cab_real_v2";
const OWNER_PARTIAL = { at: 10, share: 0.5 } as const;
/** When a signal carries no usable exit numbers: CAB's rules as of 2026-12-12. */
const CAB_FALLBACK: Record<string, CabExit> = {
  impulse_buy: { be: 5, trailAct: 10, trailGap: 5, maxHoldH: 96, coreTakePrice: null, coreFraction: null, runnerAct: null, runnerGap: null },
  neon_support_bounce: { be: 10, trailAct: 20, trailGap: 10, maxHoldH: 96, coreTakePrice: null, coreFraction: null, runnerAct: null, runnerGap: null },
  liquidation_cascade: { be: 8, trailAct: 15, trailGap: 10, maxHoldH: 96, coreTakePrice: null, coreFraction: null, runnerAct: null, runnerGap: null },
  stealth_breakout: { be: null, trailAct: null, trailGap: null, maxHoldH: 168, coreTakePrice: null, coreFraction: null, runnerAct: 50, runnerGap: 30 },
};
const enc = (o: Record<string, number | null | undefined>) =>
  [CAB_REAL_V2, ...Object.entries(o).filter(([, v]) => v !== null && v !== undefined && Number.isFinite(v)).map(([k, v]) => `${k}=${v}`)].join(";");
const fmtN = (v: number) => (Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(6))));
function v2Label(m: { be: number | null; partial: Mgmt["partial"]; trail: Mgmt["trail"]; trailAfterPartial?: boolean }, holdH: number | null): string {
  const parts: string[] = [];
  if (m.partial) {
    parts.push(m.partial.price ? `${Math.round(m.partial.share * 100)}% по ${fmtN(m.partial.price)}` : `${Math.round(m.partial.share * 100)}% на +${fmtN(m.partial.at)}%`);
  }
  if (m.trailAfterPartial) parts.push("остаток в безубыток");
  else if (m.be !== null) parts.push(`безубыток +${fmtN(m.be)}%`);
  if (m.trail) parts.push(`${m.trailAfterPartial ? "остаток: " : ""}трейлинг с +${fmtN(m.trail.act)}% на ${fmtN(m.trail.gap)} п.п.`);
  if (holdH) parts.push(`${fmtN(holdH / 24)} дн.`);
  return parts.join(", ");
}
function decodeV2(id: string): Mgmt | null {
  if (!id.startsWith(CAB_REAL_V2 + ";")) return null;
  const kv = new Map(id.split(";").slice(1).map((x) => { const [k, v] = x.split("="); return [k!, Number(v)] as const; }));
  const g = (k: string) => (kv.has(k) && Number.isFinite(kv.get(k)!) ? kv.get(k)! : null);
  const ps = g("ps");
  const pp = g("pp");
  const pa = g("pa");
  const partial = ps && (pp || pa) ? { at: pa ?? 0, share: ps, price: pp } : null;
  const ta = g("ta");
  const tg = g("tg");
  const trail = ta && tg ? { act: ta, gap: tg } : null;
  const trailAfterPartial = g("tap") === 1;
  const be = g("be");
  return { id, label: v2Label({ be, partial, trail, trailAfterPartial }, g("h")), be, take: null, partial, trail, trailAfterPartial };
}
/**
 * Exit policy of a new CAB position; persisted through the existing mgmt / max_hold_h fields.
 * real = the REAL account (the owner's 50% at +10% for every pattern); otherwise only Stealth that follows CAB gets
 * CAB's own plan, every other trade is led by CAB's commands (null).
 */
export function cabRealExitPolicy(pattern: string | null, cab: CabExit | null = null, real = true): CabRealExitPolicy | null {
  if (!pattern || !Object.hasOwn(CAB_FALLBACK, pattern)) return null;
  const fb = CAB_FALLBACK[pattern]!;
  const holdH = cab?.maxHoldH ?? fb.maxHoldH ?? 96;
  if (pattern === "stealth_breakout") {
    const act = cab?.runnerAct ?? cab?.trailAct ?? fb.runnerAct!;
    const gap = cab?.runnerGap ?? cab?.trailGap ?? fb.runnerGap!;
    let id: string;
    if (real) id = enc({ pa: OWNER_PARTIAL.at, ps: OWNER_PARTIAL.share, ta: act, tg: gap, tap: 1, h: holdH });
    else if (cab?.coreTakePrice) id = enc({ pp: cab.coreTakePrice, ps: cab.coreFraction ?? 0.5, ta: act, tg: gap, tap: 1, h: holdH });
    else return null; // without CAB's take price the bot follows CAB's commands
    return { mgmt: decodeV2(id)!, maxHoldH: holdH };
  }
  if (!real) return null;
  const id = enc({
    be: cab?.be ?? fb.be, pa: OWNER_PARTIAL.at, ps: OWNER_PARTIAL.share,
    ta: cab?.trailAct ?? fb.trailAct, tg: cab?.trailGap ?? fb.trailGap, h: holdH,
  });
  return { mgmt: decodeV2(id)!, maxHoldH: holdH };
}
/** Older open REAL CAB trades (before 2026-12-12): their static rules. */
function cabRealExitPolicyV1(pattern: string | null): Mgmt | null {
  if (pattern === "impulse_buy") {
    return mg(CAB_REAL_MGMT_ID, "20% на +10%, остаток в безубыток, трейлинг с +20% на 20 п.п., 5 дней", {
      be: 10, partial: { at: 10, share: 0.2 }, trail: { act: 20, gap: 20 },
    });
  }
  if (pattern === "stealth_breakout" || pattern === "neon_support_bounce") {
    return mg(CAB_REAL_MGMT_ID, "20% на +10%, безубыток +10%, трейлинг с +20% на 10 п.п., 4 дня", {
      be: 10, partial: { at: 10, share: 0.2 }, trail: { act: 20, gap: 10 },
    });
  }
  return null;
}
/**
 * Owner 2026-12-09: the management of a trade by its stored mgmt id — the CAB REAL partial-fixation policy of its
 * pattern, else the Nihilist way. Every label / step must go through this (nihilistStrategy alone would call a
 * CAB REAL trade «Полностью как торгует Нигилист»).
 */
export function tradeMgmt(t: { mgmt: string | null; source: string; pattern: string | null }): Mgmt | null {
  if (t.mgmt?.startsWith(CAB_REAL_V2 + ";")) return t.source === "cab" ? decodeV2(t.mgmt) : null;
  if (t.mgmt === CAB_REAL_MGMT_ID) return t.source === "cab" ? cabRealExitPolicyV1(t.pattern) : null;
  return nihilistStrategy(t.mgmt);
}
/** The four ways the owner chose (2026-11-03). Ids match the Nihilist report. */
export function nihilistStrategies(): Mgmt[] {
  return [
    mg("source", "Полностью как торгует Нигилист", { be: 5, trail: { act: 15, gap: 10 } }),
    mg("take5", "Полный фикс на +5%", { take: 5 }),
    mg("take10", "Полный фикс на +10%", { take: 10 }),
    mg("take15", "Полный фикс на +15%", { take: 15 }),
  ];
}
export const nihilistStrategy = (id: string | null | undefined): Mgmt =>
  nihilistStrategies().find((m) => m.id === id) ?? nihilistStrategies()[0]!;

/** A trailing stop is moved only when it gains at least this much (p.p. of entry): no order churn. */
export const TRAIL_STEP_PCT = 0.5;

/** What the bot's own management wants now, from the peak and the current stop (pure). */
export function manageStep(p: {
  side: Side; entry: number; stop: number; peakPct: number; partialDone: boolean; beMoved: boolean; m: Mgmt;
}): { partial: boolean; stop: number | null; be: boolean } {
  const price = (pct: number) => p.entry * (1 + dir(p.side) * pct / 100);
  const tighter = (a: number, b: number) => (p.side === "long" ? b > a : b < a);
  let stop = p.stop;
  let be = p.beMoved;
  // Owner 2026-12-12: a partial at a price (CAB Stealth) is reached when the peak passes that price from this entry.
  const partialAt = p.m.partial ? (p.m.partial.price ? movePct(p.side, p.entry, p.m.partial.price) : p.m.partial.at) : Infinity;
  const partial = Boolean(p.m.partial && !p.partialDone && p.peakPct >= partialAt);
  if ((partial || (p.m.be !== null && p.peakPct >= p.m.be)) && !be) { be = true; if (tighter(stop, p.entry)) stop = p.entry; }
  const trailAllowed = !p.m.trailAfterPartial || p.partialDone || partial;
  if (p.m.trail && trailAllowed && p.peakPct >= p.m.trail.act) {
    const t = price(p.peakPct - p.m.trail.gap);
    if (tighter(stop, t) && Math.abs(movePct(p.side, p.entry, t) - movePct(p.side, p.entry, stop)) >= TRAIL_STEP_PCT) stop = t;
  }
  return { partial, stop: stop !== p.stop ? stop : null, be };
}
