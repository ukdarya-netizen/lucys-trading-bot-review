// «CAB и Нигилист» (owner 2026-11-04): results only — one tab per signal bot, every way of leading its
// trades with what it would have given to the deposit at the owner's size (CAB on its real closed
// signals, computed in CAB; Nihilist on its backtest and real signals). Nothing is chosen here: the
// strategy, on/off, size and Bitcoin of the owner's account are all in «Мой кабинет». Owner 2026-11-14: Bitcoin Margin
// Master — its virtual ladders by pattern family and side (decide in January).
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { OwnerStrategyCard } from "@/components/owner-strategy-card";
import { StrategyCard, StrategySection, NIHILIST_DESCRIPTIONS } from "@/components/StrategyCard";
import { LoadingOrError, ownerAccountOf, useExecutor, type Status } from "@/components/executor-ui";
import { num } from "@/components/form-bits";
import { api } from "@/lib/subscriber-api";
import { BotBrand, BOT_BRAND_NAMES, BOT_SOURCES, type BotSource } from "@/components/BotBrand";
import { BtcMmReport } from "@/components/BtcMm";

type Source = BotSource;
const LEVERAGE = 10;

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
            <b>Стратегии</b> — статистика только по реальным закрытым сделкам на счёте REAL, пересчитанная на ваш текущий размер сделки (описание прошлых сделок, не прогноз).
            Полная история счёта — в <Link href="/journal/overview" className="text-primary underline">«Мой результат»</Link>.
            Выбрать стратегию, размер и включить торговлю — в <Link href="/journal/my-bot" className="text-primary underline">«Мой кабинет»</Link>.
          </p>
          <BestPerBotSummary d={d} tab={tab} onSelect={choose} />
          {tab === "cab" ? <CabStrategies d={d} /> : tab === "nihilist" ? <NihilistStrategies d={d} /> : <BtcMmReport families={d.btc.families} />}
        </>
      )}
    </div>
  );
}

function money(d: Status) {
  const equity = ownerAccountOf(d)?.balance?.equity ?? null;
  const asset = ownerAccountOf(d)?.env === "real" ? "USDT" : "VST";
  return { equity, asset };
}
const sizeText = (mode: "percent" | "amount", value: number, asset: string) => (mode === "percent" ? `${value}% от баланса` : `${value} ${asset}`);

