/**
 * The bots' own results for a subscriber — what each way of leading the trades gives, as each source bot calculates
 * it on its own signals (owner 2026-12-17: statistics come from the bots themselves). Read only.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BotBrand, BOT_BRAND_NAMES, type BotSource } from "@/components/BotBrand";
import { api } from "@/lib/subscriber-api";

type Stats = {
  n: number; open: number; winPct: number; stopPct: number; avg: number; sum: number; maxDd: number;
  half1: { n: number; avg: number | null }; half2: { n: number; avg: number | null };
};
type CabReport = { days: number | null; from: string | null; to: string | null; trades: number; exits: Record<string, Stats>; byPattern: Record<string, Record<string, Stats>> };
type NhDataset = { name: "live"; from: string | null; to: string | null; trades: number; groups: Partial<Record<Group, Array<{ id: string; label: string; stats: Stats }>>> };
type Group = "long_filtered" | "long_all" | "short";
type NhReport = {
  status: string; finishedAt: string | null; error: string | null;
  datasets: NhDataset[];
};
type NhResponse = { running: boolean; report: NhReport | null };
/** Nihilist's own calculation on its real signals (no backtest). */
export function nhDatasets(data: NhResponse | undefined): NhDataset[] {
  return (data?.report?.datasets ?? []).filter((x) => x.name === "live");
}
/** Nihilist reports longs (that pass its filter) and shorts apart; per strategy both sides. */
export const NH_SIDES: Array<[Group, string]> = [["long_filtered", "Лонги"], ["short", "Шорты"]];
export function nhStrategies(ds: NhDataset | null): Array<{ id: string; label: string; sides: Array<[string, Stats | undefined]> }> {
  if (!ds) return [];
  const base = ds.groups?.long_filtered ?? ds.groups?.short ?? [];
  return base.map((m) => ({
    id: m.id, label: m.label,
    sides: NH_SIDES.map(([g, name]) => [name, ds.groups?.[g]?.find((x) => x.id === m.id)?.stats] as [string, Stats | undefined]),
  }));
}
/** Best Nihilist strategy by the total of both sides (trades and % add up). */
export function bestNihilist(ds: NhDataset | null): { label: string; n: number; sum: number } | null {
  let best: { label: string; n: number; sum: number } | null = null;
  for (const m of nhStrategies(ds)) {
    const n = m.sides.reduce((a, [, st]) => a + (st?.n ?? 0), 0);
    const sum = m.sides.reduce((a, [, st]) => a + (st?.n ? st.sum : 0), 0);
    if (n && (!best || sum > best.sum)) best = { label: m.label, n, sum };
  }
  return best;
}

const CAB_EXITS: Array<[string, string]> = [["follow_cab", `Как ${BOT_BRAND_NAMES.cab}`], ["take5", "Фикс +5%"], ["take8", "Фикс +8%"], ["take10", "Фикс +10%"]];
const CAB_PATTERNS: Array<[string, string]> = [
  ["stealth_breakout", "Stealth"], ["neon_support_bounce", "ABNeon"], ["impulse_buy", "Impulse Buy"], ["liquidation_cascade", "Liquidation Cascade"],
];
const PERIODS: Array<[number, string]> = [[180, "180 дней"], [90, "90 дней"], [60, "60 дней"], [30, "30 дней"], [0, "всё время"]];

