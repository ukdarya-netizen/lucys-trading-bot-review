/** The owner's executor status page: accounts, open trades with live prices, source settings and sync state. */
import { pool } from "@workspace/db";
import { LEVERAGE } from "./accounts";
import { OWNER_NAME, POSITION_LIMITS, limitRefusal, positionOverLimit } from "./size-limits";
import { REASON_TEXT } from "./engine";
import { closeReasonText, isCancelReason } from "./texts";
import { ensureExecutorTables, getSourceSettings, saveSourceSettings, type SourceSettings } from "./store";
import { BTC_MAX_LEVERAGE, FAMILIES, getBtcMm } from "./btcmm";
import { nihilistStrategies, tradeMgmt } from "./plan";
import { getNihilistSettings } from "./nihilist-settings";
import { telegramOutboxStatus } from "./telegram";
import { S } from "./runtime-state";
import { type SyncSource, executorEnabled } from "./index";

export const SOURCE_NAME: Record<string, string> = { cab: "CAB", nihilist: "Нигилист", btc: "Bitcoin MM" };
/** Owner 2026-11-09: closes caused by a source's cancellation (see texts.ts isCancelReason) — not a win or a loss. */
export const CANCEL_SQL = `coalesce(close_reason LIKE 'cancel:%' OR close_reason LIKE 'cancel\\_sync:%'
  OR (close_reason LIKE 'source:%' AND substr(close_reason, 8) NOT IN ('stop_loss','expired','breakeven_stop','breakeven_close','trailing_stop','profit','core_exit','close','')
    AND close_reason NOT LIKE 'source:stop\\_loss:%'), false)`;
export const STATUS_TEXT: Record<string, string> = {
  opening: "открывается", open: "открыта", closing: "закрывается", closed: "закрыта",
  skipped: "не открыта", failed: "не открыта (ошибка)", unknown: "сверяется с биржей",
};

export const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
export const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

function tradeView(t: any) {
  const reasonKey = t.status === "closed" ? t.close_reason : t.reason;
  const reasonText = reasonKey ? (t.status === "closed" ? closeReasonText(reasonKey, t.source) : REASON_TEXT[reasonKey] ?? reasonKey) : null;
  const sentAt = t.entry_sent_at ? new Date(t.entry_sent_at).getTime() : null;
  return {
    id: t.id, accountId: t.account_id, source: t.source, sourceName: SOURCE_NAME[t.source] ?? t.source, sourceSignalId: t.source_signal_id,
    symbol: t.symbol, side: t.side, pattern: t.pattern, env: t.env, status: t.status, statusText: STATUS_TEXT[t.status] ?? t.status,
    reason: reasonKey ?? null, reasonText, takePct: n(t.take_pct), cancelled: t.status === "closed" && isCancelReason(t.close_reason),
    leverage: n(t.leverage) ?? 10, mgmt: t.mgmt ?? null, mgmtLabel: t.mgmt ? tradeMgmt(t)?.label ?? null : null, peakPct: n(t.peak_pct),
    signalAt: iso(t.signal_at), receivedAt: iso(t.received_at), entrySentAt: iso(t.entry_sent_at), openedAt: iso(t.opened_at), closedAt: iso(t.closed_at),
    entryDelaySec: sentAt ? Math.round((sentAt - new Date(t.received_at).getTime()) / 100) / 10 : null,
    qty: n(t.qty), entryPrice: n(t.entry_price), stopPrice: n(t.stop_price), takePrice: n(t.take_price),
    liquidationPrice: n(t.liquidation_price), margin: n(t.margin), marginAdded: n(t.margin_added) ?? 0,
    exitPrice: n(t.exit_price), pnl: n(t.pnl), pnlPct: n(t.pnl_pct),
    price: null as number | null, unrealized: null as number | null, unrealizedPct: null as number | null,
  };
}
async function live(openRows: any[]): Promise<NonNullable<typeof S.liveCache>> {
  if (S.liveCache && Date.now() - S.liveCache.at < 10_000) return S.liveCache;
  const prices = new Map<string, number>();
  const balances = new Map<string, { equity: number; available: number } | null>();
  if (S.executor) {
    const rts = [...S.executor.runtimes.values()];
    const symbols = [...new Set(openRows.map((t) => `${t.account_id}|${t.symbol}`))];
    await Promise.allSettled([
      ...rts.map(async (rt) => { balances.set(rt.acct.id, await rt.ex.balance("normal").catch(() => null)); }),
      ...symbols.map(async (k) => {
        const [acct, symbol] = k.split("|") as [string, string];
        const rt = S.executor!.runtimes.get(acct) ?? rts[0];
        if (!rt || prices.has(symbol)) return;
        const q = await rt.ex.ticker(symbol, "normal").catch(() => null);
        if (q && q.last > 0) prices.set(symbol, q.last);
      }),
    ]);
  }
  S.liveCache = { at: Date.now(), prices, balances };
  return S.liveCache;
}

