/**
 * Executor start (owner 2026-11-02 rewrite). On with EXECUTOR_V2=1; the old
 * VST/PAPER workers are then not started. Reconciles every 20 s, polls the
 * position sync of each source (CAB, Nihilist, Bitcoin MM) every 60 s while it has an
 * open trade there, reloads accounts every minute.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { pool } from "@workspace/db";
import { createBingX, exSymbol } from "./bingx";
import { LEVERAGE, loadAccounts } from "./accounts";
import { OWNER_NAME, POSITION_LIMITS, limitRefusal, positionOverLimit } from "./size-limits";
import { createPaperFetch } from "./paper";
import { accountEntryAllowed } from "./trading-controls";

/** One simulated exchange for the PAPER account (its state lives in ex_paper_state). */
let paperFetch: ReturnType<typeof createPaperFetch> | null = null;
import { REASON_TEXT, createExecutor, type Executor } from "./engine";
import { closeReasonText, isCancelReason } from "./texts";
import { createIntakeHandler, getIntakeHealthSnapshot } from "./intake";
import { ensureExecutorTables, getSourceSettings, saveSourceSettings, type SourceSettings } from "./store";
import { BTC_MAX_LEVERAGE, FAMILIES, getBtcMm } from "./btcmm";
import { nihilistStrategies, tradeMgmt } from "./plan";
import { getNihilistSettings } from "./nihilist-settings";
import { missingSourceSignals, sourceActionKind, type SourceSyncStatus } from "./source-state";
import { pumpTelegram, telegramOutboxStatus, telegramSender } from "./telegram";
import { getSecurityHealth } from "../lib/security-monitor";
import { send as sendSubscriberTelegram } from "../lib/subscriber-bot";

export const executorEnabled = () => process.env.EXECUTOR_V2 === "1";
const CAB_SYNC_URL = "https://crypto-alt-bullet.replit.app/api/trading/position-sync";

let executor: Executor | null = null;
let syncState: Record<string, { at: number | null; ok: boolean | null; error: string | null }> = {};
// Bot Health (owner 2026-11-03): when the executor started and how the last reconcile pass went.
const serviceLoadedAt = Date.now();
let startedAt: number | null = null;
const lastReconcile: { at: number | null; ms: number | null; ok: boolean | null; error: string | null; accounts: Array<{ id: string; label: string; ok: boolean; error: string | null }> } = { at: null, ms: null, ok: null, error: null, accounts: [] };
const missingBotPositionSince = new Map<number, number>();
const healthDbReadErrors: number[] = [];
let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;

export function executorRequestHandler(req: IncomingMessage, res: ServerResponse): void {
  if (!handler) { res.writeHead(503, { "content-type": "application/json" }); res.end('{"error":{"code":"executor_not_started"}}'); return; }
  void handler(req, res);
}

export type SourceState = { sourceSignalId: string; action: string; stop: number | null; status?: string | null; cancelReason?: string | null };
export type SyncSource = "cab" | "nihilist" | "btc";
export const SYNC_SOURCES: SyncSource[] = ["cab", "nihilist", "btc"];

/** Where each source's position sync lives and its token. Nihilist's address: NIHILIST_POSITION_SYNC_URL. */
/** CAB's address (from its position sync URL), for its strategy report. */
export function cabOrigin(): string {
  const url = process.env.CAB_POSITION_SYNC_URL?.trim() || CAB_SYNC_URL;
  try { return new URL(url).origin; } catch { return new URL(CAB_SYNC_URL).origin; }
}

function syncTarget(source: SyncSource): { url: string; token: string } | null {
  const token = (source === "cab" ? process.env.TRADING_INGEST_TOKEN : source === "btc" ? process.env.BTC_TRADING_TOKEN : process.env.NIHILIST_TRADING_TOKEN)?.trim();
  // Bitcoin MM (owner 2026-11-14): BTC_POSITION_SYNC_URL — https://<its site>/api/trading/position-sync.
  const url = source === "cab" ? process.env.CAB_POSITION_SYNC_URL?.trim() || CAB_SYNC_URL
    : source === "btc" ? process.env.BTC_POSITION_SYNC_URL?.trim() : process.env.NIHILIST_POSITION_SYNC_URL?.trim();
  return token && url ? { url, token } : null;
}

/**
 * A source's position sync → what it holds / closed and its current stop.
 * CAB (longs only) may carry a separate trailing level: the higher stop wins.
 * Nihilist (long and short) sends its one current stop. Pages start after
 * `afterId` (the oldest open trade's id − 1), so old closed signals are not re-read.
 * Throws when the source does not answer: then nothing is closed by the sync.
 */
