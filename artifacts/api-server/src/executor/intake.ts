/**
 * Signals and commands in (owner 2026-11-02 rewrite). Accepts what CAB really
 * sends (and Nihilist later): stores it once, answers at once, and hands it
 * to the executor without waiting for any tick.
 *   POST /api/trading/signals  → 202 {accepted:true, signal:{status:"pending"}}
 *   POST /api/trading/commands → 202 {stored:true, commandId}
 * Header x-trading-token = TRADING_INGEST_TOKEN (NIHILIST_TRADING_TOKEN for
 * the Nihilist source, BTC_TRADING_TOKEN for Bitcoin MM — owner 2026-11-14).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CommandIn, Executor, SignalIn } from "./engine";
import type { CabExit } from "./plan";
import { SIGNAL_TTL_MS, type Side } from "./plan";
import { inboxPut } from "./store";

function tokenOk(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== "string" || !expected) return false;
  return timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest());
}
export type Source = "cab" | "nihilist" | "btc";
const sourceOfToken = (given: unknown): Source | null =>
  tokenOk(given, process.env.TRADING_INGEST_TOKEN?.trim()) ? "cab"
    : tokenOk(given, process.env.NIHILIST_TRADING_TOKEN?.trim()) ? "nihilist"
    : tokenOk(given, process.env.BTC_TRADING_TOKEN?.trim()) ? "btc" : null;
const ID_RE: Record<Source, RegExp> = { cab: /^cab-signal-[1-9]\d*$/, nihilist: /^nh-signal-[1-9]\d*$/, btc: /^btc-signal-[1-9]\d*$/ };

const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

export type Parsed<T> = { ok: true; value: T } | { ok: false; code: string };

type IntakeObservation = {
  at: number;
  source: Source | null;
  kind: "signal" | "command";
  accepted: boolean;
  reason: string | null;
};
type ActiveCommand = { source: Source; type: CommandIn["type"]; startedAt: number };
type CommandOutcome = { at: number; source: Source; type: CommandIn["type"]; ok: boolean };
const intakeObservations: IntakeObservation[] = [];
const activeCommands = new Map<string, ActiveCommand>();
const commandOutcomes: CommandOutcome[] = [];
const INTAKE_OBSERVATION_LIMIT = 20_000;
const INTAKE_OBSERVATION_WINDOW_MS = 24 * 60 * 60_000;

function noteIntake(source: Source | null, kind: IntakeObservation["kind"], accepted: boolean, reason: string | null = null): void {
  const at = Date.now();
  while (intakeObservations.length && (
    intakeObservations[0]!.at < at - INTAKE_OBSERVATION_WINDOW_MS ||
    intakeObservations.length >= INTAKE_OBSERVATION_LIMIT
  )) intakeObservations.shift();
  intakeObservations.push({ at, source, kind, accepted, reason });
}

function noteCommandOutcome(source: Source, type: CommandIn["type"], ok: boolean): void {
  const at = Date.now();
  commandOutcomes.push({ at, source, type, ok });
  while (commandOutcomes.length && (
    commandOutcomes[0]!.at < at - INTAKE_OBSERVATION_WINDOW_MS ||
    commandOutcomes.length >= INTAKE_OBSERVATION_LIMIT
  )) commandOutcomes.shift();
}

function dispatchCommand(
  executor: Executor,
  source: Source,
  command: CommandIn,
  log: (message: string, extra?: unknown) => void,
): void {
  const key = `${source}:${command.commandId}`;
  const startedAt = Date.now();
  activeCommands.set(key, { source, type: command.type, startedAt });
  void executor.onCommand(command).then(() => {
    noteCommandOutcome(source, command.type, true);
  }).catch((error) => {
    noteCommandOutcome(source, command.type, false);
    log("executor: command failed", error);
  }).finally(() => {
    activeCommands.delete(key);
  });
}

/** Volatile intake telemetry; deliberately stores no request bodies, tokens, or identifiers. */
export function getIntakeHealthSnapshot(now = Date.now()) {
  while (commandOutcomes.length && commandOutcomes[0]!.at < now - INTAKE_OBSERVATION_WINDOW_MS) {
    commandOutcomes.shift();
  }
  const recent = intakeObservations.filter((event) =>
    event.kind === "signal" && event.at >= now - INTAKE_OBSERVATION_WINDOW_MS,
  );
  const bySource = Object.fromEntries((["cab", "nihilist", "btc"] as const).map((source) => {
    const rows = recent.filter((event) => event.source === source);
    const reasons = new Map<string, number>();
    for (const row of rows) if (!row.accepted && row.reason) {
      reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);
    }
    let consecutiveRejected = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i]!.accepted) break;
      consecutiveRejected++;
    }
    let lastRejectedAt: number | null = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!rows[i]!.accepted) { lastRejectedAt = rows[i]!.at; break; }
    }
    return [source, {
      attempts24h: rows.length,
      rejected24h: rows.filter((row) => !row.accepted).length,
      consecutiveRejected,
      lastRejectedAt,
      reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    }];
  })) as Record<Source, {
    attempts24h: number;
    rejected24h: number;
    consecutiveRejected: number;
    lastRejectedAt: number | null;
    reasons: Array<{ reason: string; count: number }>;
  }>;
  return {
    bySource,
    unclassifiedRejected24h: recent.filter((event) => event.source === null && !event.accepted).length,
    commands: {
      inFlight: [...activeCommands.values()].map((command) => ({
        source: command.source,
        type: command.type,
        startedAt: new Date(command.startedAt).toISOString(),
        ageMs: Math.max(0, now - command.startedAt),
      })),
      failed24h: commandOutcomes.filter((outcome) => !outcome.ok && outcome.at >= now - INTAKE_OBSERVATION_WINDOW_MS).length,
    },
  };
}

