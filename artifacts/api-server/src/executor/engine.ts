/**
 * The executor (owner 2026-11-02: rewritten from scratch).
 *
 * A signal is entered the moment it arrives, for every account in parallel:
 *   isolated + 10x on the symbol → one limit IOC order (cap ±0.5%) with the
 *   source stop attached → read the position → if liquidation is not beyond
 *   the stop, add isolated margin until it is (or close if that cannot be
 *   done) → place the take (+5/+8/+10 %) for take strategies. Once the stop
 *   stands at break-even or better, the added margin is taken back.
 * Source commands (move_stop, close, partial close, cancel_entry) are applied
 * as they arrive; the source position sync is polled as a backup.
 * Every 20 s each account is reconciled with the exchange: closes by stop /
 * take / liquidation / by hand are booked with the real exit, a missing stop
 * or take is placed again, an entry interrupted by a restart is adopted.
 * Work on one symbol never waits for another symbol or another account.
 * Nihilist (owner 2026-11-03) has its own settings (ex_source_settings): on/
 * off, size, subscribers, and a strategy — "source" (Nihilist leads by its
 * commands) or one the bot manages itself on the live price (manage()).
 */
import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { BingXError, decimalAt, exSymbol, type BingX, type Order, type Position } from "./bingx";
import { LEVERAGE, marginFor, type Account } from "./accounts";
import { withPublicBotNames } from "../lib/subscribers";
import { OWNER_NAME, PUBLIC_NAME, positionOverLimit, limitPauseText, type LimitBreach } from "./size-limits";
import { getPatternSizes, sizeScope } from "./pattern-sizes";
import {
  ENTRY_ATTEMPTS, SIGNAL_TTL_MS, cabRealExitPolicy, type CabExit, tradeMgmt, closeSide, entryLimitPrice, entryPriceLimit, entryQuantity, liquidationSafe, manageStep, movePct, nihilistStrategy, openSide, pnl, posSide, stopValid,
  releaseAmount, stopAt, takeFor, takePrice, topUpAmount, TRIGGER_PRICE, type Side,
} from "./plan";
import {
  activeTrades, commandsForSignal, createTrade, event, getSourceSettings, symbolBusy, tradeById, tradesForSignal, updateTrade,
  updateTradeCommandSequence, type Trade,
} from "./store";
import { fmt, pct, type Sender } from "./telegram";
import { cancelKey, closeLine, isCancelReason, resultLine, sourceCloseKey, stopCloseKey, stopKindFor, stopMoveLine, type StopKind } from "./texts";
import { parseCommand } from "./intake";
import { sourceActionKind, sourceSyncConfirmed, type SourceSyncStatus } from "./source-state";
import { getNihilistSettings } from "./nihilist-settings";
import { getBtcMm, planBtcMm, reserveNeeded } from "./btcmm";

export type SignalIn = {
  sourceSignalId: string; source: string; symbol: string; side: Side; pattern: string | null;
  signalAt: number; stop: number; receivedAt: number;
  /** When the source released the signal (its message). Freshness is counted from here,
   *  never from the candle / detection time in signalAt (owner 2026-11-03). */
  releasedAt: number;
  /** Source's holding time in hours (Nihilist exitRules.maxHoldHours), null when none. */
  maxHoldH?: number | null;
  /** Bitcoin MM: the leverage of its signal (the default unless the user set their own). */
  signalLeverage?: number | null;
  /** CAB: its exit numbers from the signal (payload.exitRules), owner 2026-12-12 — the REAL policy follows them. */
  cabExit?: CabExit | null;
  /** The price the source saw at the signal (entryPrice / referencePrice), null when it sent none. */
  refPrice?: number | null;
};
export type CommandIn = {
  commandId: string; sourceSignalId: string; symbol: string; type: "close" | "move_stop" | "cancel_entry" | "position_review";
  seq: number | null; at: number; reason: string; stopPrice: number | null; fraction: number | null;
  /** position_review (source's view of a position): its action / tracker status. */
  sourceAction?: string | null; trackerStatus?: string | null;
  /** CAB: which rule closed the signal when it was booked as a stop loss (smart_cancel / max_age / stale_cancel). */
  closedBy?: string | null;
};

type Runtime = { acct: Account; ex: BingX; locks: Map<string, Promise<unknown>>; hedge?: boolean };

/** BingX may differ from the source's price at the signal by at most this share before the entry is refused. */
const PRICE_MISMATCH = 0.03;

/** Owner 2026-11-13: an entry not sent yet is left alone this long (it may wait on BingX limits up to 2 min). */
const ENTRY_PREPARE_GRACE_MS = 3 * 60_000;
/** Owner 2026-11-13: an order whose sending timed out is looked up on every reconcile pass this long. */
const AMBIGUOUS_ENTRY_WINDOW_MS = 10 * 60_000;

export const REASON_TEXT: Record<string, string> = {
  stale: "сигнал дошёл позже 10 минут после сообщения источника",
  already_in_position: "по монете уже открыта позиция",
  no_contract: "монеты нет на BingX",
  symbol_scale_mismatch: "на BingX монета с другим числом нулей, но цены не сходятся — не торгуем",
  pattern_not_in_strategy: "паттерн не в стратегии",
  stop_beyond_price: "цена уже за стопом",
  no_funds: "не хватает свободной маржи",
  price_mismatch: "цена на BingX расходится с ценой сигнала больше чем на 3%",
  size_limit: "превышен лимит суммы позиции (CAB до 5 000, Нигилист до 10 000)",
  below_min_quantity: "размер меньше минимального лота",
  below_min_notional: "сумма меньше минимальной на бирже",
  not_filled: "цена ушла дальше допуска входа — 3 попытки по свежей цене не исполнились",
  entry_rejected: "биржа отклонила ордер",
  entry_not_found: "ордер не дошёл до BingX: ни ордера, ни позиции на бирже",
  source_cancelled: "сигнал отменён источником",
  source_disabled: "торговля по этому источнику выключена в настройках",
  account_paused: "новые входы по счёту остановлены в кабинете",
  btc_disabled: "торговля биткоином по этому источнику выключена в настройках",
  btcmm_family_off: "этот паттерн выключен в настройках Bitcoin MM",
  btcmm_unknown_pattern: "паттерн не из шаблона Bitcoin MM",
  reserve_short: "не хватает запаса на добор маржи: ликвидация была бы раньше стопа",
  side_disabled: "сторона отключена",
  one_way_mode: "на счёте BingX включён односторонний режим позиций, а нужен раздельный (Hedge) — переключите в настройках фьючерсов BingX",
  error: "ошибка",
};