export async function readSourceSync(source: SyncSource, afterId = 0, fetchImpl: typeof fetch = fetch): Promise<SourceState[]> {
  const target = syncTarget(source);
  if (!target) return [];
  const out: SourceState[] = [];
  let after: number | null = afterId;
  for (let page = 0; page < 50 && after !== null; page++) {
    const url = new URL(target.url);
    if (after) url.searchParams.set("afterId", String(after));
    const res = await fetchImpl(url, { headers: { "x-trading-token": target.token, accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${source} position sync: HTTP ${res.status}`);
    const body = await res.json() as { positions?: any[]; nextAfterId?: number | null };
    for (const p of body.positions ?? []) {
      let stop: number | null;
      if (source === "cab") {
        const stops = [Number(p.sourceStopLossPrice), Number(p.sourceTrailingStopLevel)].filter((v) => Number.isFinite(v) && v > 0);
        stop = stops.length ? Math.max(...stops) : null;
      } else {
        const v = Number(p.sourceStopLossPrice);
        stop = Number.isFinite(v) && v > 0 ? v : null;
      }
      // The source's own status (CAB: cancelled / reclassified come as action "review").
      out.push({
        sourceSignalId: String(p.sourceSignalId),
        action: String(p.sourceAction),
        ...(typeof p.sourceStatus === "string" ? { status: p.sourceStatus } : {}),
        ...(typeof p.sourceCancelReason === "string" ? { cancelReason: p.sourceCancelReason } : {}),
        stop,
      });
    }
    after = body.nextAfterId ?? null;
  }
  return out;
}

const SIGNAL_NUM = /-(\d+)$/;
export async function syncSource(
  ex: Executor,
  source: SyncSource,
  options: {
    read?: typeof readSourceSync;
    status?: Record<SyncSource, SourceSyncStatus>;
    now?: () => number;
  } = {},
): Promise<number> {
  const read = options.read ?? readSourceSync;
  const status = options.status ?? syncState as Record<SyncSource, SourceSyncStatus>;
  const now = options.now ?? Date.now;
  status[source] = { at: now(), ok: false, error: "source position sync in progress" };
  try {
    // Only while there is an active trade of this source; start just before the oldest one.
    const r = await pool.query<{ source_signal_id: string }>(
      "SELECT source_signal_id FROM ex_trades WHERE source = $1 AND status IN ('opening', 'open', 'closing', 'unknown') ORDER BY id", [source]);
    if (!r.rowCount) {
      status[source] = { at: now(), ok: true, error: null };
      return 0;
    }
    const nums = r.rows.map((x) => Number(SIGNAL_NUM.exec(x.source_signal_id)?.[1])).filter((n) => Number.isSafeInteger(n) && n > 0);
    const after = nums.length ? Math.max(0, Math.min(...nums) - 1) : 0;
    const states = await read(source, after);
    await ex.onSourceState(states);
    const missing = missingSourceSignals(r.rows.map((row) => row.source_signal_id), states.map((state) => state.sourceSignalId));
    if (missing.length) throw new Error(`${source} position sync omitted ${missing.length} active signal(s)`);
    if (states.some((state) => sourceActionKind(state.action, state.status) === "review")) {
      throw new Error(`${source} has a cancellation/reclassification requiring review`);
    }
    if (states.some((state) => sourceActionKind(state.action, state.status) === "unknown")) {
      throw new Error(`${source} position sync returned an unrecognized action`);
    }
    const cancelledIds = states
      .filter((state) => sourceActionKind(state.action, state.status) === "close")
      .map((state) => state.sourceSignalId);
    if (cancelledIds.length) {
      const unresolved = await pool.query<{ source_signal_id: string; status: string }>(
        `SELECT source_signal_id, status FROM ex_trades
         WHERE source = $1 AND source_signal_id = ANY($2::text[])
           AND status IN ('opening', 'open', 'closing', 'unknown')
         ORDER BY id`,
        [source, cancelledIds],
      );
      if (unresolved.rowCount) {
        const ids = [...new Set(unresolved.rows.map((row) => row.source_signal_id))].join(", ");
        throw new Error(`${source} cancellation remains unresolved for ${ids}`);
      }
    }
    status[source] = { at: now(), ok: true, error: null };
    return states.length;
  } catch (e) {
    status[source] = {
      at: now(),
      ok: false,
      error: e instanceof Error ? e.message.slice(0, 160) : String(e).slice(0, 160),
    };
    throw e;
  }
}

export async function startExecutor(log: (msg: string, extra?: unknown) => void): Promise<void> {
  if (executor) return;
  await ensureExecutorTables();
  executor = createExecutor({
    loadAccounts,
    entryAllowed: accountEntryAllowed,
    bingx: (a) => (a.paper
      ? createBingX({ env: "vst", key: a.key, secret: a.secret, host: "https://paper.local", fetchImpl: (paperFetch ??= createPaperFetch()) })
      : createBingX({ env: a.env, key: a.key, secret: a.secret })),
    send: telegramSender,
    // Owner 2026-12-06: a subscriber's own Telegram (the subscriber bot), e.g. the position-limit warning.
    notifyAccount: async (a, text) => {
      if (a.subscriberId === null) return;
      const r = await pool.query("SELECT telegram_chat_id FROM subscribers WHERE id = $1", [a.subscriberId]);
      const chat = r.rows[0]?.telegram_chat_id ?? null;
      if (!chat) return;
      const sent = await sendSubscriberTelegram(chat, text);
      if (!sent) log("executor: subscriber Telegram notice was not accepted", { subscriberId: a.subscriberId });
    },
    sourceSyncStatus: (source) => syncState[source],
    log,
  });
  handler = createIntakeHandler(executor, { log });
  void pumpTelegram().catch((e) => log("executor: telegram outbox", e)); // what waited before a restart
  const accounts = await executor.refreshAccounts();
  log(`executor: started, accounts: ${accounts.map((r) => r.acct.id).join(", ") || "none"}`);
  startedAt = Date.now();
  const ex = executor;
  let reconciling = false;
  const reconcile = async () => {
    if (reconciling) return;
    reconciling = true;
    const t0 = Date.now();
    try {
      const accounts = await ex.reconcileAll();
      Object.assign(lastReconcile, { at: Date.now(), ms: Date.now() - t0, ok: true, error: null, accounts });
    } catch (e) {
      Object.assign(lastReconcile, { at: Date.now(), ms: Date.now() - t0, ok: false, error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      log("executor: reconcile pass failed", e);
    } finally { reconciling = false; }
  };
  void reconcile();
  setInterval(() => void reconcile(), 20_000).unref?.();
  const lastSync: Record<SyncSource, { at: number | null; ok: boolean | null; error: string | null }> = {
    cab: { at: null, ok: null, error: null }, nihilist: { at: null, ok: null, error: null }, btc: { at: null, ok: null, error: null },
  };
  syncState = lastSync;
  setInterval(() => {
    for (const source of SYNC_SOURCES) {
      void syncSource(ex, source)
        .catch((e) => {
          log(`executor: ${source} sync failed`, e);
        });
    }
  }, 60_000).unref?.();
}

const SOURCE_NAME: Record<string, string> = { cab: "CAB", nihilist: "Нигилист", btc: "Bitcoin MM" };
/** Owner 2026-11-09: closes caused by a source's cancellation (see texts.ts isCancelReason) — not a win or a loss. */
const CANCEL_SQL = `coalesce(close_reason LIKE 'cancel:%' OR close_reason LIKE 'cancel\\_sync:%'
  OR (close_reason LIKE 'source:%' AND substr(close_reason, 8) NOT IN ('stop_loss','expired','breakeven_stop','breakeven_close','trailing_stop','profit','core_exit','close','')
    AND close_reason NOT LIKE 'source:stop\\_loss:%'), false)`;
const STATUS_TEXT: Record<string, string> = {
  opening: "открывается", open: "открыта", closing: "закрывается", closed: "закрыта",
  skipped: "не открыта", failed: "не открыта (ошибка)", unknown: "сверяется с биржей",
};
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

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

// Live prices and balances for the page: at most one exchange round per 10 s.
let liveCache: { at: number; prices: Map<string, number>; balances: Map<string, { equity: number; available: number } | null> } | null = null;
async function live(openRows: any[]): Promise<NonNullable<typeof liveCache>> {
  if (liveCache && Date.now() - liveCache.at < 10_000) return liveCache;
  const prices = new Map<string, number>();
  const balances = new Map<string, { equity: number; available: number } | null>();
  if (executor) {
    const rts = [...executor.runtimes.values()];
    const symbols = [...new Set(openRows.map((t) => `${t.account_id}|${t.symbol}`))];
    await Promise.allSettled([
      ...rts.map(async (rt) => { balances.set(rt.acct.id, await rt.ex.balance("normal").catch(() => null)); }),
      ...symbols.map(async (k) => {
        const [acct, symbol] = k.split("|") as [string, string];
        const rt = executor!.runtimes.get(acct) ?? rts[0];
        if (!rt || prices.has(symbol)) return;
        const q = await rt.ex.ticker(symbol, "normal").catch(() => null);
        if (q && q.last > 0) prices.set(symbol, q.last);
      }),
    ]);
  }
  liveCache = { at: Date.now(), prices, balances };
  return liveCache;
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
    accounts: executor ? [...executor.runtimes.values()].map((r) => ({
      id: r.acct.id, label: r.acct.label, env: r.acct.env, strategy: r.acct.strategy.name, takePct: r.acct.strategy.takePct,
      paper: Boolean(r.acct.paper), sources: [...r.acct.sources],
      balance: lv.balances.get(r.acct.id) ?? null,
    })) : [],
    sync: Object.fromEntries(Object.entries(syncState).map(([k, v]) => [k, { at: v.at ? new Date(v.at).toISOString() : null, ok: v.ok, error: v.error }])),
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
  const rt = executor ? [...executor.runtimes.values()].find((r) => r.acct.subscriberId === null && r.acct.sources.has(source)) : undefined;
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
      const rt = executor ? [...executor.runtimes.values()].find((r) => r.acct.subscriberId === null && r.acct.sources.has(source)) : undefined;
      const equity = mode === "amount" ? null : rt ? (await rt.ex.balance("normal").catch(() => null))?.equity ?? null : null;
      const margin = mode === "amount" ? value : equity !== null ? (equity * value) / 100 : null;
      const breach = margin !== null ? positionOverLimit(source, margin, LEVERAGE) : null;
      if (breach) return { ok: false, code: "size_limit", message: limitRefusal(breach, rt?.acct.env === "vst" ? "VST" : "USDT", OWNER_NAME) };
    }
  }
  return { ok: true, settings: await saveSourceSettings(next) };
}

export const saveNihilistSettings = (b: any) => saveSourceSettingsFrom("nihilist", b);

/** Last signal received from each source and how many in 24 hours (ex_inbox). */
async function inboxBySource(): Promise<Record<SyncSource, { lastAt: string | null; last24h: number }>> {
  const out = { cab: { lastAt: null as string | null, last24h: 0 }, nihilist: { lastAt: null as string | null, last24h: 0 }, btc: { lastAt: null as string | null, last24h: 0 } };
  const r = await pool.query(
    `SELECT CASE WHEN source_signal_id LIKE 'nh-%' THEN 'nihilist' WHEN source_signal_id LIKE 'btc-%' THEN 'btc' ELSE 'cab' END AS src,
            max(received_at) AS last_at, count(*) FILTER (WHERE received_at > now() - interval '24 hours')::int AS n
     FROM ex_inbox WHERE kind = 'signal' GROUP BY 1`);
  for (const row of r.rows as any[]) out[row.src as SyncSource] = { lastAt: row.last_at ? new Date(row.last_at).toISOString() : null, last24h: row.n };
  return out;
}

const ERROR_TEXT: Record<string, string> = {
  entry_error: "настройка позиции прервалась после входа",
  reconcile_error: "ошибка сверки с биржей",
  take_error: "биржа не приняла тейк",
  command_failed: "команда источника не выполнена",
};

type CheckLevel = "ok" | "warn" | "crit";
type HealthCheck = { id: string; title: string; level: CheckLevel; summary: string; details: string[]; missingData?: string[] };

async function healthRead(label: string, sql: string, values: unknown[] = [], missing?: Set<string>): Promise<any[]> {
  try {
    return (await pool.query(sql, values)).rows as any[];
  } catch {
    const now = Date.now();
    healthDbReadErrors.push(now);
    while (healthDbReadErrors.length && healthDbReadErrors[0]! < now - 24 * 60 * 60_000) healthDbReadErrors.shift();
    missing?.add(label);
    return [];
  }
}

/**
 * Read-only owner health snapshot. This endpoint intentionally does not ensure/create tables:
 * absent data is reported instead of changing the database schema.
 */
export async function executorHealth(): Promise<unknown> {
  const now = Date.now();
  const missingData = new Set<string>();
  const read = (label: string, sql: string, values: unknown[] = []) =>
    healthRead(label, sql, values, missingData);
  const dbStarted = performance.now();
  let dbPing: { ms: number; ok: boolean } = { ms: 0, ok: false };
  const dbPingPromise = pool.query("SELECT 1").then(() => {
    dbPing = { ms: performance.now() - dbStarted, ok: true };
  }).catch(() => {
    dbPing = { ms: performance.now() - dbStarted, ok: false };
    missingData.add("Проверка ping базы данных завершилась ошибкой.");
    healthDbReadErrors.push(now);
    while (healthDbReadErrors.length && healthDbReadErrors[0]! < now - 24 * 60 * 60_000) healthDbReadErrors.shift();
  });

  const [
    stuckRows, unannouncedRows, errorRows, failedRows, activeRows, signalOutcomeRows,
    signalRejectRows, commandRows, subscriberRows, telegramRows, telegramErrorRows, strategyPassRows,
    latestCommandRows,
  ] = await Promise.all([
    read("Сделки с зависшим исполнением", `SELECT id, account_id, source, symbol, side, status, received_at, updated_at FROM ex_trades
      WHERE (status IN ('opening','unknown') AND received_at < now() - interval '2 minutes')
         OR (status = 'closing' AND updated_at < now() - interval '3 minutes') ORDER BY id`),
    read("Открытые сделки без события открытия", `SELECT t.id, t.account_id, t.source, t.symbol, t.side, t.opened_at FROM ex_trades t
      WHERE t.status = 'open' AND t.opened_at < now() - interval '2 minutes'
        AND NOT EXISTS (SELECT 1 FROM ex_events e WHERE e.trade_id = t.id AND e.kind = 'opened') ORDER BY t.id`),
    read("События ошибок за сутки", `SELECT kind, count(*)::int AS n, max(created_at) AS last_at,
          (array_agg(symbol ORDER BY id DESC))[1] AS last_symbol,
          (array_agg(detail->>'message' ORDER BY id DESC))[1] AS last_message
      FROM ex_events WHERE created_at > now() - interval '24 hours' AND kind = ANY($1::text[])
      GROUP BY kind ORDER BY 2 DESC`, [Object.keys(ERROR_TEXT)]),
    read("Неудачные сделки за сутки", `SELECT source, reason, count(*)::int AS n FROM ex_trades
      WHERE status IN ('failed','skipped') AND received_at > now() - interval '24 hours'
      GROUP BY source, reason ORDER BY 3 DESC`),
    read("Активные сделки бота", `SELECT id, account_id, source, symbol, side, status, entry_price, stop_price,
          liquidation_price, updated_at, opened_at
      FROM ex_trades WHERE status IN ('opening','open','closing','unknown') ORDER BY id`),
    read("Результаты сигналов за сутки", `SELECT
          CASE WHEN i.source_signal_id LIKE 'nh-%' THEN 'nihilist'
               WHEN i.source_signal_id LIKE 'btc-%' THEN 'btc' ELSE 'cab' END AS source,
          i.source_signal_id, max(i.received_at) AS received_at,
          count(t.id)::int AS trade_count,
          count(t.id) FILTER (WHERE t.status IN ('failed','skipped'))::int AS rejected_count
      FROM ex_inbox i LEFT JOIN ex_trades t ON t.source_signal_id = i.source_signal_id
      WHERE i.kind = 'signal' AND i.received_at > now() - interval '24 hours'
      GROUP BY 1, 2 ORDER BY max(i.received_at) DESC LIMIT 1000`),
    read("Причины отклонённых сигналов", `SELECT source, coalesce(reason, 'unknown') AS reason, count(*)::int AS n
      FROM ex_trades WHERE status IN ('failed','skipped') AND received_at > now() - interval '24 hours'
      GROUP BY source, reason ORDER BY 3 DESC`),
    read("Команды источников за сутки", `SELECT
          i.body->>'commandId' AS command_id, i.body->>'type' AS command_type,
          i.body->>'closeFractionOfInitial' AS close_fraction,
          CASE WHEN i.source_signal_id LIKE 'nh-%' THEN 'nihilist'
               WHEN i.source_signal_id LIKE 'btc-%' THEN 'btc' ELSE 'cab' END AS source,
          i.source_signal_id, i.received_at,
          count(DISTINCT t.id)::int AS trade_count,
          coalesce(bool_or(t.status IN ('opening','open','closing','unknown')), false) AS active_trade,
          coalesce(bool_or(e.kind IN ('command','command_replayed','source_position_review','command_failed')), false) AS event_seen
      FROM ex_inbox i
      LEFT JOIN ex_events e ON e.detail->>'commandId' = i.body->>'commandId'
      LEFT JOIN ex_trades t ON t.source_signal_id = i.source_signal_id
      WHERE i.kind = 'command' AND i.received_at > now() - interval '24 hours'
      GROUP BY i.id, i.body, i.source_signal_id, i.received_at
      ORDER BY i.received_at DESC LIMIT 1000`),
    read("Состояние подписок и ключей", `SELECT
          count(*) FILTER (WHERE nullif(btrim(s.api_key_error), '') IS NOT NULL)::int AS key_errors,
          count(DISTINCT s.id) FILTER (WHERE s.status = 'approved'
            AND s.subscribed_until IS NOT NULL AND s.subscribed_until <= now()
            AND EXISTS (SELECT 1 FROM ex_trades t WHERE t.account_id LIKE 'sub-' || s.id::text || '-%'
              AND t.status IN ('opening','open','closing','unknown')))::int AS expired_with_open_positions
      FROM subscribers s`),
    read("Очередь Telegram за семь дней", `SELECT
          count(*) FILTER (WHERE sent_at IS NULL AND failed_at IS NULL)::int AS pending,
          min(created_at) FILTER (WHERE sent_at IS NULL AND failed_at IS NULL) AS oldest,
          count(*) FILTER (WHERE failed_at > now() - interval '24 hours')::int AS failed24h,
          max(sent_at) AS last_sent
      FROM ex_tg_outbox WHERE created_at > now() - interval '7 days'`),
    read("Последняя ошибка Telegram", `SELECT last_error, created_at FROM ex_tg_outbox
      WHERE last_error IS NOT NULL AND created_at > now() - interval '7 days'
      ORDER BY id DESC LIMIT 1`),
    read("Последний расчёт стратегий", `SELECT body->>'at' AS at FROM ex_strategy_results WHERE key = 'pass' LIMIT 1`),
    read("Последняя принятая команда", `SELECT body->>'commandId' AS command_id, body->>'type' AS command_type,
          body->>'closeFractionOfInitial' AS close_fraction,
          CASE WHEN source_signal_id LIKE 'nh-%' THEN 'nihilist'
               WHEN source_signal_id LIKE 'btc-%' THEN 'btc' ELSE 'cab' END AS source,
          received_at
      FROM ex_inbox WHERE kind = 'command' ORDER BY id DESC LIMIT 1`),
    dbPingPromise,
  ]);

  let inbox: Awaited<ReturnType<typeof inboxBySource>> = {
    cab: { lastAt: null, last24h: 0 },
    nihilist: { lastAt: null, last24h: 0 },
    btc: { lastAt: null, last24h: 0 },
  };
  try {
    inbox = await inboxBySource();
  } catch {
    missingData.add("Время последнего принятого сигнала из ex_inbox.");
    healthDbReadErrors.push(now);
    while (healthDbReadErrors.length && healthDbReadErrors[0]! < now - 24 * 60 * 60_000) healthDbReadErrors.shift();
  }

  const enabled = executorEnabled();
  const intake = getIntakeHealthSnapshot(now);
  const security = getSecurityHealth();
  const activeTradeCountBySource = new Map<string, number>();
  for (const row of activeRows) {
    activeTradeCountBySource.set(row.source, (activeTradeCountBySource.get(row.source) ?? 0) + 1);
  }
  const sources = SYNC_SOURCES.map((source) => ({
    source,
    name: SOURCE_NAME[source],
    inbox: inbox[source],
    open: activeTradeCountBySource.get(source) ?? 0,
    sync: syncState[source] ?? { at: null, ok: null, error: null },
  }));
  const view = (row: any) => ({
    id: row.id,
    accountId: row.account_id,
    source: SOURCE_NAME[row.source] ?? row.source,
    symbol: row.symbol,
    side: row.side,
    status: STATUS_TEXT[row.status] ?? row.status ?? "открыта",
    since: iso(row.received_at ?? row.opened_at),
  });
  const errors = errorRows.map((row) => ({
    kind: row.kind,
    text: ERROR_TEXT[row.kind] ?? row.kind,
    n: Number(row.n),
    lastAt: iso(row.last_at),
    lastSymbol: row.last_symbol,
    lastMessage: row.last_message,
  }));
  const failed = failedRows.map((row) => ({
    reason: row.reason,
    text: REASON_TEXT[row.reason] ?? row.reason,
    n: Number(row.n),
  }));

  const runtimeRows = executor ? [...executor.runtimes.values()] : [];
  const symbolsByAccount = new Map<string, string[]>();
  for (const row of activeRows) {
    const list = symbolsByAccount.get(row.account_id) ?? [];
    list.push(row.symbol);
    symbolsByAccount.set(row.account_id, list);
  }
  const snapshots = new Map(runtimeRows.map((rt) => [
    rt.acct.id,
    rt.ex.observationSnapshot(symbolsByAccount.get(rt.acct.id) ?? []),
  ]));
  const accounts = runtimeRows.map((rt) => {
    const stats = rt.ex.stats();
    const balanceSnapshot = snapshots.get(rt.acct.id)?.balance ?? null;
    const balance = balanceSnapshot
      ? { ok: true as const, equity: balanceSnapshot.equity, available: balanceSnapshot.available }
      : { ok: false as const, error: "Нет данных от последнего запроса баланса" };
    return {
      id: rt.acct.id,
      label: rt.acct.label,
      env: rt.acct.env,
      hedge: rt.hedge ?? null,
      paper: Boolean(rt.acct.paper),
      balance,
      requests: stats.requests,
      rate: stats.rate,
      lastError: stats.lastError,
      connection: {
        lastAttemptAt: stats.lastAttemptAt,
        lastSuccessAt: stats.lastSuccessAt,
        requests30m: stats.requests30m,
        errors30m: stats.errors30m,
        errorRate30m: stats.errorRate30m,
      },
    };
  });

  const checks: HealthCheck[] = [];
  const bingxDetails: string[] = [];
  let bingxLevel: CheckLevel = "ok";
  for (const env of ["real", "vst"] as const) {
    const group = accounts.filter((account) => !account.paper && account.env === env);
    const total = group.reduce((sum, account) => sum + account.connection.requests30m, 0);
    const errors30m = group.reduce((sum, account) => sum + account.connection.errors30m, 0);
    const lastSuccessAt = group.reduce<number | null>((latest, account) =>
      account.connection.lastSuccessAt === null ? latest : Math.max(latest ?? 0, account.connection.lastSuccessAt), null);
    const ageMs = lastSuccessAt === null ? null : now - lastSuccessAt;
    const rate = total ? errors30m / total : null;
    let level: CheckLevel = "ok";
    if (!group.length) level = "warn";
    else if (ageMs === null || ageMs > 5 * 60_000) level = "crit";
    else if (errors30m > 0) level = "warn";
    if (level === "crit") bingxLevel = "crit";
    else if (level === "warn" && bingxLevel === "ok") bingxLevel = "warn";
    const name = env === "real" ? "REAL" : "VST";
    bingxDetails.push(`${name}: последний успех ${lastSuccessAt ? new Date(lastSuccessAt).toISOString() : "нет данных"}; ошибок ${errors30m}/${total} за 30 мин${rate === null ? "" : ` (${(rate * 100).toFixed(1)}%)`}${!group.length ? "; активного аккаунта нет" : ""}`);
  }
  checks.push({
    id: "bingx",
    title: "Связь с BingX",
    level: bingxLevel,
    summary: "REAL и VST проверяются отдельно; критично, если успешных запросов не было больше 5 минут.",
    details: bingxDetails,
    missingData: [
      ...(!accounts.some((account) => !account.paper) ? ["Нет подключённых REAL/VST BingX-аккаунтов для проверки."] : []),
      "Счётчики запросов и ошибок хранятся в памяти процесса и сбрасываются при перезапуске.",
    ],
  });

  const sourceCheckDetails: string[] = [];
  let sourceLevel: CheckLevel = "ok";
  for (const source of SYNC_SOURCES) {
    const sourceRows = signalOutcomeRows.filter((row) => row.source === source);
    let dbStreak = 0;
    for (const row of sourceRows) {
      const total = Number(row.trade_count);
      const rejected = Number(row.rejected_count);
      if (total > 0 && rejected === total) dbStreak++;
      else break;
    }
    const intakeSource = intake.bySource[source];
    const dbRejected = signalRejectRows.filter((row) => row.source === source)
      .reduce((sum, row) => sum + Number(row.n), 0);
    const rejected24h = dbRejected + intakeSource.rejected24h;
    const consecutiveRejected = Math.max(dbStreak, intakeSource.consecutiveRejected);
    const reasons = [
      ...signalRejectRows.filter((row) => row.source === source)
        .map((row) => `${REASON_TEXT[row.reason] ?? row.reason} (${row.n})`),
      ...intakeSource.reasons.map((row) => `${row.reason} (${row.count})`),
    ].slice(0, 5);
    const lastAccepted = inbox[source].lastAt ?? "нет данных";
    sourceCheckDetails.push(`${SOURCE_NAME[source]}: последний принятый сигнал ${lastAccepted}; принято за 24 ч ${inbox[source].last24h}; отклонено/карантин за 24 ч ${rejected24h}; подряд ${consecutiveRejected}${reasons.length ? `; причины: ${reasons.join(", ")}` : ""}`);
    if (consecutiveRejected >= 3) sourceLevel = "crit";
    else if (rejected24h > 0 && sourceLevel === "ok") sourceLevel = "warn";
    else if (!inbox[source].lastAt && intakeSource.attempts24h === 0 && sourceLevel === "ok") sourceLevel = "warn";
  }
  if (intake.unclassifiedRejected24h) {
    sourceCheckDetails.push(`Неавторизованные входящие запросы без определения источника: ${intake.unclassifiedRejected24h}`);
  }
  checks.push({
    id: "signals",
    title: "Приём сигналов",
    level: sourceLevel,
    summary: "Принятые сигналы берутся из ex_inbox; отклонения — из intake-памяти и failed/skipped сделок.",
    details: sourceCheckDetails,
    missingData: [
      "Отдельного статуса quarantine в таблицах нет; показаны failed/skipped и отклонения текущего процесса.",
      "Отклонения до текущего запуска процесса не сохраняются отдельно; 401 без распознанного токена нельзя отнести к конкретному источнику.",
    ],
  });

  const activeCommandTasks = intake.commands.inFlight;
  const pendingCommandTasks = activeCommandTasks.filter((command) => command.ageMs >= 5 * 60_000);
  const latestCommand = latestCommandRows[0] ?? commandRows[0] ?? null;
  const commandErrors = (errors.find((error) => error.kind === "command_failed")?.n ?? 0) + intake.commands.failed24h;
  const possibleUnconfirmed = commandRows.filter((row) =>
    !row.event_seen && row.active_trade && now - new Date(row.received_at).getTime() >= 5 * 60_000,
  );
  let commandLevel: CheckLevel = pendingCommandTasks.length || possibleUnconfirmed.length ? "crit" : commandErrors ? "warn" : "ok";
  if (!commandRows.length && !activeCommandTasks.length && !commandErrors && commandLevel === "ok") {
    commandLevel = "ok";
  }
  const latestCommandType = latestCommand?.command_type === "close" && Number(latestCommand.close_fraction) > 0 && Number(latestCommand.close_fraction) < 1
    ? `частичное закрытие (${(Number(latestCommand.close_fraction) * 100).toFixed(0)}%)`
    : latestCommand?.command_type ?? "тип не указан";
  const commandDetails = [
    `Последняя принятая: ${latestCommand ? `${SOURCE_NAME[latestCommand.source] ?? latestCommand.source} · ${latestCommandType} · ${iso(latestCommand.received_at)}` : "нет данных"}`,
    `В обработке сейчас: ${activeCommandTasks.length}; старше 5 минут: ${pendingCommandTasks.length}`,
    `Ошибок исполнения за 24 ч: ${commandErrors}`,
    `Долго не подтверждены событиями при активной сделке: ${possibleUnconfirmed.length}`,
  ];
  checks.push({
    id: "commands",
    title: "Команды источников",
    level: commandLevel,
    summary: "Проверяются move_stop, close/частичные закрытия, cancel_entry и position_review.",
    details: commandDetails,
    missingData: ["Текущие выполняющиеся команды отслеживаются в памяти процесса; постоянного признака завершения команды в таблицах нет."],
  });

  const activeOpenRows = activeRows.filter((row) => row.status === "open");
  const currentMissingPositionIds = new Set<number>();
  const missingPositionRows: Array<{ row: any; since: number }> = [];
  const unknownPositionRows: any[] = [];
  const stopMissingRows: any[] = [];
  const stopUnknownRows: any[] = [];
  const marginRiskRows: Array<{ row: any; liquidationPrice: number; stopPrice: number }> = [];
  const marginUnknownRows: any[] = [];
  const timeFresh = (at: number | null | undefined) => at !== null && at !== undefined && now - at <= 60_000;

  for (const row of activeRows.filter((trade) => ["open", "unknown", "closing"].includes(trade.status))) {
    const runtime = executor?.runtimes.get(row.account_id);
    const snapshot = snapshots.get(row.account_id);
    if (!runtime || !snapshot?.positions || !timeFresh(snapshot.positions.at)) {
      unknownPositionRows.push(row);
      marginUnknownRows.push(row);
      continue;
    }
    const exchangeSymbol = exSymbol(row.symbol);
    const position = snapshot.positions.rows.find((item) =>
      item.symbol.replaceAll("-", "") === row.symbol.replaceAll("-", "") &&
      item.positionSide === (row.side === "short" ? "SHORT" : "LONG"),
    );
    if (!position && row.status === "open") {
      currentMissingPositionIds.add(Number(row.id));
      if (!missingBotPositionSince.has(Number(row.id))) missingBotPositionSince.set(Number(row.id), now);
      missingPositionRows.push({ row, since: missingBotPositionSince.get(Number(row.id))! });
      continue;
    }
    if (!position) {
      if (row.status === "unknown") {
        unknownPositionRows.push(row);
        marginUnknownRows.push(row);
      }
      continue;
    }

    if (row.status === "open") {
      const orderSnapshot = snapshot.openOrders[exchangeSymbol];
      if (!orderSnapshot || !timeFresh(orderSnapshot.at)) {
        stopUnknownRows.push(row);
      } else {
        const hasStop = orderSnapshot.rows.some((order) =>
          order.symbol.replaceAll("-", "") === row.symbol.replaceAll("-", "") &&
          order.positionSide === (row.side === "short" ? "SHORT" : "LONG") &&
          /^STOP/i.test(order.type),
        );
        if (!hasStop) stopMissingRows.push(row);
      }
    }

    const entry = Number(position.avgPrice || row.entry_price);
    const stop = Number(row.stop_price);
    const liquidation = Number(position.liquidationPrice ?? row.liquidation_price);
    if (Number.isFinite(entry) && entry > 0 && Number.isFinite(stop) && stop > 0 &&
      Number.isFinite(liquidation) && liquidation > 0) {
      const liquidationCloser = row.side === "long"
        ? liquidation > stop && liquidation < entry
        : liquidation < stop && liquidation > entry;
      if (liquidationCloser) marginRiskRows.push({ row, liquidationPrice: liquidation, stopPrice: stop });
    } else {
      marginUnknownRows.push(row);
    }
  }
  for (const id of missingBotPositionSince.keys()) {
    if (!activeRows.some((row) => Number(row.id) === id)) missingBotPositionSince.delete(id);
    else if (!currentMissingPositionIds.has(id) && !unknownPositionRows.some((row) => Number(row.id) === id)) missingBotPositionSince.delete(id);
  }

  const unresolvedRows = activeRows.filter((row) =>
    ["closing", "unknown"].includes(row.status) && now - new Date(row.updated_at).getTime() > 10 * 60_000,
  );
  const reconcileAge = lastReconcile.at === null ? null : now - lastReconcile.at;
  const reconcileTooOld = reconcileAge === null
    ? Boolean(!enabled || !executor || (startedAt && now - startedAt > 15 * 60_000))
    : reconcileAge > 15 * 60_000;
  const oldMissing = missingPositionRows.filter(({ since }) => now - since > 10 * 60_000);
  const executionErrorCount = errors.filter((error) => error.kind !== "command_failed")
    .reduce((sum, error) => sum + error.n, 0);
  let reconcileLevel: CheckLevel = "ok";
  if (reconcileTooOld || oldMissing.length || unresolvedRows.length) reconcileLevel = "crit";
  else if (lastReconcile.ok === false || lastReconcile.accounts.some((account) => !account.ok) ||
    (activeOpenRows.length > 0 && unknownPositionRows.length > 0) || stuckRows.length ||
    unannouncedRows.length || executionErrorCount) reconcileLevel = "warn";
  const reconcileDetails = [
    `Последняя сверка: ${lastReconcile.at ? new Date(lastReconcile.at).toISOString() : "нет данных"}${lastReconcile.ms === null ? "" : ` · ${(lastReconcile.ms / 1000).toFixed(1)} с`}`,
    `Позиции бота без пары в свежем снимке BingX: ${missingPositionRows.length}; старше 10 минут: ${oldMissing.length}`,
    `Сделки в closing/unknown без подтверждения больше 10 минут: ${unresolvedRows.length}`,
    `Зависшие открытия/закрытия: ${stuckRows.length}; открытия без уведомления: ${unannouncedRows.length}; ошибок исполнения за 24 ч: ${executionErrorCount}`,
    "Несопоставленные позиции BingX не учитываются: их нельзя отличить от открытых вручную.",
  ];
  if (missingPositionRows.length || unknownPositionRows.length) {
    missingData.add("Точный статус расхождений доступен только по свежему снимку позиций из последней сверки; память сбрасывается при перезапуске.");
  }
  checks.push({
    id: "reconciliation",
    title: "Сверка позиций",
    level: reconcileLevel,
    summary: "Сравниваются только записи ex_trades, созданные ботом; ручные позиции не включаются.",
    details: reconcileDetails,
    missingData: [
      "Время первого наблюдения расхождения хранится в памяти и сбрасывается при перезапуске.",
      ...(unknownPositionRows.length || activeRows.length === 0
        ? [activeRows.length === 0
          ? "Нет открытых сделок бота для сравнения; ручные позиции намеренно не учитываются."
          : "Свежий снимок биржи недоступен в памяти процесса."]
        : []),
    ],
  });

  const stopLevel: CheckLevel = stopMissingRows.length ? "crit"
    : stopUnknownRows.length || unknownPositionRows.length ? "warn" : "ok";
  checks.push({
    id: "stops",
    title: "Стопы на бирже",
    level: stopLevel,
    summary: activeOpenRows.length
      ? `Без стоп-ордера: ${stopMissingRows.length}; не удалось проверить: ${stopUnknownRows.length}.`
      : "Открытых позиций бота сейчас нет.",
    details: stopMissingRows.slice(0, 10).map(({ symbol, side, account_id }: any) => `${SOURCE_NAME[activeRows.find((row) => row.account_id === account_id)?.source] ?? "Бот"} · ${symbol} · ${side} · ${account_id}`),
    ...((stopUnknownRows.length || unknownPositionRows.length) ? {
      missingData: ["Стопы проверяются по последнему кэшированному снимку open orders из сверки; новый запрос к бирже не выполняется."],
    } : {}),
  });

  const marginLevel: CheckLevel = marginRiskRows.length ? "crit"
    : marginUnknownRows.length ? "warn" : "ok";
  checks.push({
    id: "margin",
    title: "Маржа и ликвидация",
    level: marginLevel,
    summary: `Ликвидация ближе стопа: ${marginRiskRows.length}; без достаточных ценовых данных: ${marginUnknownRows.length}.`,
    details: marginRiskRows.slice(0, 10).map(({ row, liquidationPrice, stopPrice }) =>
      `${row.symbol} · ${row.side} · стоп ${stopPrice} · ликвидация ${liquidationPrice}`,
    ),
    ...(marginUnknownRows.length ? { missingData: ["Для части открытых позиций в текущем снимке нет цены входа, стопа или цены ликвидации."] } : {}),
  });

  const subscriber = subscriberRows[0];
  const subscriberKeyErrors = Number(subscriber?.key_errors ?? 0);
  const expiredWithOpenPositions = Number(subscriber?.expired_with_open_positions ?? 0);
  checks.push({
    id: "subscribers",
    title: "Подписки и ключи",
    level: subscriberRows.length
      ? subscriberKeyErrors || expiredWithOpenPositions ? "warn" : "ok"
      : "warn",
    summary: subscriberRows.length
      ? `Ключи с ошибкой: ${subscriberKeyErrors}; истёкшие подписки с открытыми сделками: ${expiredWithOpenPositions}.`
      : "Нет данных о подписках и API-ключах.",
    details: [],
    ...(!subscriberRows.length ? { missingData: ["Не удалось прочитать таблицу subscribers или её доступные поля."] } : {}),
  });

  const dbReadFailureCount = healthDbReadErrors.filter((at) => at >= now - 24 * 60 * 60_000).length;
  const dbLevel: CheckLevel = !dbPing.ok || dbPing.ms >= 1000 ? "crit" : dbPing.ms >= 300 || dbReadFailureCount > 0 ? "warn" : "ok";
  checks.push({
    id: "database",
    title: "База данных",
    level: dbLevel,
    summary: `Ping: ${dbPing.ok ? `${dbPing.ms.toFixed(0)} мс` : "ошибка"}; ошибки чтения Bot Health за 24 ч: ${dbReadFailureCount}.`,
    details: ["Общий счётчик ошибок всех SQL-запросов приложения не подключён."],
    missingData: ["Глобальные ошибки запросов приложения не агрегируются; считаются только ошибки read-only запросов этой страницы."],
  });

  const tg = telegramRows[0];
  const lastTelegramError = telegramErrorRows[0] ?? null;
  const telegram = tg ? {
    pending: Number(tg.pending ?? 0),
    oldestPendingAt: iso(tg.oldest),
    failed24h: Number(tg.failed24h ?? 0),
    lastError: lastTelegramError?.last_error ?? null,
    lastErrorAt: iso(lastTelegramError?.created_at),
    lastSentAt: iso(tg.last_sent),
  } : null;
  const telegramWaitingMs = telegram?.oldestPendingAt ? now - new Date(telegram.oldestPendingAt).getTime() : 0;
  const telegramLevel: CheckLevel = !telegramRows.length ? "warn"
    : telegram!.failed24h > 0 || telegram!.pending > 0 && telegramWaitingMs > 60_000 ? "warn" : "ok";
  checks.push({
    id: "telegram",
    title: "Уведомления Telegram",
    level: telegramLevel,
    summary: telegram
      ? `В очереди: ${telegram.pending}; отказов за 24 ч: ${telegram.failed24h}; последний успех: ${telegram.lastSentAt ?? "нет данных"}.`
      : "Нет данных по очереди Telegram.",
    details: telegram?.lastError ? [`Последний отказ: ${telegram.lastError} · ${telegram.lastErrorAt ?? "время неизвестно"}`] : [],
    ...(!telegramRows.length ? { missingData: ["Не удалось прочитать ex_tg_outbox."] } : {}),
  });

  const strategyPassRaw = strategyPassRows[0]?.at;
  const strategyPassNum = Number(strategyPassRaw);
  const strategyPassAt = Number.isFinite(strategyPassNum) && strategyPassNum > 0
    ? strategyPassNum
    : strategyPassRaw ? Date.parse(String(strategyPassRaw)) : NaN;
  const taskThreshold = (intervalMs: number) => intervalMs * 1.5;
  const taskLevel = (
    lastAt: number | null,
    intervalMs: number,
    enabledTask = true,
    initialDelayMs = 0,
  ): CheckLevel => {
    if (!enabledTask) return "warn";
    if (lastAt === null) {
      const baseline = startedAt ?? serviceLoadedAt;
      return now - baseline >= initialDelayMs + taskThreshold(intervalMs) ? "crit" : "warn";
    }
    return now - lastAt >= taskThreshold(intervalMs) ? "crit" : "ok";
  };
  const backgroundTasks = [
    {
      name: "Сверка и обновление аккаунтов",
      intervalMs: 20_000,
      lastAt: lastReconcile.at,
      level: taskLevel(lastReconcile.at, 20_000, enabled, 20_000),
      detail: lastReconcile.at ? `каждые 20 с · ${new Date(lastReconcile.at).toISOString()}` : "нет данных",
    },
    ...SYNC_SOURCES.map((source) => {
      const at = syncState[source]?.at ?? null;
      return {
        name: `Синхронизация ${SOURCE_NAME[source]}`,
        intervalMs: 60_000,
        lastAt: at,
        level: taskLevel(at, 60_000, enabled, 60_000),
        detail: at ? `каждые 60 с · ${new Date(at).toISOString()}` : "нет данных",
      };
    }),
    {
      name: "Пересчёт результатов стратегий",
      intervalMs: 15 * 60_000,
      lastAt: Number.isFinite(strategyPassAt) ? strategyPassAt : null,
      level: taskLevel(Number.isFinite(strategyPassAt) ? strategyPassAt : null, 15 * 60_000, process.env.REPLIT_DEPLOYMENT === "1", 2 * 60_000),
      detail: Number.isFinite(strategyPassAt) ? `каждые 15 мин · ${new Date(strategyPassAt).toISOString()}` : "нет данных",
    },
    { name: "Аудит funding", intervalMs: 15 * 60_000, lastAt: null, level: "warn" as const, detail: "нет данных о последнем запуске" },
    { name: "Проверка подписок и уведомления", intervalMs: 60_000, lastAt: null, level: "warn" as const, detail: "нет данных о последнем запуске" },
  ];
  const backgroundLevel: CheckLevel = backgroundTasks.some((task) => task.level === "crit") ? "crit"
    : backgroundTasks.some((task) => task.level === "warn") ? "warn" : "ok";
  checks.push({
    id: "background",
    title: "Фоновые задачи",
    level: backgroundLevel,
    summary: "Просрочка становится критической после интервала плюс половина интервала.",
    details: backgroundTasks.map((task) => `${task.name}: ${task.detail}${task.level === "crit" ? " · CRITICAL" : ""}`),
    missingData: ["Для аудита funding и проверки подписок нет общего счётчика последнего запуска; в интерфейсе показано «нет данных»."],
  });

  const securitySummary = security.level === "crit" ? security.reasons.join("; ") || "Критические события безопасности."
    : security.level === "warn" ? security.reasons.join("; ") || "Есть события безопасности."
      : "Критических событий безопасности нет.";
  checks.push({
    id: "security",
    title: "Безопасность",
    level: security.level,
    summary: securitySummary,
    details: [`Отклонено за 1 ч: ${security.rejected1h}; события и блокировки — в отдельном блоке ниже.`],
  });

  if (!enabled) missingData.add("Исполнитель отключён; текущие сверки и BingX-снимки не обновляются.");
  const problems = checks.filter((check) => check.level !== "ok").map((check) => ({
    level: check.level === "crit" ? "red" as const : "yellow" as const,
    text: `${check.title}: ${check.summary}`,
  }));
  const stuck = stuckRows.map(view);
  const unannounced = unannouncedRows.map(view);
  const openBySource = new Map<string, number>();
  for (const row of activeRows) openBySource.set(row.source, (openBySource.get(row.source) ?? 0) + 1);
  const sourceViews = sources.map((source) => ({ ...source, open: openBySource.get(source.source) ?? 0 }));
  const unclassifiedInput = intake.unclassifiedRejected24h;
  const unknownTaskNames = backgroundTasks.filter((task) => task.lastAt === null).map((task) => task.name);
  const finalMissingData = [...new Set([
    ...missingData,
    ...checks.flatMap((check) => check.missingData ?? []),
    ...(unclassifiedInput ? ["Часть отказов входящих запросов не относится к определённому источнику."] : []),
    ...(unknownTaskNames.length ? [`Нет времени последнего запуска: ${unknownTaskNames.join(", ")}.`] : []),
  ])];

  return {
    asOf: new Date(now).toISOString(),
    enabled,
    running: Boolean(executor),
    startedAt: startedAt ? new Date(startedAt).toISOString() : null,
    reconcile: {
      ...lastReconcile,
      at: lastReconcile.at ? new Date(lastReconcile.at).toISOString() : null,
    },
    checks,
    problems,
    missingData: finalMissingData,
    sources: sourceViews,
    accounts,
    stuck,
    unannounced,
    errors,
    failed,
    telegram,
    security,
    backgroundTasks,
    reconciliation: {
      lastAt: lastReconcile.at ? new Date(lastReconcile.at).toISOString() : null,
      missingPositions: missingPositionRows.map(({ row, since }) => ({
        id: row.id, source: SOURCE_NAME[row.source] ?? row.source, symbol: row.symbol,
        status: row.status, firstObservedAt: new Date(since).toISOString(),
      })),
      unresolvedTrades: unresolvedRows.map((row) => ({
        id: row.id, source: SOURCE_NAME[row.source] ?? row.source, symbol: row.symbol,
        status: row.status, updatedAt: iso(row.updated_at),
      })),
    },
    stopOrders: {
      missing: stopMissingRows.map((row) => ({ id: row.id, source: SOURCE_NAME[row.source] ?? row.source, symbol: row.symbol, side: row.side })),
      unknownCount: stopUnknownRows.length + unknownPositionRows.length,
    },
    marginRisks: marginRiskRows.map(({ row, liquidationPrice, stopPrice }) => ({
      id: row.id, source: SOURCE_NAME[row.source] ?? row.source, symbol: row.symbol,
      side: row.side, liquidationPrice, stopPrice,
    })),
    signalIntake: {
      sources: SYNC_SOURCES.map((source) => ({
        source,
        rejected24h: intake.bySource[source].rejected24h,
        consecutiveRejected: intake.bySource[source].consecutiveRejected,
        lastRejectedAt: intake.bySource[source].lastRejectedAt
          ? new Date(intake.bySource[source].lastRejectedAt!).toISOString() : null,
        reasons: intake.bySource[source].reasons,
      })),
    },
    commandQueue: {
      inFlight: activeCommandTasks.map((command) => ({
        source: SOURCE_NAME[command.source] ?? command.source,
        type: command.type,
        startedAt: command.startedAt,
        ageMs: command.ageMs,
      })),
      possibleUnconfirmed: possibleUnconfirmed.length,
      latestAccepted: latestCommand ? {
        source: SOURCE_NAME[latestCommand.source] ?? latestCommand.source,
        type: latestCommand.command_type,
        at: iso(latestCommand.received_at),
      } : null,
    },
    database: { pingMs: dbPing.ms, pingOk: dbPing.ok, healthReadErrors24h: dbReadFailureCount },
    subscriberHealth: {
      keyErrors: subscriberKeyErrors,
      expiredWithOpenPositions,
    },
  };
}