/** CAB: cab-signal-N, side "buy", stopLoss; Nihilist: nh-signal-N, side long/short, stopLoss; Bitcoin MM: btc-signal-N, BTCUSDT, leverage. */
export function parseSignal(b: any, source: Source, now: number): Parsed<SignalIn> {
  if (!b || typeof b !== "object") return { ok: false, code: "invalid_payload" };
  const id = String(b.sourceSignalId ?? "");
  if (!ID_RE[source].test(id)) return { ok: false, code: "invalid_signal_id" };
  if (b.confirmationStatus !== undefined && b.confirmationStatus !== "confirmed") return { ok: false, code: "unconfirmed_signal" };
  const symbol = String(b.symbol ?? "").toUpperCase();
  if (!/^[A-Z0-9]{1,30}USDT$/.test(symbol) || (source === "btc" && symbol !== "BTCUSDT")) return { ok: false, code: "invalid_symbol" };
  const sideRaw = String(b.side ?? "").toLowerCase();
  const side: Side | null = sideRaw === "buy" || sideRaw === "long" ? "long" : sideRaw === "sell" || sideRaw === "short" ? "short" : null;
  if (!side) return { ok: false, code: "invalid_side" };
  const signalAt = Date.parse(String(b.signalAt ?? ""));
  if (!Number.isFinite(signalAt)) return { ok: false, code: "invalid_timestamp" };
  if (signalAt - now > 30_000) return { ok: false, code: "expired_or_future_signal" };
  // Freshness = time since the source released the signal (its message), not since
  // the candle or detection it refers to (owner 2026-11-03). Without releasedAt the
  // receipt moment counts: a source that holds a message sends it with its release time.
  const relRaw = b.releasedAt === undefined || b.releasedAt === null ? NaN : Date.parse(String(b.releasedAt));
  const releasedAt = Number.isFinite(relRaw) ? Math.min(relRaw, now) : now;
  if (Number.isFinite(relRaw) && relRaw - now > 30_000) return { ok: false, code: "expired_or_future_signal" };
  if (now - releasedAt > SIGNAL_TTL_MS) return { ok: false, code: "expired_or_future_signal" };
  const stop = num(b.stopLoss);
  if (!(stop > 0)) return { ok: false, code: "invalid_stop" };
  const ref = num(b.referencePrice ?? b.entryPrice);
  if (ref > 0 && (side === "long" ? stop >= ref : stop <= ref)) return { ok: false, code: "invalid_entry_or_stop" };
  return {
    ok: true,
    value: {
      sourceSignalId: id, source, symbol, side, pattern: typeof b.patternId === "string" ? b.patternId : typeof b.setup === "string" ? b.setup : null,
      signalAt, stop, receivedAt: now, releasedAt,
      // Nihilist's holding time (its exitRules), used when the bot manages the trade itself.
      maxHoldH: Number.isFinite(num(b.exitRules?.maxHoldHours)) && num(b.exitRules?.maxHoldHours) > 0 ? num(b.exitRules.maxHoldHours) : null,
      // Bitcoin MM: the leverage of its profile (1D ×10, 4h ×20), the default unless the user set their own.
      signalLeverage: Number.isInteger(num(b.leverage)) && num(b.leverage) >= 1 ? num(b.leverage) : null,
      // CAB (owner 2026-12-12): its exit numbers — the REAL policy follows them, no stored copy of CAB's rules.
      cabExit: source === "cab" ? parseCabExit(b.payload?.exitRules ?? b.exitRules) : null,
      // The price the source saw at the signal (owner 2026-12-22: checked against BingX before the entry).
      refPrice: ref > 0 ? ref : null,
    },
  };
}

