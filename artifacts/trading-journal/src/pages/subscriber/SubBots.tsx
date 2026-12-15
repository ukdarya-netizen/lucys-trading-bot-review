/**
 * Owner 2026-11-06: the bots' own results for a subscriber — what each way of leading the trades gives,
 * on the bots' real signals (and the Nihilist backtest). Works even while the subscriber's own account
 * has no trades. Read only; the deposit is counted at the subscriber's own size and leverage.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BotBrand, BOT_BRAND_NAMES, type BotSource } from "@/components/BotBrand";
import { api, type PositionSettings } from "@/lib/subscriber-api";
import { useSubscription } from "./shared";

type Stats = {
  n: number; open: number; winPct: number; stopPct: number; avg: number; sum: number; maxDd: number;
  half1: { n: number; avg: number | null }; half2: { n: number; avg: number | null };
};
type CabReport = { days: number | null; from: string | null; to: string | null; trades: number; exits: Record<string, Stats>; byPattern: Record<string, Record<string, Stats>> };
type NhDataset = { name: "live"; from: string | null; to: string | null; trades: number; groups: Partial<Record<Group, Array<{ id: string; label: string; stats: Stats }>>> };
type Group = "all" | "long_filtered" | "short";
type NhReport = {
  status: string; finishedAt: string | null; error: string | null;
  datasets: NhDataset[];
};
type NhResponse = { running: boolean; report: NhReport | null };
/** Only Nihilist's real filtered signals are shown in strategy statistics (no backtest, no raw stream). */
export function nhDatasets(data: NhResponse | undefined): NhDataset[] {
  return (data?.report?.datasets ?? []).filter((x) => x.name === "live");
}

const CAB_EXITS: Array<[string, string]> = [["follow_cab", `Как ${BOT_BRAND_NAMES.cab}`], ["take5", "Фикс +5%"], ["take8", "Фикс +8%"], ["take10", "Фикс +10%"]];
const CAB_PATTERNS: Array<[string, string]> = [
  ["stealth_breakout", "Stealth"], ["neon_support_bounce", "ABNeon"], ["impulse_buy", "Impulse Buy"], ["liquidation_cascade", "Liquidation Cascade"],
];
const PERIODS: Array<[number, string]> = [[180, "180 дней"], [90, "90 дней"], [60, "60 дней"], [30, "30 дней"], [0, "всё время"]];

