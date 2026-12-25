/**
 * Executor start (owner 2026-11-02 rewrite), on with EXECUTOR_V2=1. Reconciles every 20 s, polls the
 * position sync of each source (CAB, Nihilist, Bitcoin MM) every 60 s while it has an
 * open trade there, reloads accounts every minute.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { pool } from "@workspace/db";
import { createBingX } from "./bingx";
import { loadAccounts } from "./accounts";
import { createPaperFetch } from "./paper";
import { accountEntryAllowed } from "./trading-controls";
import { createExecutor, type Executor } from "./engine";
import { createIntakeHandler } from "./intake";
import { ensureExecutorTables } from "./store";
import { missingSourceSignals, sourceActionKind, type SourceSyncStatus } from "./source-state";
import { pumpTelegram, telegramSender } from "./telegram";
import { send as sendSubscriberTelegram } from "../lib/subscriber-bot";
import { S } from "./runtime-state";

export const executorEnabled = () => process.env.EXECUTOR_V2 === "1";
const CAB_SYNC_URL = "https://crypto-alt-bullet.replit.app/api/trading/position-sync";

export function executorRequestHandler(req: IncomingMessage, res: ServerResponse): void {
  if (!S.handler) { res.writeHead(503, { "content-type": "application/json" }); res.end('{"error":{"code":"executor_not_started"}}'); return; }
  void S.handler(req, res);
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
  const status = options.status ?? S.syncState as Record<SyncSource, SourceSyncStatus>;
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
  if (S.executor) return;
  await ensureExecutorTables();
  S.executor = createExecutor({
    loadAccounts,
    entryAllowed: accountEntryAllowed,
    bingx: (a) => (a.paper
      ? createBingX({ env: "vst", key: a.key, secret: a.secret, host: "https://paper.local", fetchImpl: (S.paperFetch ??= createPaperFetch()) })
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
    sourceSyncStatus: (source) => S.syncState[source],
    log,
  });
  S.handler = createIntakeHandler(S.executor, { log });
  void pumpTelegram().catch((e) => log("executor: telegram outbox", e)); // what waited before a restart
  const accounts = await S.executor.refreshAccounts();
  log(`executor: started, accounts: ${accounts.map((r) => r.acct.id).join(", ") || "none"}`);
  S.startedAt = Date.now();
  const ex = S.executor;
  let reconciling = false;
  const reconcile = async () => {
    if (reconciling) return;
    reconciling = true;
    const t0 = Date.now();
    try {
      const accounts = await ex.reconcileAll();
      Object.assign(S.lastReconcile, { at: Date.now(), ms: Date.now() - t0, ok: true, error: null, accounts });
    } catch (e) {
      Object.assign(S.lastReconcile, { at: Date.now(), ms: Date.now() - t0, ok: false, error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      log("executor: reconcile pass failed", e);
    } finally { reconciling = false; }
  };
  void reconcile();
  setInterval(() => void reconcile(), 20_000).unref?.();
  const lastSync: Record<SyncSource, { at: number | null; ok: boolean | null; error: string | null }> = {
    cab: { at: null, ok: null, error: null }, nihilist: { at: null, ok: null, error: null }, btc: { at: null, ok: null, error: null },
  };
  S.syncState = lastSync;
  setInterval(() => {
    for (const source of SYNC_SOURCES) {
      void syncSource(ex, source)
        .catch((e) => {
          log(`executor: ${source} sync failed`, e);
        });
    }
  }, 60_000).unref?.();
}
