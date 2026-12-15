/**
 * Strategy reports strictly from actual REAL closed trades in ex_trades (env = 'real').
 * No backtests, no candle simulations, no virtual ladders, no VST/PAPER trades.
 */
import { pool } from "@workspace/db";
import { FAMILIES, familyOf } from "./btcmm";
import { nihilistStrategies } from "./plan";
import { CAB_PATTERNS, CAB_WAYS, type Stats } from "./strategy-results";

type TradeRow = {
  symbol: string;
  side: string;
  pattern: string | null;
  status: string;
  take_pct: number | null;
  mgmt: string | null;
  pnl_pct: number | null;
  close_reason: string | null;
  opened_at: Date | null;
  closed_at: Date | null;
  received_at: Date;
};

type RealRow = { pnlPct: number; openedAt: number; closedAt: number; stopHit: boolean };

const r2 = (v: number) => Math.round(v * 100) / 100;

function parseDays(daysRaw: unknown): number | null {
  const d = Number(daysRaw);
  return Number.isInteger(d) && d > 0 ? d : null;
}

function tradeTimeMs(r: TradeRow): number {
  return (r.closed_at ?? r.opened_at ?? r.received_at).getTime();
}

function realStats(rows: RealRow[], open = 0): Stats {
  const xs = [...rows].sort((a, b) => a.closedAt - b.closedAt);
  const n = xs.length;
  const share = (f: (r: RealRow) => boolean) => (n ? (100 * xs.filter(f).length) / n : 0);
  const sum = xs.reduce((a, r) => a + r.pnlPct, 0);
  let cum = 0;
  let peakCum = 0;
  let maxDd = 0;
  for (const r of xs) {
    cum += r.pnlPct;
    peakCum = Math.max(peakCum, cum);
    maxDd = Math.max(maxDd, peakCum - cum);
  }
  const opens = xs.map((r) => r.openedAt);
  const mid = n ? (Math.min(...opens) + Math.max(...opens)) / 2 : 0;
  const half = (first: boolean) => {
    const p = xs.filter((r) => (r.openedAt < mid) === first);
    return { n: p.length, avg: p.length ? r2(p.reduce((a, r) => a + r.pnlPct, 0) / p.length) : null };
  };
  return {
    n,
    open,
    winPct: r2(share((r) => r.pnlPct > 0)),
    stopPct: r2(share((r) => r.stopHit)),
    avg: n ? r2(sum / n) : 0,
    sum: r2(sum),
    maxDd: r2(maxDd),
    half1: half(true),
    half2: half(false),
  };
}

function toRealRow(t: TradeRow): RealRow {
  const openedAt = (t.opened_at ?? t.received_at).getTime();
  const closedAt = (t.closed_at ?? t.opened_at ?? t.received_at).getTime();
  const reason = (t.close_reason ?? "").toLowerCase();
  return {
    pnlPct: Number(t.pnl_pct),
    openedAt,
    closedAt,
    stopHit: reason === "stop" || reason === "stop_loss",
  };
}

function span(rows: TradeRow[]): { from: string | null; to: string | null } {
  if (!rows.length) return { from: null, to: null };
  const times = rows.map(tradeTimeMs);
  return {
    from: new Date(Math.min(...times)).toISOString(),
    to: new Date(Math.max(...times)).toISOString(),
  };
}

async function fetchRealTrades(source: "cab" | "nihilist" | "btc", days: number | null, includeOpen = false): Promise<TradeRow[]> {
  const statuses = includeOpen ? ["closed", "opening", "open", "closing", "unknown"] : ["closed"];
  const params: unknown[] = [source, statuses];
  let where = "WHERE env = 'real' AND source = $1 AND status = ANY($2::text[])";
  if (!includeOpen) where += " AND pnl_pct IS NOT NULL";
  if (days !== null) {
    params.push(new Date(Date.now() - days * 86_400_000));
    where += ` AND coalesce(closed_at, opened_at, received_at) >= $${params.length}`;
  }
  const q = await pool.query<TradeRow>(
    `SELECT symbol, side, pattern, status, take_pct, mgmt, pnl_pct, close_reason, opened_at, closed_at, received_at
       FROM ex_trades ${where}
       ORDER BY coalesce(closed_at, opened_at, received_at) ASC`,
    params,
  );
  return q.rows;
}

function cabStrategyOf(t: TradeRow): string {
  if (t.take_pct === 5) return "take5";
  if (t.take_pct === 8) return "take8";
  if (t.take_pct === 10) return "take10";
  return "follow_cab";
}

function nihilistStrategyOf(t: TradeRow, validIds: Set<string>): string {
  if (t.mgmt && validIds.has(t.mgmt)) return t.mgmt;
  if (t.take_pct === 5) return "take5";
  if (t.take_pct === 10) return "take10";
  if (t.take_pct === 15) return "take15";
  return "source";
}