const fmt = (v: number, d = 1) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("ru-RU", { maximumFractionDigits: d })}`;
const tone = (v: number | null) => (v === null ? "" : v > 0 ? "text-success" : v < 0 ? "text-destructive" : "");
const d8 = (s: string | null) => (s ? new Date(s).toLocaleDateString("ru-RU", { timeZone: "Europe/Samara", day: "2-digit", month: "2-digit" }) : "—");

/** A price move in % → the subscriber's result: % of deposit (size in %) or USDT (fixed size). */
export function money(ps: PositionSettings | undefined, account: "vst" | "real") {
  const lev = ps?.leverage ?? 10;
  if (!ps || ps.allocationMode === "percent") {
    const share = (ps?.allocationValue ?? 1) / 100;
    return { label: `% депозита`, of: (pricePct: number) => pricePct * lev * share, unit: "%", size: `${ps?.allocationValue ?? 1}% от баланса · ${lev}x` };
  }
  const asset = account === "real" ? "USDT" : "VST";
  return { label: asset, of: (pricePct: number) => (pricePct / 100) * ps.allocationValue * lev, unit: ` ${asset}`, size: `${ps.allocationValue} ${asset} · ${lev}x` };
}
export type Money = ReturnType<typeof money>;

export function useCabReport(days: number) {
  return useQuery({ queryKey: ["me-bot-cab", days], queryFn: () => api<CabReport>(`/me/bot-report/cab${days ? `?days=${days}` : ""}`), refetchInterval: 300_000 });
}
export function useNihilistReport() {
  return useQuery({ queryKey: ["me-bot-nihilist"], queryFn: () => api<NhResponse>("/me/bot-report/nihilist"), refetchInterval: 60_000 });
}

/** One line of results inside a strategy card of the cabinet (owner 2026-11-06: choose by the numbers). */
export function ResultLine({ name, s, m }: { name: string; s: Stats | undefined; m: Money }) {
  if (!s || !s.n) return <span className="block text-muted-foreground">{name}: сделок нет</span>;
  const res = m.of(s.sum), avg = m.of(s.avg), dd = m.of(s.maxDd);
  return (
    <span className="block tabular">
      <b>{name}</b> · {s.n} сделок · в плюс {Math.round(s.winPct)}% · результат <b className={tone(res)}>{fmt(res)}{m.unit}</b>
      {" "}· среднее/сделку <b className={tone(avg)}>{fmt(avg)}{m.unit}</b>
      {" "}· просадка <span className="text-destructive">−{Math.abs(dd).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}{m.unit}</span>
    </span>
  );
}
export { CAB_EXITS, CAB_PATTERNS, PERIODS as CAB_PERIODS, d8 };

function Row({ name, s, m, showAverage = false }: { name: string; s: Stats | undefined; m: Money; showAverage?: boolean }) {
  if (!s || !s.n) return <tr className="border-t border-border"><td className="py-2 pr-2 font-bold">{name}</td><td colSpan={showAverage ? 5 : 4} className="py-2 text-muted-foreground">сделок нет</td></tr>;
  const res = m.of(s.sum), avg = m.of(s.avg), dd = m.of(s.maxDd);
  return (
    <tr className="border-t border-border tabular">
      <td className="py-2 pr-2 font-bold">{name}</td>
      <td className="py-2 pr-2 text-right">{s.n}</td>
      <td className="py-2 pr-2 text-right">{Math.round(s.winPct)}%</td>
      <td className={`py-2 pr-2 text-right font-bold ${tone(res)}`}>{fmt(res)}{m.unit}</td>
      {showAverage && <td className={`py-2 pr-2 text-right ${tone(avg)}`}>{fmt(avg)}{m.unit}</td>}
      <td className="py-2 pr-2 text-right text-destructive">{dd ? `−${Math.abs(dd).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}${m.unit}` : "—"}</td>
    </tr>
  );
}
function Table({ children, m, showAverage = false }: { children: React.ReactNode; m: Money; showAverage?: boolean }) {
  return (
    <div className="overflow-x-auto border border-border bg-card px-3">
      <table className={`w-full ${showAverage ? "min-w-[600px]" : "min-w-[480px]"} text-xs`}>
        <thead><tr className="text-muted-foreground">
          <th className="py-2 pr-2 text-left font-normal">Как вести</th><th className="py-2 pr-2 text-right font-normal">Сделок</th>
          <th className="py-2 pr-2 text-right font-normal">В плюс</th><th className="py-2 pr-2 text-right font-normal">Результат, {m.label}</th>
          {showAverage && <th className="py-2 pr-2 text-right font-normal">Среднее/сделку, {m.label}</th>}
          <th className="py-2 text-right font-normal">Просадка</th>
        </tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
function Fail({ q }: { q: { isLoading: boolean; error: unknown } }) {
  if (q.isLoading) return <div className="h-32 animate-pulse border border-border bg-card" />;
  if (q.error) return <p className="border border-destructive/40 p-4 text-sm text-destructive">{(q.error as Error).message || "Не удалось загрузить"}</p>;
  return null;
}

function Cab({ m }: { m: Money }) {
  const [days, setDays] = useState(180);
  const q = useCabReport(days);
  const r = q.data;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid grid-cols-3 border border-border sm:grid-cols-5">
          {PERIODS.map(([n, label]) => (
            <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)}
              className={`min-h-10 px-2 text-xs font-bold sm:px-3 ${days === n ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>{label}</button>
          ))}
        </div>
        {r && <span className="text-xs text-muted-foreground">Сделки REAL {d8(r.from)} — {d8(r.to)} · закрытых {r.trades}</span>}
      </div>
      <Fail q={q} />
      {r && (
        <>
          <Table m={m} showAverage>{CAB_EXITS.map(([id, name]) => <Row key={id} name={name} s={r.exits?.[id]} m={m} showAverage />)}</Table>
          <h3 className="pt-2 text-sm font-bold">По паттернам</h3>
          {CAB_PATTERNS.map(([pid, pname]) => (
            <div key={pid} className="space-y-1">
              <p className="text-xs font-bold">{pname}</p>
              <Table m={m} showAverage>{CAB_EXITS.map(([id, name]) => <Row key={id} name={name} s={r.byPattern?.[pid]?.[id]} m={m} showAverage />)}</Table>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function bestCabVariant(r: CabReport | undefined) {
  if (!r?.exits) return null;
  let best: { id: string; label: string; stats: Stats } | null = null;
  for (const [id, label] of CAB_EXITS) {
    const s = r.exits[id];
    if (!s || !s.n) continue;
    if (!best || s.sum > best.stats.sum) best = { id, label, stats: s };
  }
  return best;
}

function bestNihilistVariant(ds: NhDataset | null) {
  if (!ds) return null;
  let best: { id: string; label: string; stats: Stats } | null = null;
  for (const item of ds.groups?.all ?? []) {
    if (!item.stats?.n) continue;
    if (!best || item.stats.sum > best.stats.sum) best = { id: item.id, label: item.label, stats: item.stats };
  }
  return best;
}

function Nihilist({ m }: { m: Money }) {
  const q = useNihilistReport();
  const dataset = nhDatasets(q.data)[0] ?? null;
  const rows = dataset?.groups?.all ?? [];
  return (
    <div className="space-y-3">
      {dataset && (
        <p className="text-xs text-muted-foreground">
          Реальные закрытые сделки (REAL, 180 дней): {d8(dataset.from)} — {d8(dataset.to)} · закрытых {dataset.trades}
        </p>
      )}
      <Fail q={q} />
      {q.data && !dataset && <p className="border border-border bg-card p-4 text-sm text-muted-foreground">Закрытых реальных сделок за последние 180 дней пока нет.</p>}
      {dataset && <Table m={m}>{rows.map((item) => <Row key={item.id} name={item.label} s={item.stats} m={m} />)}</Table>}
    </div>
  );
}

export default function SubBots() {
  const sub = useSubscription().data?.subscription;
  const [tab, setTab] = useState<BotSource>("cab");
  const m = money(sub?.positionSettings, sub?.tradingAccount ?? "vst");
  const cab180 = useCabReport(180);
  const nh = useNihilistReport();
  const cabBest = bestCabVariant(cab180.data);
  const nhBestDs = nhDatasets(nh.data)[0] ?? null;
  const nhBest = bestNihilistVariant(nhBestDs);
  const nhDsLabel = nhBestDs ? "REAL · 180 дней" : "нет сделок";
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div className="grid gap-3 sm:grid-cols-2" data-testid="best-per-bot-summary">
        <button type="button" onClick={() => setTab("cab")}
          className={`border bg-card p-3 text-left transition-colors ${tab === "cab" ? "border-primary" : "border-border hover:border-primary/40"}`}>
          <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.cab} · лучший итог (REAL · 180 дней)</span>
          {cabBest ? (
            <>
              <span className="mt-1 block text-sm font-bold">{cabBest.label}</span>
              <span className="mt-1 block text-xs tabular">
                итог <b className={tone(m.of(cabBest.stats.sum))}>{fmt(m.of(cabBest.stats.sum))}{m.unit}</b> · {cabBest.stats.n} сделок · {d8(cab180.data?.from ?? null)} — {d8(cab180.data?.to ?? null)}
              </span>
            </>
          ) : (
            <span className="mt-1 block text-xs text-muted-foreground">{cab180.isLoading ? "Загрузка…" : "Нет закрытых сделок"}</span>
          )}
        </button>
        <button type="button" onClick={() => setTab("nihilist")}
          className={`border bg-card p-3 text-left transition-colors ${tab === "nihilist" ? "border-primary" : "border-border hover:border-primary/40"}`}>
          <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.nihilist} · лучший итог ({nhBestDs ? nhDsLabel : "—"})</span>
          {nhBest && nhBestDs ? (
            <>
              <span className="mt-1 block text-sm font-bold">{nhBest.label}</span>
              <span className="mt-1 block text-xs tabular">
                итог <b className={tone(m.of(nhBest.stats.sum))}>{fmt(m.of(nhBest.stats.sum))}{m.unit}</b> · {nhBest.stats.n} сделок · {d8(nhBestDs.from)} — {d8(nhBestDs.to)}
              </span>
            </>
          ) : (
            <span className="mt-1 block text-xs text-muted-foreground">{nh.isLoading ? "Загрузка…" : "Нет закрытых сделок"}</span>
          )}
        </button>
      </div>
      <div role="tablist" className="flex gap-1 border-b border-border">
        {(["cab", "nihilist"] as const).map((id) => (
          <button key={id} role="tab" type="button" aria-label={BOT_BRAND_NAMES[id]} aria-selected={tab === id} onClick={() => setTab(id)}
            className={`-mb-px flex min-h-14 min-w-0 flex-1 items-center justify-center border border-b-0 px-2 ${tab === id ? "border-border bg-card" : "border-transparent text-muted-foreground"}`}>
            <BotBrand source={id} size="sm" />
          </button>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        Только фактические закрытые сделки бота на счёте REAL, пересчитанные на ваш размер ({m.size}), без реинвеста.
        Это описание прошлых сделок, не прогноз.
      </p>
      {tab === "cab" ? <Cab m={m} /> : <Nihilist m={m} />}
    </div>
  );
}