export function createExecutor(deps: {
  loadAccounts: () => Promise<Account[]>;
  entryAllowed: (account: Account, releasedAt: number, source: string) => Promise<boolean>;
  bingx: (a: Account) => BingX;
  send: Sender;
  /** Owner 2026-12-06: a message to the account holder himself (a subscriber's own Telegram); the owner reads `send`. */
  notifyAccount?: (account: Account, text: string) => Promise<void>;
  sourceSyncStatus?: (source: string) => SourceSyncStatus | null | undefined;
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const runtimes = new Map<string, Runtime>();
  type ReconcileIssue = { source?: string; symbol?: string; message: string };
  // Clean reconcile passes needed before «сверка подтверждена» (and the minimum gap between them).
  const ORPHAN_CONFIRMATIONS = 3;
  const ORPHAN_MIN_OBSERVATION_GAP_MS = 15_000;

  async function refreshAccounts(): Promise<Runtime[]> {
    const list = await deps.loadAccounts();
    const ids = new Set(list.map((a) => a.id));
    for (const a of list) {
      const rt = runtimes.get(a.id);
      if (!rt || rt.acct.key !== a.key || rt.acct.secret !== a.secret) runtimes.set(a.id, { acct: a, ex: deps.bingx(a), locks: rt?.locks ?? new Map() });
      else rt.acct = a;
    }
    for (const id of [...runtimes.keys()]) if (!ids.has(id)) runtimes.delete(id);
    return [...runtimes.values()];
  }

  /** Serializes the work of one account on one symbol; other symbols run in parallel. */
  function withLock<T>(rt: Runtime, symbol: string, fn: () => Promise<T>): Promise<T> {
    const prev = rt.locks.get(symbol) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    rt.locks.set(symbol, next.catch(() => undefined));
    return next;
  }

  // Every message names the signal source (owner 2026-11-03: two bots — CAB and Nihilist).
  const SRC: Record<string, string> = { cab: "CAB", nihilist: "Нигилист", btc: "Bitcoin MM" };
  const head = (rt: Runtime, t: { symbol: string; source?: string }) =>
    `${t.source ? `${SRC[t.source] ?? t.source} · ` : ""}${t.symbol.replace(/-?USDT$/, "")} · ${rt.acct.label}`;
  /** To the owner's Telegram and, for a subscriber's account, to his own (`forSubscriber` when his text differs). */
  const say = async (rt: Runtime, text: string, forSubscriber: string = withPublicBotNames(text)) => {
    const sends: Promise<unknown>[] = [deps.send(text).catch(() => undefined)];
    if (rt.acct.subscriberId !== null && deps.notifyAccount) {
      const safeText = forSubscriber.replace(
        /((?:api[_ -]?(?:key|secret)|(?:access[_ -]?)?token|secret|signature|authorization)\s*[:=]\s*["']?)[^\s,;"']+/gi,
        "$1[hidden]",
      );
      sends.push(deps.notifyAccount(rt.acct, safeText).catch(() => log("executor: subscriber Telegram notice failed")));
    }
    await Promise.all(sends);
  };
  async function reportReconcileIssues(rt: Runtime, issues: ReconcileIssue[]): Promise<void> {
    const accountId = rt.acct.id;
    const hasIssues = issues.length > 0;
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`reconcile-notice:${accountId}`]);
        const previous = await client.query<{ detail: Record<string, unknown> }>(
          "SELECT detail FROM ex_events WHERE account_id = $1 AND kind = 'reconcile_notice_state' ORDER BY id DESC LIMIT 1",
          [accountId],
        );
        const prior = previous.rows[0]?.detail ?? {};
        const priorState = String(prior.state ?? "");
        const incidentActive = Boolean(prior.incidentActive);
        let state: string;
        let cleanStreak: number;

        if (hasIssues) {
          state = "unverified";
          cleanStreak = 0;
          if (priorState === "unverified") {
            await client.query("COMMIT");
            return;
          }
        } else {
          if (priorState === "matched") {
            await client.query("COMMIT");
            return;
          }
          const priorAt = Date.parse(String(prior.updatedAt ?? ""));
          if (priorState === "recovering" && Number.isFinite(priorAt) && now() - priorAt < ORPHAN_MIN_OBSERVATION_GAP_MS) {
            await client.query("COMMIT");
            return;
          }
          cleanStreak = priorState === "recovering" ? Number(prior.cleanStreak ?? 0) + 1 : 1;
          state = cleanStreak >= ORPHAN_CONFIRMATIONS ? "matched" : "recovering";
        }

        await client.query(
          `INSERT INTO ex_events (account_id, trade_id, source_signal_id, symbol, kind, detail)
           VALUES ($1, NULL, NULL, NULL, 'reconcile_notice_state', $2)`,
          [accountId, JSON.stringify({
            state,
            cleanStreak,
            incidentActive: hasIssues || (state !== "matched" && incidentActive),
            message: issues[0]?.message ?? null,
            lastMatchedNoticeAt: prior.lastMatchedNoticeAt ?? null,
            updatedAt: new Date(now()).toISOString(),
          })],
        );
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      log("executor: reconcile notification state failed", e);
      return;
    }
  }

  /*
   * Owner 2026-11-28 (IDOL closed twice): a BingX position with no bot trade is the owner's own —
   * opened by hand. The bot never closes it, never cancels its orders and does not count it as a
   * reconcile problem. (The former «orphan close» market-closed such positions after three passes.)
   */

  // Price factor of a trade whose symbol differs on BingX (source price × factor = BingX price).
  const factors = new Map<number, number>();
  async function factorOf(t: { id: number }): Promise<number> {
    const known = factors.get(t.id);
    if (known !== undefined) return known;
    const r = await pool.query("SELECT detail FROM ex_events WHERE trade_id = $1 AND kind = 'symbol_mapped' ORDER BY id DESC LIMIT 1", [t.id]);
    const f = Number(r.rows[0]?.detail?.factor);
    const v = Number.isFinite(f) && f > 0 ? f : 1;
    factors.set(t.id, v);
    return v;
  }
  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
  const hasEvent = async (tradeId: number, kind: string) =>
    ((await pool.query("SELECT 1 FROM ex_events WHERE trade_id = $1 AND kind = $2 LIMIT 1", [tradeId, kind])).rowCount ?? 0) > 0;

  async function skip(rt: Runtime, t: Trade, reason: string, notify = true, detail = ""): Promise<void> {
    await updateTrade(t.id, { status: "skipped", reason });
    await event(rt.acct.id, t, "skipped", { reason, detail });
    if (notify) await say(rt, `${head(rt, t)}\nПозиция не открыта.\nПричина: ${REASON_TEXT[reason] ?? reason}${detail ? ` (${detail})` : ""}`);
  }
  async function fail(rt: Runtime, t: Trade, reason: string, detail = ""): Promise<void> {
    await updateTrade(t.id, { status: "failed", reason });
    await event(rt.acct.id, t, "failed", { reason, detail });
    await say(rt, `${head(rt, t)}\nПозиция не открыта.\nПричина: ${REASON_TEXT[reason] ?? reason}${detail ? ` (${detail})` : ""}`);
  }

  /**
   * Owner 2026-12-06: a trade over the bot's position limit is not opened. The owner and the subscriber himself
   * are told once in 12 hours per bot (every skipped signal stays in the journal) that trading of that bot is
   * paused until the size (amount or % of the deposit) is changed in the settings.
   */
  async function limitPause(rt: Runtime, t: Trade, b: LimitBreach, margin: number, leverage: number): Promise<void> {
    const asset = rt.acct.env === "vst" ? "VST" : "USDT";
    const told = await pool.query(
      `SELECT 1 FROM ex_events WHERE account_id = $1 AND kind = 'size_limit' AND detail->>'source' = $2
         AND created_at > now() - interval '12 hours' LIMIT 1`, [rt.acct.id, b.source],
    ).catch(() => ({ rowCount: 0 }));
    await skip(rt, t, "size_limit", false, `позиция ≈ ${Math.round(b.position)} ${asset}, лимит ${b.limit} ${asset}`);
    await event(rt.acct.id, t, "size_limit", { source: b.source, position: b.position, limit: b.limit, margin, leverage, asset });
    if (told.rowCount) return;
    // Owner 2026-12-06: the subscriber sees the bots' public names.
    await say(rt, `${head(rt, t)}\n${limitPauseText(b, asset, margin, leverage, OWNER_NAME)}`,
      `${t.symbol.replace(/-?USDT$/, "")} · ${rt.acct.label}\n${limitPauseText(b, asset, margin, leverage, PUBLIC_NAME)}`);
  }

  const clientId = (rt: Runtime, sourceSignalId: string) =>
    `ex${createHash("sha1").update(`${rt.acct.id}|${sourceSignalId}`).digest("hex").slice(0, 24)}`;

  async function findPosition(rt: Runtime, t: Trade, p: "entry" | "protect" | "normal" = "protect"): Promise<Position | null> {
    const list = await rt.ex.positions(t.symbol, p);
    return list.find((x) => x.symbol === exSymbol(t.symbol) && x.positionSide === posSide(t.side)) ?? null;
  }

  // ---------------- entry ----------------
  async function enter(rt: Runtime, sigIn: SignalIn): Promise<void> {
    const a = rt.acct;
    if (sigIn.releasedAt < a.startedAt) return;
    // Owner 2026-11-06: an account opens trades only for its own bots (the owner sets an account per bot).
    if (!a.sources.has(sigIn.source)) return;
    if (!await deps.entryAllowed(a, sigIn.releasedAt, sigIn.source).catch(() => false)) return;
    // Another number of zeros on BingX (1000000MOG ↔ MOG, LUNC): BingX's symbol, prices rescaled.
    // A network error here is not «no such coin»: go on with the symbol as sent (the entry reports its own error).
    const mapped = await rt.ex.resolveSymbol(sigIn.symbol, "entry").catch(() => ({ symbol: sigIn.symbol, factor: 1 }));
    const sig: SignalIn = mapped && mapped.symbol !== sigIn.symbol
      ? {
          ...sigIn,
          symbol: mapped.symbol,
          stop: sigIn.stop * mapped.factor,
          refPrice: sigIn.refPrice ? sigIn.refPrice * mapped.factor : sigIn.refPrice,
          // Owner 2026-12-12: CAB's per-signal take price (Stealth) is rescaled like the stop.
          cabExit: sigIn.cabExit
            ? { ...sigIn.cabExit, coreTakePrice: sigIn.cabExit.coreTakePrice === null ? null : sigIn.cabExit.coreTakePrice * mapped.factor }
            : sigIn.cabExit,
        }
      : sigIn;
    // Nihilist: its own settings (owner 2026-11-03) — on/off, size, strategy, subscribers apart from CAB.
    // Every source has its own settings (owner 2026-11-03): on/off, size, subscribers; Nihilist also its strategy.
    const src = await getSourceSettings(sig.source);
    // A subscriber trades only the sources they chose, and only those the owner opened to subscribers.
    if (a.subscriberId !== null && (!a.sources.has(sig.source) || !src.subscribers)) return;
    const nh = sig.source === "nihilist" ? src : null;
    const nhSettings = nh ? await getNihilistSettings(a.subscriberId === null ? "owner" : `sub-${a.subscriberId}`, nh.strategy) : null;
    // REAL (owner 2026-12-17): every CAB pattern — 50% at +10%, the rest by CAB's numbers (B.U., trailing, days).
    // Stealth outside REAL when the account follows CAB (no own take): CAB's own plan (its share at its take price, the
    // rest at B.U. and trailing) — CAB sends no stop move for the runner's B.U.
    const cabRealPolicy =
      sig.source === "cab" &&
      (a.env === "real" || (sig.pattern === "stealth_breakout" && takeFor(a.strategy, sig.symbol) === null))
        ? cabRealExitPolicy(sig.pattern, sig.cabExit ?? null, a.env === "real")
        : null;
    const mgmt = nhSettings
      ? nihilistStrategy(sig.side === "long" ? nhSettings.longStrategy : nhSettings.shortStrategy)
      : cabRealPolicy?.mgmt ?? null;
    // Bitcoin MM (owner 2026-11-14): its own settings — template per pattern family, size, leverage, margin reserve.
    // Led by its commands (half at target 1 + stop to entry, the rest at target 2, holding time): no take of the bot.
    const mm = sig.source === "btc" ? await getBtcMm(a.subscriberId === null ? "owner" : `sub-${a.subscriberId}`) : null;
    const mmPlan = mm ? planBtcMm(mm, sig.pattern, sig.side, sig.signalLeverage ?? null) : null;
    const t = await createTrade({
      account_id: a.id, source: sig.source, source_signal_id: sig.sourceSignalId, symbol: sig.symbol, side: sig.side,
      // Nihilist manages its own exits (break-even +5%, trailing from +15%, holding time) by commands:
      // the account's take is not applied to it (owner 2026-11-03).
      // Nihilist: the take of its strategy (none when Nihilist leads); CAB: the account's take.
      pattern: sig.pattern, env: a.env, take_pct: mm ? null : mgmt ? (mgmt.id === "source" ? null : mgmt.take) : takeFor(a.strategy, sig.symbol), signal_at: new Date(sig.signalAt),
      received_at: new Date(sig.receivedAt), stop_price: sig.stop, mgmt: mgmt?.id ?? null,
      max_hold_h: cabRealPolicy?.maxHoldH ?? sig.maxHoldH ?? null,
    });
    if (!t) return; // already handled
    try {
      if (nhSettings && nhSettings.sides !== "both" && nhSettings.sides !== sig.side) return skip(rt, t, "side_disabled", false);
      if (mmPlan && "skip" in mmPlan) return skip(rt, t, mmPlan.skip, false);
      // The owner's per-bot on/off is checked in entryAllowed (owner 2026-11-06); src.enabled is no longer a gate.
      if (now() - sig.releasedAt > SIGNAL_TTL_MS) return skip(rt, t, "stale");
      if (sig.source === "cab" && a.strategy.patterns && (!sig.pattern || !a.strategy.patterns.has(sig.pattern))) return skip(rt, t, "pattern_not_in_strategy", false);
      if (!mapped) return skip(rt, t, "no_contract", true, `${exSymbol(sigIn.symbol)} на BingX не найден ни с каким числом нулей`);
      if (sig.symbol !== sigIn.symbol) {
        await event(a.id, t, "symbol_mapped", { from: sigIn.symbol, to: sig.symbol, factor: mapped.factor, sourceStop: sigIn.stop, stop: sig.stop });
        factors.set(t.id, mapped.factor);
      }
      if (await symbolBusy(a.id, sig.symbol, sig.side, t.id)) return skip(rt, t, "already_in_position");
      // Owner 2026-11-14: Bitcoin is Bitcoin MM's — its leverage from its settings; BTC from CAB / Nihilist as any coin (10x).
      const plan = mmPlan && !("skip" in mmPlan) ? mmPlan : null;
      const leverage = plan ? plan.leverage : LEVERAGE;

      // Hedge mode once per account (checked again after a failure).
      if (!rt.hedge) {
        rt.hedge = await rt.ex.ensureHedgeMode("entry").catch(() => false);
        if (!rt.hedge) return skip(rt, t, "one_way_mode");
      }
      const [c, q, bal] = await Promise.all([
        rt.ex.contract(sig.symbol, "entry"), rt.ex.ticker(sig.symbol, "entry"), rt.ex.balance("entry"),
        rt.ex.ensureIsolated(sig.symbol, posSide(sig.side), leverage, "entry"),
      ]);
      const price = sig.side === "long" ? q.ask : q.bid;
      if (!stopValid(sig.side, sig.stop, price)) return skip(rt, t, "stop_beyond_price", true, `цена ${fmt(price)}, стоп ${fmt(sig.stop)}`);
      // Owner 2026-12-22 (INIT #1768: BingX 0.196 while the market traded 0.232): the same coin cannot differ between
      // exchanges by percents — when BingX is more than 3 % from the price the source saw at the signal, the contract
      // is not the coin the source analysed (or its price is broken): no entry, both prices to the owner.
      if (sig.refPrice && Math.abs(price - sig.refPrice) / sig.refPrice > PRICE_MISMATCH) {
        return skip(rt, t, "price_mismatch", true,
          `цена BingX ${fmt(price)}, у источника ${fmt(sig.refPrice)} (${((price / sig.refPrice - 1) * 100).toFixed(1)}%) — похоже, на BingX под этим тикером другой актив`);
      }
      // A wrong number of zeros would put the stop absurdly far: never trade on it.
      if (sig.symbol !== sigIn.symbol && Math.abs(price - sig.stop) / price > 0.5) {
        return skip(rt, t, "symbol_scale_mismatch", true, `${sigIn.symbol} → ${sig.symbol}: цена ${fmt(price)}, стоп после пересчёта ${fmt(sig.stop)}`);
      }
      // The owner's account takes Nihilist's own size; a subscriber keeps the size of their cabinet.
      // Owner 2026-12-11: CAB «По паттернам» — the pattern's own size when one is set, else the general size.
      const patternSize = !plan && sig.source === "cab" && a.strategy.name === "patterns" && sig.pattern
        ? (await getPatternSizes(sizeScope(a.subscriberId)).catch(() => ({} as Record<string, never>)))[sig.pattern] ?? null
        : null;
      const margin = plan
        ? marginFor({ ...a, allocation: plan.alloc }, bal.equity)
        : patternSize ? marginFor({ ...a, allocation: patternSize }, bal.equity)
        : a.subscriberId === null ? marginFor({ ...a, allocation: { mode: src.allocationMode, value: src.allocationValue } }, bal.equity) : marginFor(a, bal.equity);
      // Owner 2026-12-06: the bot's limit on the position (CAB 5 000, Nihilist 10 000; BTC has its own size). Over it the
      // trade is not opened and the account holder is told to change the size; checked again at every signal.
      const breach = plan ? null : positionOverLimit(sig.source, margin, leverage);
      if (breach) return limitPause(rt, t, breach, margin, leverage);
      if (!(margin > 0) || margin > bal.available) return skip(rt, t, "no_funds", true, `нужно ${margin.toFixed(2)}, свободно ${fmt(bal.available)}`);
      // The exchange's cap on position value at this leverage (101209): the size is cut to it, never rejected.
      const cap = await rt.ex.maxPositionValue(sig.symbol, posSide(sig.side), "entry").catch(() => null);
      const wanted = margin * leverage;
      const capped = cap !== null && wanted > cap * 0.98;
      const size = entryQuantity({ marginUsd: capped ? (cap! * 0.98) / leverage : margin, leverage }, price, c);
      if (capped) await event(a.id, t, "size_capped", { wanted, cap });
      await updateTrade(t.id, { leverage });
      if ("error" in size) return skip(rt, t, size.error);
      // Bitcoin MM: the margin reserve — when liquidation would come before the stop and the top-up is more than
      // the user allowed, the trade is not opened (owner 2026-11-14), with how much is missing.
      if (plan && mm && mm.reserve !== null) {
        const need = reserveNeeded({ side: sig.side, entry: price, stop: sig.stop, qty: Number(size.qty), leverage });
        if (need > mm.reserve) {
          return skip(rt, t, "reserve_short", true,
            `нужно долить ≈${need.toFixed(2)} USDT, запас ${mm.reserve.toFixed(2)} — увеличьте запас на ${(need - mm.reserve).toFixed(2)} или уменьшите плечо`);
        }
      }

      const baseCid = clientId(rt, sig.sourceSignalId);
      // Owner 2026-12-11: up to ENTRY_ATTEMPTS IOC orders, each at the fresh price +0.5 %, never above the entry
      // limit (a tenth of the way to the stop, 0.5–1.5 % from the price at the signal). Each attempt has its own id.
      const priceLimit = entryPriceLimit(sig.side, price, sig.stop);
      let order: Order | null = null;
      // Recheck after exchange preparation; a pause also stops work queued before the click.
      if (!await deps.entryAllowed(a, sig.releasedAt, sig.source).catch(() => false)) {
        return skip(rt, t, "account_paused", false);
      }
      let quote = q;
      let lastAsk = price;
      for (let attempt = 1; attempt <= ENTRY_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          await new Promise((r) => setTimeout(r, 300));
          quote = await rt.ex.ticker(sig.symbol, "entry");
          lastAsk = sig.side === "long" ? quote.ask : quote.bid;
          const beyond = sig.side === "long" ? lastAsk > priceLimit.limit : lastAsk < priceLimit.limit;
          if (beyond || !stopValid(sig.side, sig.stop, lastAsk)) break; // ran away (or through the stop): no chase
        }
        const cid = attempt === 1 ? baseCid : `${baseCid}r${attempt}`;
        const params = {
          symbol: exSymbol(sig.symbol), side: openSide(sig.side), positionSide: posSide(sig.side), type: "LIMIT", timeInForce: "IOC",
          price: entryLimitPrice(sig.side, quote, c, priceLimit.limit), quantity: size.qty, clientOrderId: cid,
          stopLoss: JSON.stringify({ type: "STOP_MARKET", stopPrice: Number(stopAt(sig.side, sig.stop, c)), workingType: TRIGGER_PRICE }),
        };
        await updateTrade(t.id, { client_order_id: cid, entry_sent_at: new Date(now()) });
        order = null;
        try {
          order = await rt.ex.placeOrder(params, "entry");
        } catch (e) {
          if (!(e instanceof BingXError) || !e.ambiguous) return fail(rt, t, "entry_rejected", e instanceof Error ? e.message : "");
          // The order may be on the exchange: look for it by its id, never send a second one.
          for (let i = 0; i < 4 && !order; i++) {
            await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
            order = await rt.ex.queryOrder(sig.symbol, { clientOrderId: cid }, "entry").catch(() => null);
          }
          if (!order) {
            await updateTrade(t.id, { status: "unknown", reason: "entry_ambiguous" });
            await event(a.id, t, "entry_ambiguous", { message: e.message });
            return; // the reconciler adopts the position if it exists, else fails the trade
          }
        }
        const sent: Order = order!;
        if (!(sent.executedQty > 0) || !["FILLED", "PARTIALLY_FILLED"].includes(sent.status)) {
          const again: Order | null = sent.orderId ? await rt.ex.queryOrder(sig.symbol, { orderId: sent.orderId }, "entry").catch(() => null) : null;
          if (again) order = again;
        }
        if (order!.executedQty > 0) break;
        await event(a.id, t, "entry_not_filled", { attempt, limit: params.price, ask: lastAsk });
      }
      if (!order) return fail(rt, t, "not_filled", `допуск ${(priceLimit.pct * 100).toFixed(1)}% от ${fmt(price)}, цена ${fmt(lastAsk)}`);
      await updateTrade(t.id, { entry_order_id: order.orderId || null });
      if (!(order.executedQty > 0)) return fail(rt, t, "not_filled", `допуск ${(priceLimit.pct * 100).toFixed(1)}% от ${fmt(price)}, цена ${fmt(lastAsk)}`);
      await event(a.id, t, "entry_filled", { orderId: order.orderId, qty: order.executedQty, avg: order.avgPrice });
      await protectNow(rt, t.id);
    } catch (e) {
      log("executor: entry failed", e);
      const cur = await tradeById(t.id);
      if (cur && cur.entry_sent_at) {
        // An order may exist: let the reconciler decide from the exchange.
        await updateTrade(t.id, { status: "unknown", reason: "entry_error" });
        await event(a.id, t, "entry_error", { message: errText(e) });
        if (e instanceof BingXError && e.kind === "rate") {
          const until = Number(/unblocked after (\d{13})/.exec(e.message)?.[1]);
          const when = Number.isFinite(until) ? ` до ${new Date(until).toISOString().slice(11, 19)} UTC` : "";
          await say(rt, `${head(rt, cur)}\nВход отправлен вместе со стопом. BingX временно ограничил частоту запросов${when}: проверка стопа, маржи и тейка отложена.\nБот закончит её сам, как только ограничение снимется (сверка каждые 20 с).`);
        } else {
          await say(rt, `${head(rt, cur)}\nОрдер на вход отправлен, но настройка позиции прервалась: ${errText(e)}\nБот сверит позицию с биржей и закончит защиту в течение минуты.`);
        }
      } else if (cur) {
        await fail(rt, cur, "error", e instanceof Error ? e.message.slice(0, 160) : "");
      }
    }
  }

  // ---------------- protection after the fill ----------------
  /**
   * Owner 2026-12-18 (SIREN #1703: BingX answered the open-orders question with an empty body right after the fill,
   * the protection broke off and the margin came 71 s later from the reconcile pass): the protection is retried at
   * once — up to 4 tries 2 s apart — instead of waiting for the pass. A rate block or the last failure goes on to the
   * caller (the reconcile pass then finishes it).
   */
  async function protectNow(rt: Runtime, id: number): Promise<void> {
    for (let i = 0; ; i++) {
      try { await protect(rt, (await tradeById(id))!, true); return; } catch (e) {
        if (i >= 3 || (e instanceof BingXError && e.kind === "rate")) throw e;
        await event(rt.acct.id, (await tradeById(id))!, "protect_retry", { attempt: i + 1, message: errText(e) });
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  async function protect(rt: Runtime, t: Trade, announce: boolean): Promise<void> {
    const pos = await findPosition(rt, t);
    if (!pos) { await updateTrade(t.id, { status: "closing" }); return; } // closed already (stop in the first seconds): reconcile books it
    let cur = await updateTrade(t.id, {
      status: "open", qty: pos.qty, initial_qty: t.initial_qty ?? pos.qty, entry_price: pos.avgPrice,
      opened_at: t.opened_at ?? new Date(now()), liquidation_price: pos.liquidationPrice, margin: pos.margin,
    });
    // The stop is attached to the entry order, so the margin comes first: the time with liquidation before the stop
    // is only the time of this one request — no other question to BingX is asked before it.
    const kept = await keepLiquidationBeyondStop(rt, cur, pos);
    if (!kept) return;
    const added = kept.added;
    const p = kept.pos;
    cur = kept.trade;
    await ensureStop(rt, cur, p);
    cur = (await tradeById(t.id))!;
    if (cur.status !== "open") return;
    await ensurePartialTake(rt, cur, p).catch(async (e) => event(rt.acct.id, cur, "partial_take_error", { message: errText(e) }));
    let takeError = "";
    if (cur.take_pct) {
      try { await ensureTake(rt, cur, p); } catch (e) {
        takeError = errText(e);
        await event(rt.acct.id, cur, "take_error", { message: takeError });
      }
    }
    cur = (await tradeById(t.id))!;
    await event(rt.acct.id, cur, "opened", { entry: cur.entry_price, qty: cur.qty, stop: cur.stop_price, take: cur.take_price, liq: cur.liquidation_price, added });
    if (announce) {
      const capEv = await pool.query("SELECT detail FROM ex_events WHERE trade_id = $1 AND kind = 'size_capped' ORDER BY id DESC LIMIT 1", [cur.id]).catch(() => ({ rows: [] as any[] }));
      const capDetail = capEv.rows[0]?.detail as { wanted?: number; cap?: number } | undefined;
      const capNote = capDetail?.cap ? `Размер урезан до лимита биржи для этого плеча: позиция до ${fmt(capDetail.cap)} USDT (хотели ${fmt(capDetail.wanted)})` : "";
      const mapEv = await pool.query("SELECT detail FROM ex_events WHERE trade_id = $1 AND kind = 'symbol_mapped' ORDER BY id DESC LIMIT 1", [cur.id]).catch(() => ({ rows: [] as any[] }));
      const mapDetail = mapEv.rows[0]?.detail as { from?: string; to?: string; factor?: number } | undefined;
      const mapNote = mapDetail?.from ? `Сигнал по ${mapDetail.from.replace(/USDT$/, "")}, на BingX — ${String(mapDetail.to).replace(/USDT$/, "")}: цены пересчитаны (×${mapDetail.factor})` : "";
      const late = cur.entry_sent_at ? (cur.entry_sent_at.getTime() - cur.received_at.getTime()) / 1000 : null;
      await say(rt, [
        `${head(rt, cur)}`,
        `Открыт ${cur.side === "long" ? "лонг" : "шорт"}: вход ${fmt(cur.entry_price)}, объём ${fmt(cur.qty)}`,
        `Стоп ${fmt(cur.stop_price)} (${pct(movePct(cur.side, cur.entry_price!, cur.stop_price!))}) · ликвидация ${fmt(cur.liquidation_price)}`,
        `Маржа ${fmt(cur.margin, 4)}${added ? ` (долито ${added.toFixed(2)})` : ""} · плечо ${cur.leverage ?? LEVERAGE}x`,
        capNote,
        mapNote,
        cur.take_price ? `Тейк ${fmt(cur.take_price)} (+${cur.take_pct}%)`
          : takeError ? `Тейк +${cur.take_pct}% не выставлен: ${takeError}. Бот повторит через 20 с`
          : cur.mgmt && cur.mgmt !== "source" ? "" : "Тейка нет: выход по стопу и командам источника",
        cur.source === "btc" ? "Ведёт Bitcoin MM: 50% на цели 1 и стоп в безубыток, остаток на цели 2, время удержания"
          : cur.mgmt && cur.mgmt !== "source" ? `Ведёт торговый бот: ${tradeMgmt(cur)?.label ?? cur.mgmt}` : cur.mgmt === "source" ? "Ведёт Нигилист: его стопы и закрытия" : "",
        late !== null ? `Ордер отправлен через ${late.toFixed(1)} с после получения сигнала` : "",
      ].filter(Boolean).join("\n"));
    }
  }

  /**
   * Liquidation must stay beyond the stop for the whole life of the position, not only at the open:
   * funding fees and fees are taken from the isolated margin and pull the liquidation price towards
   * the stop (BingX "SL Failure Warning", owner 2026-11-07, GTCUSDT). Add isolated margin (no cap,
   * owner rule) or close. Returns null when the position was closed.
   */
  async function keepLiquidationBeyondStop(rt: Runtime, t: Trade, pos: Position): Promise<{ trade: Trade; pos: Position; added: number } | null> {
    if (!t.stop_price) return { trade: t, pos, added: 0 };
    const c = await rt.ex.contract(t.symbol, "protect");
    let added = 0;
    let p = pos;
    for (let i = 0; i < 3; i++) {
      const amount = topUpAmount({
        side: t.side, qty: p.qty, stop: t.stop_price, liquidation: p.liquidationPrice, entry: p.avgPrice,
        minIncrease: p.minIncreaseMargin, pricePrecision: c.pricePrecision,
      });
      if (Number(amount) <= 0) break;
      const bal = await rt.ex.balance("protect");
      if (Number(amount) > bal.available) {
        await event(rt.acct.id, t, "margin_add_impossible", { amount, available: bal.available, liquidation: p.liquidationPrice, stop: t.stop_price });
        await say(rt, `${head(rt, t)}\nЛиквидация раньше стопа, а свободной маржи не хватает: нужно долить ${amount} USDT, свободно ${fmt(bal.available)}.\nПозиция закрывается по рынку.`);
        await closeMarket(rt, t, "no_margin_for_stop");
        return null;
      }
      try {
        await rt.ex.addMargin(t.symbol, posSide(t.side), amount, "protect");
      } catch (e) {
        // Owner 2026-11-09 (US): the position opened but BingX refused the top-up — the position is closed.
        // A rate limit or a lost answer is not a refusal: the next pass (20 s) tries again.
        if (!(e instanceof BingXError) || e.kind === "rate" || e.ambiguous) throw e;
        await event(rt.acct.id, t, "margin_add_failed", { amount, message: errText(e), liquidation: p.liquidationPrice, stop: t.stop_price });
        await say(rt, `${head(rt, t)}\nBingX не принял доливку маржи ${amount} USDT (${errText(e)}): ликвидация осталась раньше стопа.\nПозиция закрывается по рынку.`);
        await closeMarket(rt, t, "no_margin_for_stop");
        return null;
      }
      added += Number(amount);
      await event(rt.acct.id, t, "margin_added", { amount, liquidationBefore: p.liquidationPrice });
      const again = await findPosition(rt, t);
      if (!again) break;
      p = again;
    }
    if (!liquidationSafe(t.side, p.liquidationPrice, t.stop_price, p.avgPrice)) { await closeMarket(rt, t, "liquidation_before_stop"); return null; }
    const trade = added > 0 || p.liquidationPrice !== t.liquidation_price
      ? await updateTrade(t.id, { margin_added: (t.margin_added ?? 0) + added, liquidation_price: p.liquidationPrice, margin: p.margin })
      : t;
    return { trade, pos: p, added };
  }

  /**
   * Owner 2026-11-25: the margin added to keep liquidation beyond the stop is taken back once the stop stands
   * at or past the bot's own entry (break-even, trailing) — then it only sits locked. Only what the bot added
   * (margin_added), never the position's own margin, and only as much as keeps liquidation beyond the stop
   * (releaseAmount). A refusal by BingX is kept once an hour and tried again later; the position is untouched.
   */
  async function releaseAddedMargin(rt: Runtime, t: Trade, pos: Position): Promise<void> {
    if (!(t.margin_added > 0) || t.stop_price === null || !t.entry_price) return;
    const d = t.side === "long" ? 1 : -1;
    if (d * (t.stop_price - t.entry_price) < 0) return; // the stop is not at break-even yet
    const c = await rt.ex.contract(t.symbol, "protect");
    const amount = releaseAmount({
      side: t.side, qty: pos.qty, stop: t.stop_price, liquidation: pos.liquidationPrice, entry: pos.avgPrice,
      added: t.margin_added, pricePrecision: c.pricePrecision,
    });
    if (Number(amount) <= 0) return;
    const refused = await pool.query(
      "SELECT 1 FROM ex_events WHERE trade_id = $1 AND kind = 'margin_release_failed' AND created_at > now() - interval '1 hour' LIMIT 1", [t.id],
    ).catch(() => ({ rowCount: 1 }));
    if (refused.rowCount) return;
    try {
      await rt.ex.reduceMargin(t.symbol, posSide(t.side), amount, "protect");
    } catch (e) {
      if (!(e instanceof BingXError) || e.kind === "rate") throw e;
      if (e.ambiguous) {
        // The answer was lost: did the margin go down? If not, the next pass asks again.
        const again = await findPosition(rt, t);
        if (!again || again.margin === null || pos.margin === null || again.margin > pos.margin - Number(amount) / 2) return;
      } else {
        await event(rt.acct.id, t, "margin_release_failed", { amount, message: errText(e), liquidation: pos.liquidationPrice, stop: t.stop_price });
        return;
      }
    }
    const p = (await findPosition(rt, t)) ?? pos;
    const cur = await updateTrade(t.id, {
      margin_added: Math.max(0, Math.round((t.margin_added - Number(amount)) * 100) / 100), margin: p.margin, liquidation_price: p.liquidationPrice,
    });
    await event(rt.acct.id, cur, "margin_released", { amount, liquidationBefore: pos.liquidationPrice, liquidation: p.liquidationPrice, stop: cur.stop_price });
    const asset = rt.acct.env === "vst" ? "VST" : "USDT";
    await say(rt, `${head(rt, cur)}\nСтоп уже в безубытке — долитая маржа выведена обратно: ${amount} ${asset}\nСтоп ${fmt(cur.stop_price)} · ликвидация теперь ${fmt(p.liquidationPrice)}`);
  }

  async function protectiveOrders(rt: Runtime, t: Trade): Promise<{ stops: Order[]; takes: Order[] }> {
    const list = await rt.ex.openOrders(t.symbol, "protect");
    const mine = list.filter((o) => o.positionSide === posSide(t.side) && o.side === closeSide(t.side));
    return { stops: mine.filter((o) => o.type === "STOP_MARKET" || o.type === "STOP"), takes: mine.filter((o) => o.type === "TAKE_PROFIT_MARKET" || o.type === "TAKE_PROFIT") };
  }

  async function placeStop(rt: Runtime, t: Trade, qty: number, stop: number): Promise<Order> {
    const c = await rt.ex.contract(t.symbol, "protect");
    return rt.ex.placeOrder({
      symbol: exSymbol(t.symbol), side: closeSide(t.side), positionSide: posSide(t.side), type: "STOP_MARKET",
      quantity: decimalAt(qty, c.quantityPrecision, "floor"), stopPrice: stopAt(t.side, stop, c), workingType: TRIGGER_PRICE,
    }, "protect");
  }

  /** The stop on BingX covers what is left after a partial filled on the exchange (new first, then the old goes). */
  async function resizeStop(rt: Runtime, t: Trade, pos: Position): Promise<void> {
    const c = await rt.ex.contract(t.symbol, "protect");
    const { stops } = await protectiveOrders(rt, t);
    if (stops.length && stops.every((o) => Math.abs(o.qty - pos.qty) < 10 ** -c.quantityPrecision / 2)) return;
    await placeStop(rt, t, pos.qty, t.stop_price!);
    for (const o of stops) await rt.ex.cancelOrder(t.symbol, o.orderId);
  }

  async function ensureStop(rt: Runtime, t: Trade, pos: Position): Promise<void> {
    const { stops } = await protectiveOrders(rt, t);
    if (stops.length) {
      // Owner 2026-11-16: the stop on BingX is the source's stop, on the last price. A stop on the mark price
      // (placed before) or at another level is replaced: the new one first, never a moment without a stop.
      const c = await rt.ex.contract(t.symbol, "protect");
      const want = Number(stopAt(t.side, t.stop_price!, c));
      const tick = 10 ** -c.pricePrecision;
      const synced = stops.every((o) => o.workingType !== "MARK_PRICE" && o.workingType !== "INDEX_PRICE" && o.stopPrice !== null && Math.abs(o.stopPrice - want) < tick / 2);
      if (synced) return;
      await placeStop(rt, t, pos.qty, t.stop_price!);
      for (const o of stops) await rt.ex.cancelOrder(t.symbol, o.orderId);
      await event(rt.acct.id, t, "stop_resynced", { stop: want, was: stops.map((o) => ({ stop: o.stopPrice, trigger: o.workingType })) });
      return;
    }
    const q = await rt.ex.ticker(t.symbol, "protect");
    const price = t.side === "long" ? q.bid : q.ask;
    // The stop is already passed: close at market, named like a fill of that stop.
    if (!stopValid(t.side, t.stop_price!, price)) { await closeMarket(rt, t, "stop_market"); return; }
    await placeStop(rt, t, pos.qty, t.stop_price!);
    await event(rt.acct.id, t, "stop_placed", { stop: t.stop_price });
  }

  async function ensureTake(rt: Runtime, t: Trade, pos: Position): Promise<void> {
    if (!t.take_pct || !t.entry_price) return;
    const { takes } = await protectiveOrders(rt, t);
    // Owner 2026-11-16: a take on the mark price (placed before) is replaced by one on the last price.
    if (takes.length && takes.every((o) => o.workingType !== "MARK_PRICE" && o.workingType !== "INDEX_PRICE")) return;
    const c = await rt.ex.contract(t.symbol, "protect");
    const tp = takePrice(t.side, t.entry_price, t.take_pct, c);
    for (const o of takes) await rt.ex.cancelOrder(t.symbol, o.orderId);
    await rt.ex.placeOrder({
      symbol: exSymbol(t.symbol), side: closeSide(t.side), positionSide: posSide(t.side), type: "TAKE_PROFIT_MARKET",
      quantity: decimalAt(pos.qty, c.quantityPrecision, "floor"), stopPrice: tp, workingType: TRIGGER_PRICE,
    }, "protect");
    await updateTrade(t.id, { take_price: Number(tp) });
  }

  /**
   * Owner 2026-12-18: the bot's own partial (e.g. 50% at +10%) sits on BingX from the open as a take on the last price
   * for that share — it fills even when the bot is slow, restarting or BingX answers late. The bot then only follows
   * up (break-even, stop resized). Market partial stays as the fallback when no such order is on the exchange.
   */
  function partialTarget(t: Trade, c: { pricePrecision: number; quantityPrecision: number }): { price: string; qty: string } | null {
    if (!ownMgmt(t) || t.partial_done || !t.entry_price || !t.initial_qty) return null;
    const m = tradeMgmt(t);
    if (!m?.partial) return null;
    const price = m.partial.price
      ? decimalAt(m.partial.price, c.pricePrecision, t.side === "long" ? "ceil" : "floor")
      : decimalAt(t.entry_price * (1 + (t.side === "long" ? 1 : -1) * m.partial.at / 100), c.pricePrecision, t.side === "long" ? "ceil" : "floor");
    const qty = decimalAt(t.initial_qty * m.partial.share, c.quantityPrecision, "floor");
    return Number(qty) > 0 ? { price, qty } : null;
  }
  async function ensurePartialTake(rt: Runtime, t: Trade, pos: Position): Promise<void> {
    const c = await rt.ex.contract(t.symbol, "protect");
    const want = partialTarget(t, c);
    if (!want || pos.qty <= Number(want.qty)) return;
    const { takes } = await protectiveOrders(rt, t);
    const tick = 10 ** -c.pricePrecision;
    const ok = takes.some((o) => o.stopPrice !== null && Math.abs(o.stopPrice - Number(want.price)) < tick / 2 && Math.abs(o.qty - Number(want.qty)) < 10 ** -c.quantityPrecision / 2);
    if (ok) return;
    await rt.ex.placeOrder({
      symbol: exSymbol(t.symbol), side: closeSide(t.side), positionSide: posSide(t.side), type: "TAKE_PROFIT_MARKET",
      quantity: want.qty, stopPrice: want.price, workingType: TRIGGER_PRICE,
    }, "protect");
    for (const o of takes) await rt.ex.cancelOrder(t.symbol, o.orderId);
    await event(rt.acct.id, t, "partial_take_placed", { price: Number(want.price), qty: Number(want.qty) });
  }

  const isCabImpulseBuy = (t: Trade) => t.source === "cab" && t.pattern === "impulse_buy";
  type CabImpulseCoreExitState = { coreExitAt: number | null; movedByCommandAfter: boolean };
  const cabImpulseCoreExitState = new Map<number, CabImpulseCoreExitState>();

  async function cabImpulseCoreExitStatus(t: Trade): Promise<CabImpulseCoreExitState | null> {
    if (!isCabImpulseBuy(t)) return null;
    const remembered = cabImpulseCoreExitState.get(t.id);
    if (remembered) return remembered;
    try {
      const result = await pool.query<{ core_exit_at: Date | null; moved_by_command_after: boolean }>(
        `WITH core AS (
           SELECT max(created_at) AS core_exit_at FROM ex_events
           WHERE trade_id = $1 AND kind = 'partial_close_sent'
             AND detail->>'reason' = 'source:core_exit'
         )
         SELECT core_exit_at,
           CASE WHEN core_exit_at IS NULL THEN false ELSE EXISTS (
             SELECT 1 FROM ex_events e
             WHERE e.trade_id = $1 AND e.kind = 'command'
               AND e.detail->>'type' = 'move_stop'
               AND e.created_at > core.core_exit_at
           ) END AS moved_by_command_after
         FROM core`,
        [t.id],
      );
      const row = result.rows[0];
      if (!row?.core_exit_at) return { coreExitAt: null, movedByCommandAfter: false };
      const state = {
        coreExitAt: new Date(row.core_exit_at).getTime(),
        movedByCommandAfter: row.moved_by_command_after,
      };
      cabImpulseCoreExitState.set(t.id, state);
      return state;
    } catch (error) {
      log("executor: CAB impulse_buy core-exit state unavailable", error);
      return null;
    }
  }

  async function replaceStop(
    rt: Runtime,
    t: Trade,
    newStop: number,
    why: string,
    options: { notify?: boolean; closeOnInvalid?: boolean } = {},
  ): Promise<void> {
    const pos = await findPosition(rt, t);
    if (!pos) return;
    const q = await rt.ex.ticker(t.symbol, "protect");
    const price = t.side === "long" ? q.bid : q.ask;
    const kind: StopKind = stopKindFor(why, t.side, t.entry_price, newStop);
    if (!stopValid(t.side, newStop, price)) {
      if (options.closeOnInvalid === false) {
        log("executor: CAB impulse_buy break-even stop already passed; kept the existing stop", {
          tradeId: t.id,
          symbol: t.symbol,
        });
        return;
      }
      // The new stop is already behind the price: close at market, named like a fill of that stop.
      await updateTrade(t.id, { stop_price: newStop, stop_kind: kind });
      await closeMarket(rt, (await tradeById(t.id))!, "stop_market");
      return;
    }
    const { stops } = await protectiveOrders(rt, t);
    await placeStop(rt, t, pos.qty, newStop); // new first: never a moment without a stop
    for (const o of stops) await rt.ex.cancelOrder(t.symbol, o.orderId);
    const cur = await updateTrade(t.id, { stop_price: newStop, stop_kind: kind });
    await event(rt.acct.id, cur, "stop_moved", { stop: newStop, why, kind });
    if (options.notify !== false) {
      await say(rt, `${head(rt, cur)}\n${stopMoveLine(kind, movePct(cur.side, cur.entry_price!, newStop), cur.source)}\nНовый стоп: ${fmt(newStop)}`);
    }
  }

  async function ensureCabImpulseCoreExitBreakEven(rt: Runtime, trade: Trade): Promise<void> {
    if (!isCabImpulseBuy(trade)) return;
    const coreExit = await cabImpulseCoreExitStatus(trade);
    if (!coreExit?.coreExitAt || coreExit.movedByCommandAfter) return;
    const current = await tradeById(trade.id);
    if (!current || current.status !== "open" || !current.entry_price || current.stop_price === null) return;
    if (Math.abs(current.stop_price - current.entry_price) < 1e-12) return;
    await replaceStop(rt, current, current.entry_price, "breakeven", { closeOnInvalid: false });
  }

  /** Market close of all (or `qty` of) the position. Booking happens in finalize(). */
  async function closeMarket(rt: Runtime, t: Trade, reason: string, qty?: number): Promise<void> {
    const pos = await findPosition(rt, t);
    if (!pos) { await updateTrade(t.id, { status: "closing", pending_close_reason: t.pending_close_reason ?? reason }); await finalize(rt, (await tradeById(t.id))!); return; }
    const c = await rt.ex.contract(t.symbol, "protect");
    const amount = qty === undefined ? pos.qty : Math.min(qty, pos.qty);
    const full = qty === undefined || amount >= pos.qty - 10 ** -c.quantityPrecision / 2;
    if (full) await updateTrade(t.id, { status: "closing", pending_close_reason: reason });
    await rt.ex.placeOrder({
      symbol: exSymbol(t.symbol), side: closeSide(t.side), positionSide: posSide(t.side), type: "MARKET",
      quantity: decimalAt(amount, c.quantityPrecision, "floor"),
    }, "protect");
    await event(rt.acct.id, t, full ? "close_sent" : "partial_close_sent", { reason, qty: amount });
    if (full) { await finalize(rt, (await tradeById(t.id))!); return; }
    if (isCabImpulseBuy(t) && reason.toLowerCase() === "source:core_exit") {
      cabImpulseCoreExitState.set(t.id, { coreExitAt: now(), movedByCommandAfter: false });
    }
    // Partial: resize the stop and the take to what is left.
    const left = await findPosition(rt, t);
    if (!left) return;
    const { stops, takes } = await protectiveOrders(rt, t);
    for (const o of [...stops, ...takes]) await rt.ex.cancelOrder(t.symbol, o.orderId);
    let cur = await updateTrade(t.id, { qty: left.qty });
    await placeStop(rt, cur, left.qty, cur.stop_price!);
    if (cur.take_pct) await ensureTake(rt, cur, left);
    await ensureCabImpulseCoreExitBreakEven(rt, cur);
    cur = await tradeById(t.id) ?? cur;
    const q = await rt.ex.ticker(t.symbol, "normal").catch(() => null);
    const at = q && cur.entry_price ? movePct(cur.side, cur.entry_price, q.last) : null;
    await say(rt, [
      `${head(rt, cur)}`,
      `${closeLine(reason, { source: cur.source })}: закрыто ${fmt(amount)} из ${fmt(cur.initial_qty)}${at !== null ? ` при ${pct(at)} от входа` : ""}.`,
      `Осталось ${fmt(left.qty)}, стоп ${fmt(cur.stop_price)} (${pct(movePct(cur.side, cur.entry_price!, cur.stop_price!))} от входа).`,
    ].join("\n"));
  }

  /** Books a position that is gone from the exchange: real exit from the fills. */
  const goneSince = new Map<number, number>();
  async function finalize(rt: Runtime, t: Trade): Promise<void> {
    if (t.status === "closed") return;
    const pos = await findPosition(rt, t, "normal");
    if (pos) { goneSince.delete(t.id); return; } // still open
    // Owner 2026-11-17 (AGT, HANA): the wait for BingX's histories counts from the moment the position was first
    // seen gone — not from the trade's last update (hours earlier), which booked them at once as «вручную».
    if (!goneSince.has(t.id)) goneSince.set(t.id, now());
    const waited = now() - goneSince.get(t.id)!;
    const since = (t.opened_at ?? t.entry_sent_at ?? t.received_at).getTime() - 1_000;
    // Owner 2026-11-06 (a position closed by hand stayed "open"): when BingX keeps refusing the order
    // history while the position is gone, the trade is booked closed after 3 minutes without the exit price,
    // instead of hanging open forever and blocking the account.
    const histFail: { error: string | null } = { error: null };
    const hist = await rt.ex.history(t.symbol, since, "normal").catch((e) => {
      if (waited < 180_000) throw e;
      histFail.error = errText(e);
      return [] as Order[];
    });
    const histError = histFail.error;
    const closing = hist.filter((o) => o.positionSide === posSide(t.side) && o.side === closeSide(t.side) && o.executedQty > 0 && o.avgPrice > 0)
      .sort((a, b) => a.updateTime - b.updateTime);
    // Owner 2026-11-17 (AGT take, HANA stops booked «закрыта вручную, биржа не вернула цену»): with no closing order
    // in the order history, BingX's position history gives the close price; the reason then comes from the price
    // against the trade's own stop / take. «Вручную» only for a market close the bot did not send. Up to 10 minutes
    // of waiting for either before a close is booked without a price.
    let posClose: { closePrice: number; closedAt: number; realised: number | null } | null = null;
    if (!closing.length) {
      const ph = await rt.ex.closedPositions(t.symbol, since, "normal").catch(() => [] as Awaited<ReturnType<BingX["closedPositions"]>>);
      posClose = ph.filter((x) => x.positionSide === posSide(t.side)).sort((a, b) => b.closedAt - a.closedAt)[0] ?? null;
      if (!posClose && waited < 600_000) return; // both histories can lag: next pass
    }
    if (histError) await event(rt.acct.id, t, "history_unavailable", { message: histError });
    const qty = closing.reduce((s, o) => s + o.executedQty, 0);
    const exit = qty > 0 ? closing.reduce((s, o) => s + o.avgPrice * o.executedQty, 0) / qty : posClose?.closePrice ?? null;
    const last = closing[closing.length - 1];
    const type = (last?.type ?? "").toUpperCase();
    const entry = t.entry_price ?? exit ?? 0;
    // Named from what really happened: the order that closed it, why the stop stood there, the real exit.
    const lastPrice = last?.avgPrice ?? exit;
    const lastPct = lastPrice !== null && entry ? movePct(t.side, entry, lastPrice) : null;
    const byPrice = (): string | null => {
      if (lastPrice === null || !entry) return null;
      const d = t.side === "long" ? 1 : -1;
      if (t.stop_price !== null && d * (lastPrice - t.stop_price) <= Math.abs(t.stop_price) * 0.004) return stopCloseKey((t.stop_kind ?? "initial") as StopKind, lastPct);
      if (t.take_pct && lastPct !== null && lastPct >= t.take_pct - 0.4) return "take";
      return null;
    };
    const reason = type.includes("LIQ") ? "liquidation"
      : type.startsWith("TAKE_PROFIT") ? "take"
        : type.startsWith("STOP") || t.pending_close_reason === "stop_market" ? stopCloseKey((t.stop_kind ?? "initial") as StopKind, lastPct)
          : t.pending_close_reason ?? (last ? "manual" : byPrice() ?? "closed_unknown");
    const result = closing.length ? closing.reduce((s, o) => s + pnl(t.side, entry, o.avgPrice, o.executedQty), 0)
      : posClose ? (posClose.realised ?? (exit !== null && t.qty ? pnl(t.side, entry, exit, t.qty) : null)) : null;
    // Leftover protective (closing) orders of this side — never an entry order placed by hand (owner 2026-11-28).
    const open = await rt.ex.openOrders(t.symbol, "normal").catch(() => [] as Order[]);
    for (const o of open.filter((o) => o.positionSide === posSide(t.side) && o.side === closeSide(t.side) && /^(STOP|TAKE_PROFIT)/i.test(o.type))) {
      await rt.ex.cancelOrder(t.symbol, o.orderId);
    }
    // Owner 2026-11-17 (HANA came twice): only the pass that really closes the trade books it and reports it.
    const claimed = await pool.query("UPDATE ex_trades SET status = 'closed', updated_at = now() WHERE id = $1 AND status <> 'closed' RETURNING id", [t.id]);
    goneSince.delete(t.id);
    if (!claimed.rowCount) return;
    const cur = await updateTrade(t.id, {
      status: "closed", closed_at: new Date(last?.updateTime || posClose?.closedAt || now()), exit_price: exit, pnl: result,
      pnl_pct: exit !== null && entry ? movePct(t.side, entry, exit) : null, close_reason: reason,
    });
    await event(rt.acct.id, cur, "closed", { reason, exit, pnl: result });
    const asset = rt.acct.env === "vst" ? "VST" : "USDT";
    await say(rt, [
      `${head(rt, cur)} · ${cur.side === "long" ? "лонг" : "шорт"}`,
      `Позиция закрыта. ${closeLine(reason, { source: cur.source, takePct: cur.take_pct })}.`,
      `Сверка BingX подтверждена: позиции нет; запись убрана из «Открытых» (обновление в кабинете — до 15 секунд).`,
      `Вход ${fmt(cur.entry_price)} → выход ${fmt(last?.avgPrice ?? exit)}${closing.length > 1 ? ` (средний выход по всем частям ${fmt(exit)})` : ""}${!closing.length && posClose ? " (по истории позиций BingX)" : ""}`,
      resultLine(cur.pnl_pct, result, asset) + (cur.partial_done || closing.length > 1 ? " — с учётом частичных закрытий" : ""),
      histError ? `Цену выхода BingX не отдал (${histError}) — результат не посчитан, сверьте на бирже.` : "",
    ].filter(Boolean).join("\n"));
  }

  async function recordSourcePositionReview(
    rt: Runtime,
    t: Trade,
    cmd: CommandIn,
  ): Promise<{ exchangeState: "open" | "not_found" | "unavailable"; position: Position | null }> {
    let position: Position | null = null;
    let exchangeState: "open" | "not_found" | "unavailable" = "unavailable";
    let observationError: string | null = null;
    try {
      position = await findPosition(rt, t, "normal");
      exchangeState = position ? "open" : "not_found";
    } catch (error) {
      observationError = errText(error).slice(0, 160);
    }
    await event(rt.acct.id, t, "source_position_review", {
      commandId: cmd.commandId,
      commandType: cmd.type,
      sourceReason: cmd.reason,
      sourceAction: cmd.sourceAction ?? null,
      trackerStatus: cmd.trackerStatus ?? null,
      ledgerStatus: t.status,
      exchangeState,
      exchangeQty: position?.qty ?? null,
      exchangeLookup: "symbol_side",
      closeRequested: cmd.type === "cancel_entry" ||
        (cmd.type === "position_review" &&
          (sourceActionKind(cmd.sourceAction ?? "") === "close" || sourceActionKind(cmd.trackerStatus ?? "") === "close")),
      observedAt: new Date(now()).toISOString(),
      ...(observationError ? { observationError } : {}),
    });
    return { exchangeState, position };
  }

  const isSourceCancellation = (cmd: CommandIn) =>
    cmd.type === "cancel_entry" || (cmd.type === "position_review" &&
      (sourceActionKind(cmd.sourceAction ?? "") === "close" || sourceActionKind(cmd.trackerStatus ?? "") === "close"));

  // ---------------- commands from the source ----------------
  async function applyCommand(rt: Runtime, t: Trade, cmd: CommandIn): Promise<void> {
    if (cmd.seq !== null && cmd.seq <= t.last_command_seq) return; // already applied (or older)
    const done = () => cmd.seq === null ? Promise.resolve(t) : updateTradeCommandSequence(t.id, cmd.seq);
    const cancellation = isSourceCancellation(cmd);
    const reviewOnly = cmd.type === "position_review" && !cancellation;
    if (t.status === "closed") {
      if (reviewOnly || cancellation) await recordSourcePositionReview(rt, t, cmd);
      await done();
      return;
    }
    if (["skipped", "failed"].includes(t.status) && !cancellation) {
      if (reviewOnly) await recordSourcePositionReview(rt, t, cmd);
      await done();
      return;
    }
    await event(rt.acct.id, t, "command", { ...cmd });
    if (isCabImpulseBuy(t) && cmd.type === "move_stop") {
      const coreExit = await cabImpulseCoreExitStatus(t);
      if (coreExit?.coreExitAt) {
        cabImpulseCoreExitState.set(t.id, { ...coreExit, movedByCommandAfter: true });
      }
    }
    if (reviewOnly) {
      await recordSourcePositionReview(rt, t, cmd);
      await done();
      return;
    }
    if (cancellation) {
      // Owner 2026-11-09: a cancellation is booked as a cancellation (cancel:<reason>), never as an ordinary close.
      const reason = cancelKey(cmd.type === "position_review" ? (cmd.trackerStatus || cmd.sourceAction || cmd.reason) : cmd.reason);
      const originalStatus = t.status;
      const alreadyQueued = t.status === "closing" && sourcePending(t.pending_close_reason);
      const retryAsClosing = ["open", "closing", "skipped", "failed"].includes(t.status);
      const pending = alreadyQueued ? t : await updateTrade(t.id, {
        ...(retryAsClosing ? { status: "closing" as const } : {}),
        pending_close_reason: reason,
      });
      const observation = await recordSourcePositionReview(rt, t, cmd);
      if (observation.exchangeState === "open" && observation.position) {
        const current = await tradeById(t.id) ?? pending;
        const retryDue = !alreadyQueued || now() - t.updated_at.getTime() >= 60_000;
        if (retryDue) {
          const needsAdoption = current.status !== "closing" || !current.entry_price || !current.initial_qty;
          const closeTrade = needsAdoption ? await updateTrade(t.id, {
            status: "closing",
            pending_close_reason: reason,
            qty: observation.position.qty,
            initial_qty: current.initial_qty ?? observation.position.qty,
            entry_price: current.entry_price ?? observation.position.avgPrice,
            opened_at: current.opened_at ?? current.entry_sent_at ?? new Date(now()),
            liquidation_price: observation.position.liquidationPrice,
            margin: observation.position.margin,
          }) : current;
          await closeMarket(rt, closeTrade, reason);
        }
      } else if (observation.exchangeState === "not_found") {
        const current = await tradeById(t.id);
        if (current && ["open", "closing"].includes(originalStatus)) {
          await finalize(rt, current);
        } else if (current && ["skipped", "failed"].includes(originalStatus)) {
          await updateTrade(t.id, { status: originalStatus, pending_close_reason: null });
        } else if (current && ["opening", "unknown"].includes(originalStatus)) {
          const order = current.client_order_id
            ? await rt.ex.queryOrder(current.symbol, { clientOrderId: current.client_order_id }, "entry")
            : null;
          if (order && ["NEW", "PARTIALLY_FILLED"].includes(order.status) && order.orderId) {
            await rt.ex.cancelOrder(current.symbol, order.orderId, "entry");
          }
          if (order && order.executedQty > 0) {
            await updateTrade(t.id, {
              status: "closing",
              qty: order.executedQty,
              initial_qty: current.initial_qty ?? order.executedQty,
              entry_price: current.entry_price ?? (order.avgPrice > 0 ? order.avgPrice : null),
              opened_at: current.opened_at ?? current.entry_sent_at ?? new Date(order.time || now()),
            });
          } else if (!order || ["CANCELED", "CANCELLED", "REJECTED", "EXPIRED"].includes(order.status)) {
            await updateTrade(t.id, { status: "skipped", reason: "source_cancelled", pending_close_reason: null });
            await event(rt.acct.id, current, "skipped", { reason: "source_cancelled", sourceCancellation: true });
          }
        }
      }
      // unavailable remains pending; reconciliation retries against BingX.
      // Command-sequence writes do not touch updated_at, which paces close retries.
      await done();
      return;
    }
    // The bot takes profit itself on this Nihilist trade (its own take): Nihilist's closes are not followed, except a
    // close at the end of the holding time. Owner 2026-11-16 (ERA: Nihilist moved its stop to break-even, the bot
    // did not): Nihilist's stop moves ARE followed under every strategy — only when they tighten the stop.
    if (ownMgmt(t) && cmd.type === "close" && cmd.reason !== "expired") { await done(); return; }
    if (ownMgmt(t) && cmd.type === "move_stop" && cmd.stopPrice !== null && t.stop_price !== null && !tighter(t.side, await protectAtOwnEntry(t, cmd.stopPrice), t.stop_price)) { await done(); return; }
    if (cmd.type === "move_stop" && cmd.stopPrice !== null) {
      if (t.status === "open") await replaceStop(rt, t, await protectAtOwnEntry(t, cmd.stopPrice), cmd.reason);
      else await updateTrade(t.id, { stop_price: cmd.stopPrice });
    } else if (cmd.type === "close" && (t.status === "unknown" || t.status === "opening")) {
      await updateTrade(t.id, { pending_close_reason: sourceCloseKey(cmd) }); // closed as soon as the entry is found
    } else if (cmd.type === "close") {
      const f = cmd.fraction ?? 1;
      if (f >= 0.999 || !t.initial_qty) await closeMarket(rt, t, sourceCloseKey(cmd));
      else await closeMarket(rt, t, sourceCloseKey(cmd), t.initial_qty * f);
    }
    await done();
  }

  // ---------------- own management of Nihilist trades ----------------
  /**
   * Every reconcile pass (20 s) for a trade the bot manages itself: the peak
   * from the live price, then holding time, partial fixation, break-even and
   * trailing per the trade's strategy (plan.ts manageStep).
   */
  async function manage(rt: Runtime, t: Trade, pos: Position | null = null): Promise<void> {
    if (t.status !== "open" || !t.entry_price || t.stop_price === null) return;
    // Owner 2026-11-16: the source's latest stop (break-even, trailing) under every strategy — also a move the bot
    // received before this rule and skipped. Only a tighter stop is applied, never a looser one.
    const rawSrc = await latestSourceStop(t);
    const srcStop = rawSrc === null ? null : await protectAtOwnEntry(t, rawSrc);
    if (srcStop !== null && tighter(t.side, srcStop, t.stop_price)) {
      await replaceStop(rt, t, srcStop, "source_stop");
      const fresh = await tradeById(t.id);
      if (!fresh || fresh.status !== "open" || fresh.stop_price === null) return;
      t = fresh;
    }
    const m = tradeMgmt(t);
    if (t.max_hold_h && t.opened_at && now() - t.opened_at.getTime() >= t.max_hold_h * 3_600_000) { await closeMarket(rt, t, "timeout"); return; }
    if (!m) {
      log("executor: CAB REAL exit policy no longer matches its pattern", { tradeId: t.id, pattern: t.pattern });
      return;
    }
    const q = await rt.ex.ticker(t.symbol, "normal");
    if (!(q.last > 0)) return;
    const initialQty = t.initial_qty;
    // The partial take on BingX filled: the position is down by its share (owner 2026-12-18).
    const partialAt = m.partial ? (m.partial.price ? movePct(t.side, t.entry_price!, m.partial.price) : m.partial.at) : Infinity;
    // The partial's size is rounded down to the coin's step, so up to one step more may be left.
    const qtyStep = pos && m.partial && !t.partial_done ? 10 ** -(await rt.ex.contract(t.symbol, "normal")).quantityPrecision : 0;
    const filledOnExchange = Boolean(m.partial && initialQty && !t.partial_done && pos
      && pos.qty <= initialQty * (1 - m.partial.share) + qtyStep * 1.0001);
    let peak = Math.max(t.peak_pct ?? 0, movePct(t.side, t.entry_price!, q.last));
    if (filledOnExchange) peak = Math.max(peak, partialAt);
    let cur = peak > (t.peak_pct ?? 0) ? await updateTrade(t.id, { peak_pct: peak }) : t;
    const step = manageStep({ side: cur.side, entry: cur.entry_price!, stop: cur.stop_price!, peakPct: peak, partialDone: cur.partial_done, beMoved: cur.be_moved, m });
    if (step.partial && m.partial && initialQty) {
      if (filledOnExchange) {
        cur = await updateTrade(cur.id, { partial_done: true, qty: pos!.qty });
        await event(rt.acct.id, cur, "partial_filled", { qty: initialQty - pos!.qty, left: pos!.qty });
        await resizeStop(rt, cur, pos!);
        await say(rt, [
          `${head(rt, cur)}`,
          `${closeLine("take_partial", { source: cur.source })}: закрыто ${fmt(initialQty - pos!.qty)} из ${fmt(initialQty)} ордером на бирже (${m.partial.price ? fmt(m.partial.price) : `+${m.partial.at}%`}).`,
          `Осталось ${fmt(pos!.qty)}.`,
        ].join("\n"));
      } else {
        // The partial sits on BingX and has not filled yet: its fill is seen on the next pass, never sent twice.
        const { takes } = await protectiveOrders(rt, cur);
        if (takes.length) return;
        cur = await updateTrade(cur.id, { partial_done: true });
        await closeMarket(rt, cur, "take_partial", initialQty * m.partial.share);
      }
      cur = (await tradeById(cur.id))!;
      if (cur.status !== "open") return;
    }
    if (step.be && !cur.be_moved) cur = await updateTrade(cur.id, { be_moved: true });
    if (step.stop !== null) await replaceStop(rt, cur, step.stop, step.be && !t.be_moved && !(m.trail && peak >= m.trail.act) ? "breakeven" : "trailing");
  }
  const ownMgmt = (t: Trade) => Boolean(t.mgmt && t.mgmt !== "source");
  /** a is a tighter stop than b (closer to the price on the loss side), by more than a rounding step. */
  const tighter = (side: Side, a: number, b: number) => (side === "long" ? a > b * 1.0001 : a < b * 0.9999);
  /**
   * Owner 2026-11-16 (ERA: Nihilist's break-even 0.07251 is its own entry; the bot entered at 0.07303 → −0.71 %):
   * a source stop at or past the source's entry is a protected stop — on this trade it is never below the bot's own
   * entry (break-even means the bot's zero, not the source's). A stop still on the loss side is followed as is.
   */
  const srcEntries = new Map<string, number | null>();
  async function protectAtOwnEntry(t: Trade, s: number): Promise<number> {
    if (!t.entry_price) return s;
    let ref = srcEntries.get(t.source_signal_id);
    if (ref === undefined) {
      const r = await pool.query<{ body: any }>("SELECT body FROM ex_inbox WHERE kind = 'signal' AND source_signal_id = $1 ORDER BY id LIMIT 1", [t.source_signal_id]);
      const v = Number(r.rows[0]?.body?.referencePrice ?? r.rows[0]?.body?.entryPrice);
      ref = Number.isFinite(v) && v > 0 ? v * (await factorOf(t)) : null;
      srcEntries.set(t.source_signal_id, ref);
    }
    if (ref === null) return s;
    const long = t.side === "long";
    const protectedStop = long ? s >= ref * 0.9995 : s <= ref * 1.0005;
    if (!protectedStop) return s;
    return long ? Math.max(s, t.entry_price) : Math.min(s, t.entry_price);
  }
  /** The last stop the source moved this signal's stop to (in the bot's price units), or null. */
  async function latestSourceStop(t: Trade): Promise<number | null> {
    const rows = await commandsForSignal(t.source_signal_id);
    let best: { seq: number; stop: number } | null = null;
    for (const r of rows) {
      const p = parseCommand(r.body, r.received_at.getTime());
      if (!p.ok || p.value.type !== "move_stop" || p.value.stopPrice === null) continue;
      const seq = p.value.seq ?? r.received_at.getTime();
      if (!best || seq >= best.seq) best = { seq, stop: p.value.stopPrice };
    }
    return best ? best.stop * (await factorOf(t)) : null;
  }
  /** A close the source asked for (its close or its cancellation) waits on this trade. */
  const sourcePending = (r: string | null | undefined) => Boolean(r && (r.startsWith("source") || isCancelReason(r)));
  const missingAtSource = new Map<string, number>();

  /**
   * Commands stored in the inbox with a sequence after the last applied one, in order. Of several stop moves
   * only the last is applied (an older level could only move the stop back). Commands without a sequence
   * cannot be told apart from applied ones and are not replayed. Returns true when something was applied.
   */
  async function replayMissedCommands(rt: Runtime, t: Trade): Promise<boolean> {
    const rows = await commandsForSignal(t.source_signal_id);
    const missed: CommandIn[] = [];
    for (const r of rows) {
      const p = parseCommand(r.body, r.received_at.getTime());
      if (p.ok && p.value.seq !== null && p.value.seq > t.last_command_seq) missed.push(p.value);
    }
    if (!missed.length) return false;
    missed.sort((a, b) => a.seq! - b.seq!);
    const lastMove = Math.max(...missed.filter((c) => c.type === "move_stop").map((c) => c.seq!), -1);
    const terminal = missed.find((c) => isSourceCancellation(c) || (c.type === "close" && (c.fraction ?? 1) >= 0.999));
    const todo = terminal ? [terminal] : missed.filter((c) => c.type !== "move_stop" || c.seq === lastMove);
    const f = await factorOf(t);
    for (const c of todo) {
      const cur = await tradeById(t.id);
      if (!cur || !["open", "closing", "unknown", "opening"].includes(cur.status)) break;
      await event(rt.acct.id, cur, "command_replayed", { commandId: c.commandId, type: c.type, seq: c.seq });
      await applyCommand(rt, cur, f !== 1 && c.stopPrice !== null ? { ...c, stopPrice: c.stopPrice * f } : c);
    }
    // applyCommand records each applied sequence; an error is thrown and the next pass tries again.
    return true;
  }

  // ---------------- reconciliation ----------------
  async function reconcile(rt: Runtime): Promise<ReconcileIssue[] | null> {
    const trades = await activeTrades(rt.acct.id);
    if (!trades.length) return []; // nothing of the bot's own; positions opened by hand are not its business
    const all = await rt.ex.positions(undefined, "normal");
    // One request for the open orders of every symbol in this pass (BingX limits openOrders: 100410).
    await rt.ex.prefetchOpenOrders(trades.map((t) => t.symbol)).catch(() => undefined);
    const issues: ReconcileIssue[] = [];
    await Promise.all(trades.map((t) => withLock(rt, t.symbol, async () => {
      const cur = await tradeById(t.id);
      if (!cur || !["opening", "open", "closing", "unknown"].includes(cur.status)) return;
      const pos = all.find((p) => p.symbol === exSymbol(cur.symbol) && p.positionSide === posSide(cur.side)) ?? null;
      const age = now() - (cur.entry_sent_at ?? cur.received_at).getTime();
      if (cur.status === "opening" || cur.status === "unknown") {
        if (age < 30_000 && cur.status === "opening") return; // entry still running
        if (pos) {
          await event(rt.acct.id, cur, "adopted", { qty: pos.qty });
          await protect(rt, cur, true);
          const after = await tradeById(cur.id);
          // The source closed it while we did not know the entry: close now.
          if (after?.status === "open" && sourcePending(after.pending_close_reason)) await closeMarket(rt, after, after.pending_close_reason!);
          return;
        }
        // Owner 2026-11-13 (VELVET: the order POST timed out, one lookup two minutes later failed the trade):
        // an entry still being prepared (no order sent yet — it may wait on BingX limits up to 2 min) is left
        // alone for 3 minutes; an order of unknown outcome is looked up on every pass for 10 minutes. A failed
        // lookup (timeout, rate limit) is not an answer: the trade fails only when BingX itself says there is
        // no such order and no position appeared within that time.
        const sinceReceived = now() - cur.received_at.getTime();
        if (cur.status === "opening" && !cur.entry_sent_at && sinceReceived < ENTRY_PREPARE_GRACE_MS) return;
        if (age > 120_000 || cur.status === "opening") {
          const sourceClosePending = sourcePending(cur.pending_close_reason);
          let lookupFailed = false;
          const order = cur.client_order_id
            ? sourceClosePending
              ? await rt.ex.queryOrder(cur.symbol, { clientOrderId: cur.client_order_id })
              : await rt.ex.queryOrder(cur.symbol, { clientOrderId: cur.client_order_id }).catch(() => { lookupFailed = true; return null; })
            : null;
          if (sourceClosePending && order && ["NEW", "PARTIALLY_FILLED"].includes(order.status) && order.orderId) {
            await rt.ex.cancelOrder(cur.symbol, order.orderId);
          }
          if (order && order.executedQty > 0) {
            const closing = await updateTrade(cur.id, {
              status: "closing",
              entry_price: cur.entry_price ?? (order.avgPrice > 0 ? order.avgPrice : null),
              qty: order.executedQty,
              initial_qty: cur.initial_qty ?? order.executedQty,
              opened_at: cur.opened_at ?? new Date(order.time || now()),
            });
            if (sourceClosePending) {
              const latePosition = await findPosition(rt, closing, "normal");
              if (latePosition) await closeMarket(rt, closing, cur.pending_close_reason!);
              else await finalize(rt, closing);
            } else {
              await finalize(rt, closing);
            }
            return;
          }
          if (sourceClosePending) {
            if (!cur.client_order_id || !order || ["CANCELED", "CANCELLED", "REJECTED", "EXPIRED"].includes(order.status)) {
              await updateTrade(cur.id, { status: "skipped", reason: "source_cancelled", pending_close_reason: null });
              await event(rt.acct.id, cur, "skipped", { reason: "source_cancelled", sourceCancellation: true });
            }
            return;
          }
          if (cur.client_order_id && (lookupFailed || age < AMBIGUOUS_ENTRY_WINDOW_MS)) return; // ask again next pass
          await fail(rt, cur, "entry_not_found");
        }
        return;
      }
      if (!pos) { await finalize(rt, cur); return; }
      // Owner 2026-11-09: a command that came but was not applied (BingX error, restart, it came before the
      // entry) is applied from the inbox — a cancellation or close is never lost.
      if (cur.status === "open" && await replayMissedCommands(rt, cur)) return;
      if (cur.status === "closing") {
        // Close sent but the position is still there after a minute: send it again.
        if (now() - cur.updated_at.getTime() > 60_000) await closeMarket(rt, cur, cur.pending_close_reason ?? "source");
        return;
      }
      // Opened but never announced (protection broke off): finish it the same way, with the message.
      if (!(await hasEvent(cur.id, "opened"))) { await protect(rt, cur, true); return; }
      if (Math.abs(pos.qty - (cur.qty ?? 0)) > 1e-12) await updateTrade(cur.id, { qty: pos.qty });
      await ensureStop(rt, cur, pos);
      await ensureCabImpulseCoreExitBreakEven(rt, (await tradeById(cur.id)) ?? cur);
      const kept = await keepLiquidationBeyondStop(rt, (await tradeById(cur.id))!, pos);
      if (!kept) return;
      if (kept.added > 0) {
        await say(rt, `${head(rt, kept.trade)}\nЛиквидация подошла к стопу (комиссии и фандинг съели маржу): долито ${kept.added.toFixed(2)} USDT\nСтоп ${fmt(kept.trade.stop_price)} · ликвидация теперь ${fmt(kept.pos.liquidationPrice)}`);
      }
      else await releaseAddedMargin(rt, kept.trade, kept.pos);
      if (cur.take_pct) await ensureTake(rt, cur, pos);
      if (ownMgmt(cur)) {
        await manage(rt, (await tradeById(cur.id))!, kept.pos);
        const after = await tradeById(cur.id);
        if (after?.status === "open") await ensurePartialTake(rt, after, kept.pos);
      }
    }).catch(async (e) => {
      const message = errText(e);
      issues.push({ source: t.source, symbol: t.symbol, message });
      log("executor: reconcile trade failed", e);
      // Kept for the owner (a repeated error is stored once a minute at most).
      const last = await pool.query("SELECT 1 FROM ex_events WHERE trade_id = $1 AND kind = 'reconcile_error' AND created_at > now() - interval '1 minute'", [t.id]).catch(() => ({ rowCount: 1 }));
      if (!last.rowCount) await event(rt.acct.id, t, "reconcile_error", { message }).catch(() => undefined);
    })));
    return issues;
  }

  // ---------------- public ----------------
  async function onSignal(sig: SignalIn): Promise<void> {
    const rts = await refreshAccounts().catch(() => [...runtimes.values()]);
    await Promise.allSettled(rts.map((rt) => withLock(rt, sig.symbol, () => enter(rt, sig))));
  }

  async function onCommand(cmd: CommandIn): Promise<void> {
    const trades = await tradesForSignal(cmd.sourceSignalId);
    // Fresh accounts every time: an account whose subscription just ended is not led a second longer (owner 2026-11-09).
    await refreshAccounts().catch(() => undefined);
    await Promise.allSettled(trades.map(async (t) => {
      const rt = runtimes.get(t.account_id);
      if (!rt) return;
      await withLock(rt, t.symbol, async () => {
        const cur = await tradeById(t.id);
        const f = cur ? await factorOf(cur) : 1;
        const c = f !== 1 && cmd.stopPrice !== null ? { ...cmd, stopPrice: cmd.stopPrice * f } : cmd;
        if (cur) await applyCommand(rt, cur, c).catch((e) => { log("executor: command failed", e); void event(rt.acct.id, cur, "command_failed", { commandId: cmd.commandId, message: e instanceof Error ? e.message : String(e) }); });
      });
    }));
  }

  /** Source position sync (backup for a lost command): close what the source closed, follow a raised stop. */
  async function onSourceState(states: Array<{ sourceSignalId: string; action: string; stop: number | null; status?: string | null; cancelReason?: string | null }>): Promise<void> {
    const map = new Map(states.map((s) => [s.sourceSignalId, s]));
    // A CAB signal whose row is gone at the source (deleted) is a cancellation once two syncs in a row agree.
    for (const s of states) {
      if (s.action === "unknown" && s.status == null) missingAtSource.set(s.sourceSignalId, (missingAtSource.get(s.sourceSignalId) ?? 0) + 1);
      else missingAtSource.delete(s.sourceSignalId);
    }
    for (const rt of runtimes.values()) {
      const trades = await activeTrades(rt.acct.id);
      for (const t of trades) {
        const s = map.get(t.source_signal_id);
        if (!s) continue;
        const actionKind = sourceActionKind(s.action, s.status);
        if (actionKind === "review") continue;
        // Owner 2026-11-16: under the bot's own take the source's stop is still followed (tighter only).
        const stopOnly = ownMgmt(t) && actionKind !== "close";
        await withLock(rt, t.symbol, async () => {
          const cur = await tradeById(t.id);
          if (!cur || !["opening", "open", "closing", "unknown"].includes(cur.status)) return;
          // Owner 2026-11-09: a signal the source cancelled / reclassified, or that is gone at the source two syncs
          // in a row, is closed as a cancellation found by the sync — not as an ordinary close.
          const st = (s.status ?? "").toLowerCase();
          const gone = !stopOnly && actionKind === "unknown" && s.status == null && (missingAtSource.get(s.sourceSignalId) ?? 0) >= 2;
          const cancelled = st === "cancelled" || st === "canceled" || st === "reclassified" || gone;
          if (!stopOnly && (actionKind === "close" || gone)) {
            const key = cancelled ? cancelKey(gone ? "removed" : st, true) : "source_sync";
            if (cur.status === "opening" || cur.status === "unknown") {
              await updateTrade(cur.id, { pending_close_reason: cancelled ? key : "source:source_sync" });
            } else if (cur.status === "open") {
              await closeMarket(rt, cur, key);
            }
            return;
          }
          if (cur.status !== "open") return;
          const cabCoreExit = isCabImpulseBuy(cur) ? await cabImpulseCoreExitStatus(cur) : null;
          if (isCabImpulseBuy(cur) && (!cabCoreExit || cabCoreExit.coreExitAt !== null)) return;
          const stop = s.stop === null ? null : await protectAtOwnEntry(cur, s.stop * (await factorOf(cur)));
          if (stop !== null && cur.stop_price !== null &&
            (cur.side === "long" ? stop > cur.stop_price * 1.0005 : stop < cur.stop_price * 0.9995)) {
            await replaceStop(rt, cur, stop, "source_sync", { notify: !isCabImpulseBuy(cur) });
          }
        }).catch((e) => log("executor: source sync failed", e));
      }
    }
  }

  async function sourceSyncIssues(rt: Runtime): Promise<ReconcileIssue[]> {
    if (!deps.sourceSyncStatus) return [];
    const activeStatuses = ["opening", "open", "closing", "unknown"];
    const activeSources = rt.acct.id.startsWith("owner-")
      ? await pool.query<{ source: string }>(
        `SELECT DISTINCT source FROM ex_trades
         WHERE account_id LIKE 'owner-%' AND status = ANY($1::text[]) ORDER BY source`,
        [activeStatuses],
      )
      : await pool.query<{ source: string }>(
        `SELECT DISTINCT source FROM ex_trades
         WHERE account_id = $1 AND status = ANY($2::text[]) ORDER BY source`,
        [rt.acct.id, activeStatuses],
      );
    const sources = activeSources.rows.map((row) => row.source);
    const issues: ReconcileIssue[] = [];
    for (const source of sources) {
      const status = deps.sourceSyncStatus(source);
      if (!sourceSyncConfirmed(status, now())) {
        issues.push({
          source,
          message: status?.error
            ? `Source state not confirmed (${source}): ${status.error}`
            : `Source state not confirmed (${source})`,
        });
      }
    }
    return issues;
  }

  /** Owner 2026-11-06: each account's result is returned, so Bot Health shows an account whose pass fails. */
  async function reconcileAll(): Promise<Array<{ id: string; label: string; ok: boolean; error: string | null }>> {
    const rts = await refreshAccounts().catch(() => [...runtimes.values()]);
    return Promise.all(rts.map(async (rt) => {
      try {
        const issues = await reconcile(rt);
        if (issues === null) return { id: rt.acct.id, label: rt.acct.label, ok: true, error: null };
        const sourceIssues = await sourceSyncIssues(rt);
        const unsettledTrades = (await activeTrades(rt.acct.id))
          .filter((trade) => trade.status !== "open")
          .map((trade) => ({
            source: trade.source,
            symbol: trade.symbol,
            message: `Trade settlement not confirmed: ${trade.symbol} (${trade.status})`,
          }));
        const allIssues = [...issues, ...sourceIssues, ...unsettledTrades];
        if (allIssues.length) {
          await reportReconcileIssues(rt, allIssues);
          return { id: rt.acct.id, label: rt.acct.label, ok: false, error: allIssues[0]!.message };
        }
        await reportReconcileIssues(rt, []);
        return { id: rt.acct.id, label: rt.acct.label, ok: true, error: null };
      } catch (e) {
        const message = errText(e);
        await reportReconcileIssues(rt, [{ message }]);
        log(`executor: reconcile ${rt.acct.id} failed`, e);
        return { id: rt.acct.id, label: rt.acct.label, ok: false, error: message };
      }
    }));
  }

  return { onSignal, onCommand, onSourceState, reconcileAll, refreshAccounts, runtimes };
}

export type Executor = ReturnType<typeof createExecutor>;