const fmt = (v: number, d = 1) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("ru-RU", { maximumFractionDigits: d })}`;
const tone = (v: number | null) => (v === null ? "" : v > 0 ? "text-success" : v < 0 ? "text-destructive" : "");
const d8 = (s: string | null) => (s ? new Date(s).toLocaleDateString("ru-RU", { timeZone: "Europe/Samara", day: "2-digit", month: "2-digit" }) : "—");

export function useCabReport(days: number) {
  return useQuery({ queryKey: ["me-bot-cab", days], queryFn: () => api<CabReport>(`/me/bot-report/cab${days ? `?days=${days}` : ""}`), refetchInterval: 300_000 });
}
export function useNihilistReport() {
  return useQuery({ queryKey: ["me-bot-nihilist"], queryFn: () => api<NhResponse>("/me/bot-report/nihilist"), refetchInterval: 60_000 });
}

/** One line of results inside a strategy card of the cabinet — clean price movement %. */
export function ResultLine({ name, s }: { name: string; s: Stats | undefined }) {
  if (!s || !s.n) return <span className="block text-muted-foreground">{name}: сделок нет</span>;
  return (
    <span className="block tabular">
      <b>{name}</b> · {s.n} сделок · в плюс {Math.round(s.winPct)}% · результат <b className={tone(s.sum)}>{fmt(s.sum)}%</b>
      {" "}· среднее/сделку <b className={tone(s.avg)}>{fmt(s.avg)}%</b>
      {" "}· просадка <span className="text-destructive">−{Math.abs(s.maxDd).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%</span>
    </span>
  );
}
export { CAB_EXITS, CAB_PATTERNS, PERIODS as CAB_PERIODS, d8 };

function Row({ name, s, showAverage = false }: { name: string; s: Stats | undefined; showAverage?: boolean }) {
  if (!s || !s.n) return <tr className="border-t border-border"><td className="py-2 pr-2 font-bold">{name}</td><td colSpan={showAverage ? 5 : 4} className="py-2 text-muted-foreground">сделок нет</td></tr>;
  return (
    <tr className="border-t border-border tabular">
      <td className="py-2 pr-2 font-bold">{name}</td>
      <td className="py-2 pr-2 text-right">{s.n}</td>
      <td className="py-2 pr-2 text-right">{Math.round(s.winPct)}%</td>
      <td className={`py-2 pr-2 text-right font-bold ${tone(s.sum)}`}>{fmt(s.sum)}%</td>
      {showAverage && <td className={`py-2 pr-2 text-right ${tone(s.avg)}`}>{fmt(s.avg)}%</td>}
      <td className="py-2 pr-2 text-right text-destructive">{s.maxDd ? `−${Math.abs(s.maxDd).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%` : "—"}</td>
    </tr>
  );
}
function Table({ children, showAverage = false }: { children: React.ReactNode; showAverage?: boolean }) {
  return (
    <div className="overflow-x-auto border border-border bg-card px-3">
      <table className={`w-full ${showAverage ? "min-w-[600px]" : "min-w-[480px]"} text-xs`}>
        <thead><tr className="text-muted-foreground">
          <th className="py-2 pr-2 text-left font-normal">Как вести</th><th className="py-2 pr-2 text-right font-normal">Сделок</th>
          <th className="py-2 pr-2 text-right font-normal">В плюс</th><th className="py-2 pr-2 text-right font-normal">Результат, %</th>
          {showAverage && <th className="py-2 pr-2 text-right font-normal">Среднее/сделку, %</th>}
          <th className="py-2 text-right font-normal">Просадка, %</th>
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

function Cab() {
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
        {r && <span className="text-xs text-muted-foreground">Расчёт {BOT_BRAND_NAMES.cab} по его закрытым сигналам {d8(r.from)} — {d8(r.to)} · сигналов {r.trades}</span>}
      </div>
      <Fail q={q} />
      {r && (
        <>
          <Table showAverage>{CAB_EXITS.map(([id, name]) => <Row key={id} name={name} s={r.exits?.[id]} showAverage />)}</Table>
          <h3 className="pt-2 text-sm font-bold">По паттернам</h3>
          {CAB_PATTERNS.map(([pid, pname]) => (
            <div key={pid} className="space-y-1">
              <p className="text-xs font-bold">{pname}</p>
              <Table showAverage>{CAB_EXITS.map(([id, name]) => <Row key={id} name={name} s={r.byPattern?.[pid]?.[id]} showAverage />)}</Table>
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

function Nihilist() {
  const q = useNihilistReport();
  const dataset = nhDatasets(q.data)[0] ?? null;
  return (
    <div className="space-y-3">
      {dataset && (
        <p className="text-xs text-muted-foreground">
          Расчёт {BOT_BRAND_NAMES.nihilist} по его реальным сигналам: {d8(dataset.from)} — {d8(dataset.to)} · сигналов {dataset.trades}
        </p>
      )}
      <Fail q={q} />
      {q.data && !dataset && <p className="border border-border bg-card p-4 text-sm text-muted-foreground">{BOT_BRAND_NAMES.nihilist} ещё не посчитал результаты.</p>}
      {dataset && <Table>{nhStrategies(dataset).flatMap((m) => m.sides.map(([side, st]) => <Row key={`${m.id}-${side}`} name={`${m.label} · ${side}`} s={st} />))}</Table>}
    </div>
  );
}

export default function SubBots() {
  const [tab, setTab] = useState<BotSource>("cab");
  const cab180 = useCabReport(180);
  const nh = useNihilistReport();
  const cabBest = bestCabVariant(cab180.data);
  const nhBestDs = nhDatasets(nh.data)[0] ?? null;
  const nhBest = bestNihilist(nhBestDs);
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div className="grid gap-3 sm:grid-cols-2" data-testid="best-per-bot-summary">
        <button type="button" onClick={() => setTab("cab")}
          className={`border bg-card p-3 text-left transition-colors ${tab === "cab" ? "border-primary" : "border-border hover:border-primary/40"}`}>
          <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.cab} · лучший итог (расчёт {BOT_BRAND_NAMES.cab} · 180 дней)</span>
          {cabBest ? (
            <>
              <span className="mt-1 block text-sm font-bold">{cabBest.label}</span>
              <span className="mt-1 block text-xs tabular">
                итог <b className={tone(cabBest.stats.sum)}>{fmt(cabBest.stats.sum)}%</b> · {cabBest.stats.n} сделок · {d8(cab180.data?.from ?? null)} — {d8(cab180.data?.to ?? null)}
              </span>
            </>
          ) : (
            <span className="mt-1 block text-xs text-muted-foreground">{cab180.isLoading ? "Загрузка…" : "Нет данных"}</span>
          )}
        </button>
        <button type="button" onClick={() => setTab("nihilist")}
          className={`border bg-card p-3 text-left transition-colors ${tab === "nihilist" ? "border-primary" : "border-border hover:border-primary/40"}`}>
          <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.nihilist} · лучший итог (расчёт {BOT_BRAND_NAMES.nihilist}, лонги + шорты)</span>
          {nhBest && nhBestDs ? (
            <>
              <span className="mt-1 block text-sm font-bold">{nhBest.label}</span>
              <span className="mt-1 block text-xs tabular">
                итог <b className={tone(nhBest.sum)}>{fmt(nhBest.sum)}%</b> · {nhBest.n} сделок · {d8(nhBestDs.from)} — {d8(nhBestDs.to)}
              </span>
            </>
          ) : (
            <span className="mt-1 block text-xs text-muted-foreground">{nh.isLoading ? "Загрузка…" : "Нет данных"}</span>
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
        Статистику считают сами боты по своим сигналам — те же цифры, что у них. Все показатели — в % движения цены (без плеча и без пересчёта в валюту), с комиссиями.
        Это описание прошлых сделок, не прогноз.
      </p>
      {tab === "cab" ? <Cab /> : <Nihilist />}
    </div>
  );
}
