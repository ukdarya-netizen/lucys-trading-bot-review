// «CAB и Нигилист» (owner 2026-11-04): results only — one tab per signal bot, every way of leading its
// trades with what it would have given to the deposit at the owner's size (CAB on its real closed
// signals, computed in CAB; Nihilist on its backtest and real signals). Nothing is chosen here: the
// strategy, on/off, size and Bitcoin of the owner's account are all in «Мой кабинет». Owner 2026-11-14: Bitcoin Margin
// Master — its virtual ladders by pattern family and side (decide in January).
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, Play } from "lucide-react";
import { Link } from "wouter";
import { OwnerStrategyCard } from "@/components/owner-strategy-card";
import { StrategyCard, StrategySection, NIHILIST_DESCRIPTIONS } from "@/components/StrategyCard";
import { ExitRules } from "@/components/ExitRules";
import { LoadingOrError, useExecutor, type Status } from "@/components/executor-ui";
import { num } from "@/components/form-bits";
import { api, ApiFailure } from "@/lib/subscriber-api";
import { bestNihilist, NH_SIDES } from "./subscriber/SubBots";
import { BotBrand, BOT_BRAND_NAMES, BOT_SOURCES, type BotSource } from "@/components/BotBrand";
import { BtcMmReport } from "@/components/BtcMm";

type Source = BotSource;