export async function realCabReport(daysRaw: unknown) {
  const days = parseDays(daysRaw);
  const rows = (await fetchRealTrades("cab", days)).filter((r) => r.symbol.replace(/-/g, "").toUpperCase() !== "BTCUSDT");
  const ids = CAB_WAYS.map((w) => w.id);
  const groupByWay = (subset: TradeRow[]) => {
    const out: Record<string, Stats> = {};
    for (const id of ids) {
      out[id] = realStats(subset.filter((t) => cabStrategyOf(t) === id).map(toRealRow));
    }
    return out;
  };
  const byPattern: Record<string, Record<string, Stats>> = {};
  for (const p of CAB_PATTERNS) {
    const sub = rows.filter((r) => r.pattern === p);
    if (sub.length) byPattern[p] = groupByWay(sub);
  }
  return {
    own: true,
    realOnly: true,
    days,
    ...span(rows),
    signals: rows.length,
    trades: rows.length,
    exits: groupByWay(rows),
    byPattern,
    calculatedAt: new Date().toISOString(),
  };
}

export async function realNihilistReport(daysRaw: unknown = 180) {
  const days = parseDays(daysRaw);
  const rows = await fetchRealTrades("nihilist", days);
  const ms = nihilistStrategies();
  const validIds = new Set(ms.map((m) => m.id));
  const grp = (side: "long" | "short" | "all") => {
    const sideRows = side === "all" ? rows : rows.filter((r) => r.side === side);
    return ms.map((m) => ({
      id: m.id,
      label: m.label,
      stats: realStats(sideRows.filter((t) => nihilistStrategyOf(t, validIds) === m.id).map(toRealRow)),
    }));
  };
  const nowIso = new Date().toISOString();
  const datasets = rows.length
    ? [{
        name: "live" as const,
        ...span(rows),
        trades: rows.length,
        groups: { all: grp("all"), long_filtered: grp("long"), short: grp("short") },
      }]
    : [];
  return {
    running: false,
    realOnly: true,
    report: {
      status: "done",
      finishedAt: nowIso,
      error: null,
      progress: { stage: "real", done: rows.length, total: rows.length },
      datasets,
    },
  };
}

export async function realBtcMmReport(daysRaw: unknown = 180) {
  const days = parseDays(daysRaw);
  const rows = await fetchRealTrades("btc", days, true);
  type Acc = {
    family: string;
    side: "long" | "short";
    n: number;
    pending: number;
    wins: number;
    losses: number;
    breakeven: number;
    sumPct: number;
    best: number | null;
    worst: number | null;
    firstAt: number;
    lastAt: number;
  };
  const byKey = new Map<string, Acc>();
  for (const t of rows) {
    const side: "long" | "short" = t.side === "short" ? "short" : "long";
    const fam = familyOf(t.pattern) ?? t.pattern ?? "other";
    const key = `${fam}:${side}`;
    const ts = tradeTimeMs(t);
    let acc = byKey.get(key);
    if (!acc) {
      acc = { family: fam, side, n: 0, pending: 0, wins: 0, losses: 0, breakeven: 0, sumPct: 0, best: null, worst: null, firstAt: ts, lastAt: ts };
      byKey.set(key, acc);
    }
    acc.firstAt = Math.min(acc.firstAt, ts);
    acc.lastAt = Math.max(acc.lastAt, ts);
    if (t.status !== "closed") {
      acc.pending += 1;
      continue;
    }
    if (t.pnl_pct === null) continue;
    const p = Number(t.pnl_pct);
    acc.n += 1;
    acc.sumPct += p;
    if (p > 0.05) acc.wins += 1;
    else if (p < -0.05) acc.losses += 1;
    else acc.breakeven += 1;
    acc.best = acc.best === null ? p : Math.max(acc.best, p);
    acc.worst = acc.worst === null ? p : Math.min(acc.worst, p);
  }
  const groups = [...byKey.values()].map((a) => ({
    family: a.family,
    side: a.side,
    signals: a.n + a.pending,
    firstAt: new Date(a.firstAt).toISOString(),
    lastAt: new Date(a.lastAt).toISOString(),
    ways: {
      mm: {
        n: a.n,
        pending: a.pending,
        wins: a.wins,
        losses: a.losses,
        breakeven: a.breakeven,
        sumPct: r2(a.sumPct),
        best: a.best === null ? null : r2(a.best),
        worst: a.worst === null ? null : r2(a.worst),
      },
    },
  }));
  return {
    realOnly: true,
    asOf: new Date().toISOString(),
    feePct: 0.1,
    candles: "real",
    ways: [{ id: "mm", label: "Как Bitcoin Margin Master" }],
    families: FAMILIES.map(({ id, label }) => ({ id, label })),
    groups,
  };
}