/** CAB's exit numbers from its signal (payload.exitRules); unknown / unusable numbers become null. */
export function parseCabExit(r: any): CabExit | null {
  if (!r || typeof r !== "object") return null;
  const pct = (x: unknown, max = 1000) => {
    const v = Number(x);
    return Number.isFinite(v) && v > 0 && v <= max ? v : null;
  };
  const days = pct(r.maxWatchDays, 30);
  const frac = Number(r.coreFraction);
  return {
    be: pct(r.breakevenAtPct),
    trailAct: pct(r.trailingActivationPct),
    trailGap: pct(r.trailingGapPercentagePoints),
    maxHoldH: days === null ? null : days * 24,
    coreTakePrice: r.firstTargetAction === "close_core_fraction_at_price" ? pct(r.coreTakePrice, Number.MAX_VALUE) : null,
    coreFraction: Number.isFinite(frac) && frac > 0 && frac < 1 ? frac : null,
    runnerAct: pct(r.runnerTrailingActivationPct),
    runnerGap: pct(r.runnerTrailingGapPercentagePoints),
  };
}

/** CAB sends eventSeq / eventAt (and closeFractionOfInitial on a partial close); Nihilist sequence / occurredAt. */
export function parseCommand(b: any, now: number): Parsed<CommandIn> {
  if (!b || typeof b !== "object") return { ok: false, code: "invalid_payload" };
  const commandId = String(b.commandId ?? "");
  const sourceSignalId = String(b.sourceSignalId ?? "");
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(commandId)) return { ok: false, code: "invalid_commandId" };
  if (!/^(cab|nh|btc)-signal-[1-9]\d*$/.test(sourceSignalId)) return { ok: false, code: "invalid_sourceSignalId" };
  const type = String(b.type ?? "");
  if (type !== "close" && type !== "move_stop" && type !== "cancel_entry" && type !== "position_review") return { ok: false, code: "invalid_type" };
  const seqRaw = b.sequence ?? b.eventSeq;
  const seq = seqRaw === undefined || seqRaw === null ? null : Number(seqRaw);
  if (seq !== null && !(Number.isSafeInteger(seq) && seq >= 1)) return { ok: false, code: "invalid_sequence" };
  const atRaw = Date.parse(String(b.occurredAt ?? b.eventAt ?? ""));
  const stopPrice = type === "move_stop" ? num(b.stopPrice) : null;
  if (type === "move_stop" && !(stopPrice! > 0)) return { ok: false, code: "invalid_stopPrice" };
  const f = b.closeFractionOfInitial === undefined || b.closeFractionOfInitial === null ? null : num(b.closeFractionOfInitial);
  if (f !== null && !(f > 0 && f <= 1)) return { ok: false, code: "invalid_fraction" };
  return {
    ok: true,
    value: {
      commandId, sourceSignalId, symbol: String(b.symbol ?? "").toUpperCase().replace("-", ""), type, seq,
      at: Number.isFinite(atRaw) ? atRaw : now, reason: String(b.reason ?? type), stopPrice, fraction: b.partial === true || (f !== null && f < 1) ? f : null,
      sourceAction: typeof b.sourceAction === "string" ? b.sourceAction.slice(0, 40) : typeof b.action === "string" ? b.action.slice(0, 40) : null,
      trackerStatus: typeof b.trackerStatus === "string" ? b.trackerStatus.slice(0, 40) : typeof b.sourceStatus === "string" ? b.sourceStatus.slice(0, 40) : null,
      closedBy: typeof b.closedBy === "string" && /^[a-z_]{1,40}$/.test(b.closedBy) ? b.closedBy : null,
    },
  };
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 64_000) throw new SyntaxError("too_large"); chunks.push(c as Buffer); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export const INTAKE_PATHS = new Set(["/api/trading/signals", "/api/bot/api/trading/signals", "/api/trading/commands"]);