/**
 * Owner view for the journal: accounts with balance, open trades with the live
 * price and floating result, closed trades, signals that were not opened (with
 * the reason), totals by source and side (longs and shorts apart), sync state.
 */
export async function executorStatus(): Promise<unknown> {
  await ensureExecutorTables();
  const [openQ, closedQ, skippedQ, totalsQ, skipTotalsQ] = await Promise.all([
    pool.query("SELECT * FROM ex_trades WHERE status IN ('opening','open','closing','unknown') ORDER BY id DESC"),
    pool.query("SELECT * FROM ex_trades WHERE status = 'closed' ORDER BY closed_at DESC NULLS LAST, id DESC LIMIT 500"),
    pool.query("SELECT * FROM ex_trades WHERE status IN ('skipped','failed') ORDER BY id DESC LIMIT 300"),
    // Owner 2026-11-16 («за какой период — неясно»): by day (Samara time) too, so the page counts any period.
    pool.query(`SELECT account_id, source, side, to_char(closed_at AT TIME ZONE 'Europe/Samara', 'YYYY-MM-DD') AS day, count(*)::int AS closed,
                       count(*) FILTER (WHERE pnl > 0 AND NOT ${CANCEL_SQL})::int AS wins, count(*) FILTER (WHERE pnl < 0 AND NOT ${CANCEL_SQL})::int AS losses,
                       count(*) FILTER (WHERE ${CANCEL_SQL})::int AS cancelled,
                       coalesce(sum(pnl) FILTER (WHERE ${CANCEL_SQL}), 0)::float8 AS cancelled_pnl,
                       count(*) FILTER (WHERE close_reason = 'liquidation')::int AS liquidations,
                       coalesce(sum(pnl), 0)::float8 AS pnl
                FROM ex_trades WHERE status = 'closed' GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`),
    pool.query(`SELECT source, reason, count(*)::int AS n FROM ex_trades WHERE status IN ('skipped','failed') GROUP BY 1, 2 ORDER BY 3 DESC`),
  ]);
  const lv = await live(openQ.rows);
  const open = openQ.rows.map((t) => {
    const v = tradeView(t);
    const price = lv.prices.get(t.symbol) ?? null;
    if (price !== null && v.entryPrice && v.qty) {
      v.price = price;
      v.unrealized = (price - v.entryPrice) * v.qty * (v.side === "long" ? 1 : -1);
      v.unrealizedPct = ((price - v.entryPrice) / v.entryPrice) * 100 * (v.side === "long" ? 1 : -1);
    }
    return v;
  });
  return {
    enabled: executorEnabled(),
    asOf: new Date().toISOString(),
    // Whether signals actually arrive (owner 2026-11-03: sending is switched in CAB / Nihilist themselves).
    inbox: await inboxBySource(),
    telegram: await telegramOutboxStatus().catch(() => null),
    cab: { settings: await getSourceSettings("cab") },
    nihilist: { settings: await getSourceSettings("nihilist"), sideSettings: await getNihilistSettings("owner"),
      strategies: nihilistStrategies().map(({ id, label }) => ({ id, label })) },
    // Bitcoin MM (owner 2026-11-14): on/off for subscribers in `settings`; the owner's trading settings in `mm`.
    btc: { settings: await getSourceSettings("btc"), mm: await getBtcMm("owner"), maxLeverage: BTC_MAX_LEVERAGE,
      families: FAMILIES.map(({ id, label, signalLeverage, maxStopPct }) => ({ id, label, signalLeverage, maxStopPct })) },
    accounts: S.executor ? [...S.executor.runtimes.values()].map((r) => ({
      id: r.acct.id, label: r.acct.label, env: r.acct.env, strategy: r.acct.strategy.name, takePct: r.acct.strategy.takePct,
      paper: Boolean(r.acct.paper), sources: [...r.acct.sources],
      balance: lv.balances.get(r.acct.id) ?? null,
    })) : [],
    sync: Object.fromEntries(Object.entries(S.syncState).map(([k, v]) => [k, { at: v.at ? new Date(v.at).toISOString() : null, ok: v.ok, error: v.error }])),
    open,
    closed: closedQ.rows.map(tradeView),
    skipped: skippedQ.rows.map(tradeView),
    totals: totalsQ.rows.map((r) => ({ accountId: r.account_id, source: r.source, sourceName: SOURCE_NAME[r.source] ?? r.source, side: r.side, day: r.day as string | null,
      closed: r.closed, wins: r.wins, losses: r.losses, liquidations: r.liquidations, pnl: Number(r.pnl),
      cancelled: r.cancelled, cancelledPnl: Number(r.cancelled_pnl) })),
    skippedTotals: skipTotalsQ.rows.map((r) => ({ source: r.source, sourceName: SOURCE_NAME[r.source] ?? r.source, reason: r.reason,
      reasonText: REASON_TEXT[r.reason] ?? r.reason, n: r.n })),
  };
}