export default function StrategiesPage() {
  const ex = useExecutor();
  const [tab, setTab] = useState<Source>(() => { try { const v = localStorage.getItem("strategies-tab"); return v === "nihilist" || v === "btc" ? v : "cab"; } catch { return "cab"; } });
  const choose = (t: Source) => { setTab(t); try { localStorage.setItem("strategies-tab", t); } catch { /* private mode */ } };
  const d = ex.data;
  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div role="tablist" className="flex gap-1 border-b border-border">
        {BOT_SOURCES.map((id) => (
          <button key={id} role="tab" type="button" aria-label={BOT_BRAND_NAMES[id]} aria-selected={tab === id} onClick={() => choose(id)}
            className={`-mb-px flex min-h-14 min-w-0 flex-1 items-center justify-center border border-b-0 px-2 sm:px-5 ${tab === id ? "border-border bg-card" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
            <BotBrand source={id} size="sm" />
          </button>
        ))}
      </div>
      {!d ? <LoadingOrError q={ex} /> : (
        <>
          {!d.enabled && <p className="border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive">Торговый бот выключен: в Secrets нет EXECUTOR_V2=1.</p>}
          <p className="border-l-4 border-primary bg-card p-3 text-sm">
            <b>Стратегии</b> — статистику считают сами боты ({BOT_BRAND_NAMES.cab}, {BOT_BRAND_NAMES.nihilist}, {BOT_BRAND_NAMES.btc}) по своим сигналам: те же цифры, что у них. В % движения цены, с комиссиями (описание прошлых сделок, не прогноз).
            Полная история счёта — в <Link href="/journal/overview" className="text-primary underline">«Мой результат»</Link>.
            Выбрать стратегию, размер и включить торговлю — в <Link href="/journal/my-bot" className="text-primary underline">«Мой кабинет»</Link>.
          </p>
          <BestPerBotSummary tab={tab} onSelect={choose} />
          {tab === "cab" ? <CabStrategies /> : tab === "nihilist" ? <NihilistStrategies d={d} /> : <BtcMmReport families={d.btc.families} />}
          <ExitRules source={tab} path="/journal/executor/exit-rules" />
        </>
      )}
    </div>
  );
}

type Stats = {
  n: number; open: number; winPct: number; stopPct: number; avg: number; sum: number; maxDd: number;
  half1: { n: number; avg: number | null }; half2: { n: number; avg: number | null };
};
type Group = "long_filtered" | "long_all" | "short";
type Report = {
  status: string; finishedAt: string | null; error: string | null; progress: { stage: string; done: number; total: number };
  datasets: Dataset[];
};
type Dataset = { name: "live"; from: string | null; to: string | null; trades: number; groups: Partial<Record<Group, Array<{ id: string; label: string; stats: Stats }>>> };
type NhResponse = { running: boolean; report: Report | null; sourceError?: string; staleAt?: string; staleError?: string };
const sg = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${num(Math.abs(v))}`;
const tone = (v: number) => (v > 0 ? "text-success" : v < 0 ? "text-destructive" : "");
const d8 = (s: string | null) => (s ? new Date(s).toLocaleString("ru-RU", { timeZone: "Europe/Samara", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");
const dShort = (s: string | null) => (s ? new Date(s).toLocaleDateString("ru-RU", { timeZone: "Europe/Samara", day: "2-digit", month: "2-digit" }) : "—");

function ResultLine({ name, r, showAverage = false }: { name: string; r: Stats | undefined; showAverage?: boolean }) {
  if (!r || !r.n) return <span className="block text-muted-foreground">{name}: сделок нет</span>;
  return (
    <span className="block tabular">
      <b>{name}</b> · {r.n} сделок · в плюс {Math.round(r.winPct)}% · итог{" "}
      <b className={tone(r.sum)}>{sg(r.sum)}%</b>
      {showAverage && <> · среднее/сделку <span className={tone(r.avg)}>{sg(r.avg)}%</span></>}
      {" "}· просадка <span className="text-destructive">−{num(r.maxDd)}%</span>
    </span>
  );
}

type BtcMmReportData = {
  asOf: string;
  ways: Array<{ id: string; label: string }>;
  groups: Array<{ family: string; side: "long" | "short"; firstAt: string; lastAt: string; ways: Record<string, { n: number; sumPct: number }> }>;
};

function BestPerBotSummary({ tab, onSelect }: { tab: Source; onSelect: (t: Source) => void }) {
  const cabQ = useQuery({
    queryKey: ["cab-report", 180, "bot"],
    queryFn: () => api<CabReport>("/journal/executor/cab-report?days=180"),
    refetchInterval: 300_000,
  });
  const nhQ = useQuery({
    queryKey: ["nihilist-report"],
    queryFn: () => api<NhResponse>("/journal/executor/nihilist-report"),
    refetchInterval: 60_000,
  });
  const btcQ = useQuery({
    queryKey: ["btcmm-report"],
    queryFn: () => api<BtcMmReportData>("/journal/executor/btcmm-report"),
    refetchInterval: 5 * 60_000,
  });

  let cabBest: { label: string; stats: Stats } | null = null;
  for (const [id, label] of CAB_EXITS) {
    const s = cabQ.data?.exits?.[id];
    if (s && s.n && (!cabBest || s.sum > cabBest.stats.sum)) cabBest = { label, stats: s };
  }

  const nhDs = (nhQ.data?.report?.datasets ?? []).find((x) => x.name === "live") ?? null;
  const nhBest = bestNihilist(nhDs);


  let btcBest: { label: string; n: number; sumPct: number; from: string | null; to: string | null } | null = null;
  if (btcQ.data) {
    for (const w of btcQ.data.ways) {
      let n = 0, sumPct = 0;
      let from: string | null = null, to: string | null = null;
      for (const g of btcQ.data.groups) {
        const c = g.ways[w.id];
        if (!c || !c.n) continue;
        n += c.n; sumPct += c.sumPct;
        if (!from || g.firstAt < from) from = g.firstAt;
        if (!to || g.lastAt > to) to = g.lastAt;
      }
      if (n > 0 && (!btcBest || sumPct > btcBest.sumPct)) {
        btcBest = { label: w.id === "mm" ? `Как ${BOT_BRAND_NAMES.btc}` : w.label, n, sumPct, from, to };
      }
    }
  }

  return (
    <div className="grid gap-3 md:grid-cols-3" data-testid="best-per-bot-summary">
      <button type="button" onClick={() => onSelect("cab")}
        className={`border bg-card p-3 text-left transition-colors ${tab === "cab" ? "border-primary" : "border-border hover:border-primary/40"}`}>
        <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.cab} · лучший итог (расчёт {BOT_BRAND_NAMES.cab} · 180 дней)</span>
        {cabBest ? (
          <>
            <span className="mt-1 block text-sm font-bold">{cabBest.label}</span>
            <span className="mt-1 block text-xs tabular">
              итог <b className={tone(cabBest.stats.sum)}>{sg(cabBest.stats.sum)}%</b> · {cabBest.stats.n} сделок · {dShort(cabQ.data?.from ?? null)} — {dShort(cabQ.data?.to ?? null)}
            </span>
          </>
        ) : <span className="mt-1 block text-xs text-muted-foreground">{cabQ.isLoading ? "Загрузка…" : "Нет закрытых сделок"}</span>}
      </button>

      <button type="button" onClick={() => onSelect("nihilist")}
        className={`border bg-card p-3 text-left transition-colors ${tab === "nihilist" ? "border-primary" : "border-border hover:border-primary/40"}`}>
        <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.nihilist} · лучший итог (расчёт {BOT_BRAND_NAMES.nihilist}, лонги + шорты)</span>
        {nhBest && nhDs ? (
          <>
            <span className="mt-1 block text-sm font-bold">{nhBest.label}</span>
            <span className="mt-1 block text-xs tabular">
              итог <b className={tone(nhBest.sum)}>{sg(nhBest.sum)}%</b> · {nhBest.n} сделок · {dShort(nhDs.from)} — {dShort(nhDs.to)}
            </span>
          </>
        ) : <span className="mt-1 block text-xs text-muted-foreground">{nhQ.isLoading ? "Загрузка…" : "Нет закрытых сделок"}</span>}
      </button>

      <button type="button" onClick={() => onSelect("btc")}
        className={`border bg-card p-3 text-left transition-colors ${tab === "btc" ? "border-primary" : "border-border hover:border-primary/40"}`}>
        <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.btc} · лучший итог (расчёт {BOT_BRAND_NAMES.btc})</span>
        {btcBest ? (
          <>
            <span className="mt-1 block text-sm font-bold">{btcBest.label}</span>
            <span className="mt-1 block text-xs tabular">
              итог <b className={tone(btcBest.sumPct)}>{sg(btcBest.sumPct)}%</b> · {btcBest.n} сделок · {dShort(btcBest.from)} — {dShort(btcBest.to)}
            </span>
          </>
        ) : <span className="mt-1 block text-xs text-muted-foreground">{btcQ.isLoading ? "Загрузка…" : "Нет закрытых сделок"}</span>}
      </button>
    </div>
  );
}

type CabReport = {
  days: number | null; from: string | null; to: string | null; trades: number;
  own?: boolean; signals?: number; calculatedAt?: string | null; staleAt?: string; staleError?: string;
  exits: Record<string, Stats>; byPattern: Record<string, Record<string, Stats>>;
};
const CAB_PERIODS: Array<[number, string]> = [[180, "180 дней"], [90, "90 дней"], [60, "60 дней"], [30, "30 дней"], [0, "всё время"]];
const CAB_EXITS: Array<[string, string]> = [["follow_cab", `как ${BOT_BRAND_NAMES.cab}`], ["take5", "+5%"], ["take8", "+8%"], ["take10", "+10%"]];

/** CAB: CAB's own report — each strategy on CAB's closed signals. */
function CabStrategies() {
  const [days, setDays] = useState(180);
  const rep = useQuery({
    queryKey: ["cab-report", days, "bot"],
    queryFn: () => api<CabReport>(`/journal/executor/cab-report?days=${days}`), refetchInterval: 300_000,
  });
  const r = rep.data;
  const toolbar = (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid grid-cols-3 border border-border sm:grid-cols-5">
          {CAB_PERIODS.map(([n, label]) => (
            <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)}
              className={`min-h-10 px-3 text-xs font-bold ${days === n ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>{label}</button>
          ))}
        </div>
        <span className="text-xs text-muted-foreground">{rep.isLoading ? "Загрузка…" : rep.error ? (rep.error as Error).message : r ? `Расчёт ${BOT_BRAND_NAMES.cab} ${d8(r.from)} — ${d8(r.to)}, сигналов ${r.trades}` : ""}</span>
      </div>
      {r && (
        <p className="text-xs text-muted-foreground">
          {r.staleError ? <span className="block text-destructive">{BOT_BRAND_NAMES.cab} сейчас не отвечает ({r.staleError}) — показан расчёт от {d8(r.staleAt ?? null)}.</span> : null}
          Расчёт самого {BOT_BRAND_NAMES.cab} по его закрытым сигналам (без BTC) — те же сигналы, что в его статистике.
          Все показатели — в % движения цены (без плеча и без пересчёта в валюту), с комиссиями. Среднее — результат на одну сделку; это описание прошлых сделок, не прогноз.
        </p>
      )}
    </>
  );
  const extra = (id: string, choices: { patterns: Array<{ id: string; label: string }> }) => {
    if (!r) return null;
    if (id === "patterns") {
      return (
        <span className="mt-3 block space-y-1 border-t border-border pt-2 text-xs">
          {choices.patterns.map((p) => {
            const st = r.byPattern?.[p.id];
            return (
              <span key={p.id} className="block tabular">
                <b>{p.label}</b>{!st ? <span className="text-muted-foreground"> · сделок нет</span> : <> · {st.follow_cab?.n ?? 0} сделок · итог{" "}
                  {CAB_EXITS.map(([e, label], i) => {
                    const stats = st[e];
                    const g = stats?.n ? stats.sum : null;
                    const avg = stats?.n ? stats.avg : null;
                    return <span key={e}>{i ? " · " : ""}{label} <span className={g === null ? "" : tone(g)}>{g === null ? "—" : `${sg(g)}%`}</span>
                      {avg !== null && <span className="text-muted-foreground"> · ср./сделку {sg(avg)}%</span>}</span>;
                  })}</>}
              </span>
            );
          })}
        </span>
      );
    }
    return <span className="mt-3 block border-t border-border pt-2 text-xs"><ResultLine name="Итого" r={r.exits?.[id]} showAverage /></span>;
  };
  return <OwnerStrategyCard toolbar={toolbar} extra={extra} readOnly />;
}

function NihilistStrategies({ d }: { d: Status }) {
  const rep = useQuery({ queryKey: ["nihilist-report"], queryFn: () => api<NhResponse>("/journal/executor/nihilist-report"), refetchInterval: 60_000 });
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const run = useMutation({
    mutationFn: () => api("/journal/executor/nihilist-report/run", { method: "POST" }),
    onSuccess: () => void rep.refetch(),
    onError: (e) => setMsg({ text: e instanceof ApiFailure ? e.message : "Не удалось запустить", bad: true }),
  });
  const current = d.nihilist.settings.strategy;
  const strategies = d.nihilist.strategies;
  const report = rep.data?.report ?? null;
  const running = Boolean(rep.data?.running) || report?.status === "running";
  const dataset = (report?.datasets ?? []).find((x) => x.name === "live") ?? null;

  return (
    <StrategySection title={`Как вести сделки ${BOT_BRAND_NAMES.nihilist}`} current={strategies.find((x) => x.id === current)?.label ?? current} message={msg}>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={running || run.isPending} onClick={() => run.mutate()}
          className="flex min-h-10 items-center gap-2 border border-border px-3 text-xs font-bold hover:border-primary disabled:opacity-50">
          {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
          {running ? "Считается…" : report ? "Пересчитать" : "Посчитать результаты"}
        </button>
        <span className="text-xs text-muted-foreground">
          {rep.error ? (rep.error as Error).message
            : rep.data?.sourceError ? `${BOT_BRAND_NAMES.nihilist}: ${rep.data.sourceError}`
            : rep.data?.staleError ? `${BOT_BRAND_NAMES.nihilist} сейчас не отвечает (${rep.data.staleError}) — показан прошлый расчёт`
            : !report ? `Расчёт идёт в ${BOT_BRAND_NAMES.nihilist} и не задерживает сигналы.`
            : report.status === "running" ? `Идёт расчёт: ${report.progress.done} из ${report.progress.total}`
            : report.status === "failed" ? `Ошибка: ${report.error}` : `Посчитано ${d8(report.finishedAt)}`}
        </span>
      </div>
      {dataset && (
        <p className="text-xs text-muted-foreground">
          Расчёт самого {BOT_BRAND_NAMES.nihilist} по его реальным сигналам ({d8(dataset.from)} — {d8(dataset.to)}, сигналов {dataset.trades}).
          Все показатели — в % движения цены (без плеча и без пересчёта в валюту), с комиссиями.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {strategies.map((st, i) => (
          <StrategyCard key={st.id} index={i + 1} label={st.label} description={NIHILIST_DESCRIPTIONS[st.id]}
            saved={current === st.id} active={current === st.id} readOnly>
            {dataset && (
              <span className="mt-3 block space-y-1 border-t border-border pt-2 text-xs">
                {NH_SIDES.map(([g, name]) => <ResultLine key={g} name={name} r={dataset.groups?.[g]?.find((x) => x.id === st.id)?.stats} />)}
              </span>
            )}
          </StrategyCard>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">Если {BOT_BRAND_NAMES.nihilist} закрывает сделку по сроку, бот закрывает её при любой стратегии.</p>
    </StrategySection>
  );
}