export function createIntakeHandler(executor: Executor, opts: { now?: () => number; log?: (m: string, e?: unknown) => void } = {}) {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url || "/", "http://x").pathname;
    const kind: IntakeObservation["kind"] = path.endsWith("/commands") ? "command" : "signal";
    if (req.method !== "POST") return send(res, 405, { error: { code: "method_not_allowed" } });
    const source = sourceOfToken(req.headers["x-trading-token"]);
    if (!source) {
      noteIntake(null, kind, false, "unauthorized");
      return send(res, 401, { accepted: false, error: { code: "unauthorized" } });
    }
    let body: any;
    try { body = await readJson(req); } catch {
      noteIntake(source, kind, false, "invalid_json");
      return send(res, 400, { accepted: false, error: { code: "invalid_json" } });
    }
    const t = now();
    try {
      if (path.endsWith("/signals")) {
        const p = parseSignal(body, source, t);
        if (!p.ok) {
          noteIntake(source, "signal", false, p.code);
          return send(res, 422, { accepted: false, error: { code: p.code } });
        }
        await inboxPut("signal", p.value.sourceSignalId, p.value.sourceSignalId, body);
        noteIntake(source, "signal", true);
        send(res, 202, { accepted: true, signal: { status: "pending", sourceSignalId: p.value.sourceSignalId } });
        void executor.onSignal(p.value).catch((e) => log("executor: signal failed", e));
        return;
      }
      const p = parseCommand(body, t);
      if (!p.ok) {
        noteIntake(source, "command", false, p.code);
        return send(res, 422, { stored: false, error: { code: p.code } });
      }
      // Bitcoin MM (owner 2026-11-14): its token commands only its signals, and only its token commands them.
      if ((source === "btc") !== p.value.sourceSignalId.startsWith("btc-")) {
        noteIntake(source, "command", false, "invalid_sourceSignalId");
        return send(res, 422, { stored: false, error: { code: "invalid_sourceSignalId" } });
      }
      const fresh = await inboxPut("command", `cmd:${p.value.commandId}`, p.value.sourceSignalId, body);
      noteIntake(source, "command", true);
      send(res, fresh ? 202 : 200, { stored: true, accepted: true, duplicate: !fresh, commandId: p.value.commandId });
      if (fresh) dispatchCommand(executor, source, p.value, log);
    } catch (e) {
      noteIntake(source, kind, false, "storage_unavailable");
      log("executor: intake failed", e);
      send(res, 503, { accepted: false, error: { code: "storage_unavailable" } });
    }
  };
}