/** One trade's events in order (what was sent to the exchange, fills, stop moves, top-ups, close). */
export async function executorTradeEvents(id: number): Promise<unknown> {
  await ensureExecutorTables();
  const [t, ev] = await Promise.all([
    pool.query("SELECT * FROM ex_trades WHERE id = $1", [id]),
    pool.query("SELECT id, kind, detail, created_at FROM ex_events WHERE trade_id = $1 ORDER BY id", [id]),
  ]);
  if (!t.rowCount) return null;
  return { trade: tradeView(t.rows[0]), events: ev.rows.map((e) => ({ id: e.id, kind: e.kind, detail: e.detail, at: iso(e.created_at) })) };
}

/** Owner saves one source's trading settings (CAB or Nihilist); returns the error code when the input is wrong. */
/** Owner 2026-12-11: equity and money of the owner's account that trades this bot (null when BingX does not answer). */
export async function ownerBotEquity(source: string): Promise<{ equity: number | null; asset: string }> {
  const rt = S.executor ? [...S.executor.runtimes.values()].find((r) => r.acct.subscriberId === null && r.acct.sources.has(source)) : undefined;
  const equity = rt ? (await rt.ex.balance("normal").catch(() => null))?.equity ?? null : null;
  return { equity, asset: rt?.acct.env === "vst" ? "VST" : "USDT" };
}

export async function saveSourceSettingsFrom(source: SyncSource, b: any): Promise<{ ok: true; settings: SourceSettings } | { ok: false; code: string; message?: string }> {
  if (!b || typeof b !== "object") return { ok: false, code: "invalid_payload" };
  const cur = await getSourceSettings(source);
  const next: SourceSettings = { ...cur };
  if (b.enabled !== undefined) { if (typeof b.enabled !== "boolean") return { ok: false, code: "invalid_enabled" }; next.enabled = b.enabled; }
  if (b.subscribers !== undefined) { if (typeof b.subscribers !== "boolean") return { ok: false, code: "invalid_subscribers" }; next.subscribers = b.subscribers; }
  if (b.strategy !== undefined && source === "nihilist") {
    if (!nihilistStrategies().some((m) => m.id === b.strategy)) return { ok: false, code: "invalid_strategy" };
    next.strategy = b.strategy;
  }
  if (b.allocationMode !== undefined || b.allocationValue !== undefined) {
    const mode = b.allocationMode ?? cur.allocationMode;
    const value = Number(b.allocationValue ?? cur.allocationValue);
    if (mode !== "percent" && mode !== "amount") return { ok: false, code: "invalid_allocation_mode" };
    if (!Number.isFinite(value) || value <= 0 || (mode === "percent" && value > 100)) return { ok: false, code: "invalid_allocation_value" };
    next.allocationMode = mode; next.allocationValue = value;
    // Owner 2026-12-06: the position limit (CAB 5 000, Nihilist 10 000). An amount is checked as is; a percentage
    // with the balance of the owner's account that trades this bot (when BingX answers — the entry checks it again).
    const changed = mode !== cur.allocationMode || value !== cur.allocationValue;
    if (changed && POSITION_LIMITS[source] !== undefined) {
      const rt = S.executor ? [...S.executor.runtimes.values()].find((r) => r.acct.subscriberId === null && r.acct.sources.has(source)) : undefined;
      const equity = mode === "amount" ? null : rt ? (await rt.ex.balance("normal").catch(() => null))?.equity ?? null : null;
      const margin = mode === "amount" ? value : equity !== null ? (equity * value) / 100 : null;
      const breach = margin !== null ? positionOverLimit(source, margin, LEVERAGE) : null;
      if (breach) return { ok: false, code: "size_limit", message: limitRefusal(breach, rt?.acct.env === "vst" ? "VST" : "USDT", OWNER_NAME) };
    }
  }
  return { ok: true, settings: await saveSourceSettings(next) };
}


/** Last signal received from each source and how many in 24 hours (ex_inbox). */
export async function inboxBySource(): Promise<Record<SyncSource, { lastAt: string | null; last24h: number }>> {
  const out = { cab: { lastAt: null as string | null, last24h: 0 }, nihilist: { lastAt: null as string | null, last24h: 0 }, btc: { lastAt: null as string | null, last24h: 0 } };
  const r = await pool.query(
    `SELECT CASE WHEN source_signal_id LIKE 'nh-%' THEN 'nihilist' WHEN source_signal_id LIKE 'btc-%' THEN 'btc' ELSE 'cab' END AS src,
            max(received_at) AS last_at, count(*) FILTER (WHERE received_at > now() - interval '24 hours')::int AS n
     FROM ex_inbox WHERE kind = 'signal' GROUP BY 1`);
  for (const row of r.rows as any[]) out[row.src as SyncSource] = { lastAt: row.last_at ? new Date(row.last_at).toISOString() : null, last24h: row.n };
  return out;
}