type Stats = {
  n: number; open: number; winPct: number; stopPct: number; avg: number; sum: number; maxDd: number;
  half1: { n: number; avg: number | null }; half2: { n: number; avg: number | null };
};
type Group = "all" | "long_filtered" | "short";
type Report = {
  status: string; finishedAt: string | null; error: string | null; progress: { stage: string; done: number; total: number };
  datasets: Dataset[];
};
type Dataset = { name: "live"; from: string | null; to: string | null; trades: number; groups: Partial<Record<Group, Array<{ id: string; label: string; stats: Stats }>>> };
type NhResponse = { running: boolean; report: Report | null; sourceError?: string };
const sg = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${num(Math.abs(v))}`;
const tone = (v: number) => (v > 0 ? "text-success" : v < 0 ? "text-destructive" : "");
const d8 = (s: string | null) => (s ? new Date(s).toLocaleString("ru-RU", { timeZone: "Europe/Samara", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");
const dShort = (s: string | null) => (s ? new Date(s).toLocaleDateString("ru-RU", { timeZone: "Europe/Samara", day: "2-digit", month: "2-digit" }) : "—");

/** Deposit growth at the owner's size for this bot: a trade's price move × 10x × the share of the balance put in. */
function depositOf(d: Status, s: { allocationMode: "percent" | "amount"; allocationValue: number }) {
  const { equity, asset } = money(d);
  const share = s.allocationMode === "percent" ? s.allocationValue / 100 : equity ? s.allocationValue / equity : null;
  const dep = (pricePct: number) => (share === null ? null : pricePct * LEVERAGE * share);
  const cash = (depPct: number | null) => (depPct === null || equity === null ? "" : ` (${sg((equity * depPct) / 100)} ${asset})`);
  const cashOnly = (pricePct: number) => (s.allocationMode === "amount" ? (pricePct / 100) * s.allocationValue * LEVERAGE : null);
  const fmtResult = (pricePct: number) => {
    const g = dep(pricePct);
    if (g !== null) return { val: g, text: `${sg(g)}%${cash(g)}` };
    const c = cashOnly(pricePct);
    if (c !== null) return { val: c, text: `${sg(c)} ${asset}` };
    return { val: null, text: "—" };
  };
  const fmtDd = (pricePct: number) => {
    const dd = dep(pricePct);
    if (dd !== null) return `−${num(dd)}%`;
    const c = cashOnly(pricePct);
    if (c !== null) return `−${num(c)} ${asset}`;
    return "—";
  };
  return { dep, cash, fmtResult, fmtDd, asset, size: sizeText(s.allocationMode, s.allocationValue, asset) };
}
type Dep = ReturnType<typeof depositOf>;

function ResultLine({ name, r, money: m, showAverage = false }: { name: string; r: Stats | undefined; money: Dep; showAverage?: boolean }) {
  if (!r || !r.n) return <span className="block text-muted-foreground">{name}: сделок нет</span>;
  const grow = m.fmtResult(r.sum), avg = m.fmtResult(r.avg), dd = m.fmtDd(r.maxDd);
  return (
    <span className="block tabular">
      <b>{name}</b> · {r.n} сделок · в плюс {Math.round(r.winPct)}% · депозит{" "}
      <b className={grow.val === null ? "" : tone(grow.val)}>{grow.text}</b>
      {showAverage && <> · среднее/сделку <span className={avg.val === null ? "" : tone(avg.val)}>{avg.text}</span></>}
      {" "}· просадка <span className="text-destructive">{dd}</span>
    </span>
  );
}

type BtcMmReportData = {
  asOf: string;
  ways: Array<{ id: string; label: string }>;
  groups: Array<{ family: string; side: "long" | "short"; firstAt: string; lastAt: string; ways: Record<string, { n: number; sumPct: number }> }>;
};

function BestPerBotSummary({ d, tab, onSelect }: { d: Status; tab: Source; onSelect: (t: Source) => void }) {
  const cabQ = useQuery({
    queryKey: ["cab-report", 180, "bot"],
    queryFn: () => api<CabReport>("/journal/executor/cab-report?days=180"),
    refetchInterval: 300_000,
  });
  const nhQ = useQuery({
    queryKey: ["nihilist-report"],
    queryFn: () => api<NhResponse>("/journal/executor/nihilist-report"),
    refetchInterval: 15_000,
  });
  const btcQ = useQuery({
    queryKey: ["btcmm-report"],
    queryFn: () => api<BtcMmReportData>("/journal/executor/btcmm-report"),
    refetchInterval: 5 * 60_000,
  });

  const cabM = depositOf(d, d.cab.settings);
  let cabBest: { label: string; stats: Stats } | null = null;
  for (const [id, label] of CAB_EXITS) {
    const s = cabQ.data?.exits?.[id];
    if (s && s.n && (!cabBest || s.sum > cabBest.stats.sum)) cabBest = { label, stats: s };
  }

  const nhM = depositOf(d, d.nihilist.settings);
  const nhDs = (nhQ.data?.report?.datasets ?? []).find((x) => x.name === "live") ?? null;
  let nhBest: { label: string; stats: Stats } | null = null;
  if (nhDs) {
    for (const item of nhDs.groups?.all ?? []) {
      if (item.stats?.n && (!nhBest || item.stats.sum > nhBest.stats.sum)) nhBest = { label: item.label, stats: item.stats };
    }
  }
  const nhDsTag = nhDs ? "REAL · 180 дней" : "—";

  const levOf = (famId: string) => d.btc.families.find((f) => f.id === famId)?.signalLeverage ?? 10;
  let btcBest: { label: string; n: number; marginSum: number; sumPct: number; from: string | null; to: string | null } | null = null;
  if (btcQ.data) {
    for (const w of btcQ.data.ways) {
      let n = 0, sumPct = 0, marginSum = 0;
      let from: string | null = null, to: string | null = null;
      for (const g of btcQ.data.groups) {
        const c = g.ways[w.id];
        if (!c || !c.n) continue;
        n += c.n; sumPct += c.sumPct; marginSum += c.sumPct * levOf(g.family);
        if (!from || g.firstAt < from) from = g.firstAt;
        if (!to || g.lastAt > to) to = g.lastAt;
      }
      if (n > 0 && (!btcBest || marginSum > btcBest.marginSum)) {
        btcBest = { label: w.id === "mm" ? `Как ${BOT_BRAND_NAMES.btc}` : w.label, n, marginSum, sumPct, from, to };
      }
    }
  }

  return (
    <div className="grid gap-3 md:grid-cols-3" data-testid="best-per-bot-summary">
      <button type="button" onClick={() => onSelect("cab")}
        className={`border bg-card p-3 text-left transition-colors ${tab === "cab" ? "border-primary" : "border-border hover:border-primary/40"}`}>
        <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.cab} · лучший итог (REAL · 180 дней)</span>
        {cabBest ? (() => {
          const res = cabM.fmtResult(cabBest.stats.sum);
          return (
            <>
              <span className="mt-1 block text-sm font-bold">{cabBest.label}</span>
              <span className="mt-1 block text-xs tabular">
                итог <b className={res.val === null ? "" : tone(res.val)}>{res.text}</b> · {cabBest.stats.n} сделок · {dShort(cabQ.data?.from ?? null)} — {dShort(cabQ.data?.to ?? null)}
              </span>
            </>
          );
        })() : <span className="mt-1 block text-xs text-muted-foreground">{cabQ.isLoading ? "Загрузка…" : "Нет закрытых сделок"}</span>}
      </button>

      <button type="button" onClick={() => onSelect("nihilist")}
        className={`border bg-card p-3 text-left transition-colors ${tab === "nihilist" ? "border-primary" : "border-border hover:border-primary/40"}`}>
        <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.nihilist} · лучший итог ({nhDs ? nhDsTag : "—"})</span>
        {nhBest && nhDs ? (() => {
          const res = nhM.fmtResult(nhBest.stats.sum);
          return (
            <>
              <span className="mt-1 block text-sm font-bold">{nhBest.label}</span>
              <span className="mt-1 block text-xs tabular">
                итог <b className={res.val === null ? "" : tone(res.val)}>{res.text}</b> · {nhBest.stats.n} сделок · {dShort(nhDs.from)} — {dShort(nhDs.to)}
              </span>
            </>
          );
        })() : <span className="mt-1 block text-xs text-muted-foreground">{nhQ.isLoading ? "Загрузка…" : "Нет закрытых сделок"}</span>}
      </button>

      <button type="button" onClick={() => onSelect("btc")}
        className={`border bg-card p-3 text-left transition-colors ${tab === "btc" ? "border-primary" : "border-border hover:border-primary/40"}`}>
        <span className="block text-xs text-muted-foreground">{BOT_BRAND_NAMES.btc} · лучший итог (REAL · 180 дней)</span>
        {btcBest ? (
          <>
            <span className="mt-1 block text-sm font-bold">{btcBest.label}</span>
            <span className="mt-1 block text-xs tabular">
              итог <b className={tone(btcBest.marginSum)}>{sg(btcBest.marginSum)}%</b> маржи · {btcBest.n} сделок · {dShort(btcBest.from)} — {dShort(btcBest.to)}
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

/** CAB: real closed trades on REAL by strategy. */
function CabStrategies({ d }: { d: Status }) {
  const [days, setDays] = useState(180);
  const rep = useQuery({
    queryKey: ["cab-report", days, "bot"],
    queryFn: () => api<CabReport>(`/journal/executor/cab-report?days=${days}`), refetchInterval: 300_000,
  });
  const m = depositOf(d, d.cab.settings);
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
        <span className="text-xs text-muted-foreground">{rep.isLoading ? "Загрузка…" : rep.error ? (rep.error as Error).message : r ? `Сделки REAL ${d8(r.from)} — ${d8(r.to)}, закрытых ${r.trades}` : ""}</span>
      </div>
      {r && (
        <p className="text-xs text-muted-foreground">
          Только фактические закрытые сделки {BOT_BRAND_NAMES.cab} на счёте REAL (без BTC, без симуляций и бэктестов).
          Депозит — прирост при вашем размере сделки ({m.size}, плечо {LEVERAGE}x), без реинвеста. Среднее — результат на одну закрытую сделку; это описание прошлых сделок, не прогноз.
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
                <b>{p.label}</b>{!st ? <span className="text-muted-foreground"> · сделок нет</span> : <> · {st.follow_cab?.n ?? 0} сделок · депозит{" "}
                  {CAB_EXITS.map(([e, label], i) => {
                    const stats = st[e];
                    const g = stats ? m.dep(stats.sum) : null;
                    const avg = stats?.n ? m.dep(stats.avg) : null;
                    return <span key={e}>{i ? " · " : ""}{label} <span className={g === null ? "" : tone(g)}>{g === null ? "—" : `${sg(g)}%`}</span>
                      {avg !== null && <span className="text-muted-foreground"> · ср./сделку {sg(avg)}%</span>}</span>;
                  })}</>}
              </span>
            );
          })}
        </span>
      );
    }
    return <span className="mt-3 block border-t border-border pt-2 text-xs"><ResultLine name="Итого" r={r.exits?.[id]} money={m} showAverage /></span>;
  };
  return <OwnerStrategyCard toolbar={toolbar} extra={extra} readOnly />;
}

function NihilistStrategies({ d }: { d: Status }) {
  const rep = useQuery({ queryKey: ["nihilist-report"], queryFn: () => api<NhResponse>("/journal/executor/nihilist-report"), refetchInterval: 60_000 });
  const current = d.nihilist.settings.strategy;
  const strategies = d.nihilist.strategies;
  const report = rep.data?.report ?? null;
  const dataset = (report?.datasets ?? []).find((x) => x.name === "live") ?? null;

  const m = depositOf(d, d.nihilist.settings);

  return (
    <StrategySection title={`Как вести сделки ${BOT_BRAND_NAMES.nihilist}`} current={strategies.find((x) => x.id === current)?.label ?? current}>
      {rep.error && <p className="text-xs text-destructive">{(rep.error as Error).message}</p>}
      {dataset ? (
        <p className="text-xs text-muted-foreground">
          Только фактические закрытые сделки {BOT_BRAND_NAMES.nihilist} на счёте REAL за последние 180 дней ({d8(dataset.from)} — {d8(dataset.to)}, закрытых {dataset.trades}).
          Депозит — прирост при вашем размере сделки ({m.size}, плечо {LEVERAGE}x), без реинвеста.
        </p>
      ) : rep.data && (
        <p className="border border-border bg-background/40 p-3 text-xs text-muted-foreground">
          Закрытых реальных сделок {BOT_BRAND_NAMES.nihilist} на счёте REAL за последние 180 дней пока нет.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {strategies.map((st, i) => (
          <StrategyCard key={st.id} index={i + 1} label={st.label} description={NIHILIST_DESCRIPTIONS[st.id]}
            saved={current === st.id} active={current === st.id} readOnly>
            {dataset && (
              <span className="mt-3 block space-y-1 border-t border-border pt-2 text-xs">
                <ResultLine name="Итого" r={dataset.groups?.all?.find((x) => x.id === st.id)?.stats} money={m} />
              </span>
            )}
          </StrategyCard>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">Если {BOT_BRAND_NAMES.nihilist} закрывает сделку по сроку, бот закрывает её при любой стратегии.</p>
    </StrategySection>
  );
}
