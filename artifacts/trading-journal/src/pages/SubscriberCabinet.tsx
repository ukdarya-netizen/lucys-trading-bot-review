import { TradeWarnings } from "@/components/TradeWarnings";
import { ExitRules } from "@/components/ExitRules";
import { limitMoney, overLimit, POSITION_LIMITS } from "@/lib/position-limits";
import { useState, type ReactNode } from "react";
import { CAB_EXITS, CAB_PATTERNS, CAB_PERIODS, d8, nhDatasets, NH_SIDES, ResultLine, useCabReport, useNihilistReport } from "./subscriber/SubBots";
import { useClerk } from "@clerk/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Clock, KeyRound, LogOut, Play, ShieldX, Square, Target } from "lucide-react";
import { BrandLockup } from "@/components/brand";
import { BotBrand, BOT_BRAND_NAMES, BOT_SOURCES, type BotSource } from "@/components/BotBrand";
import { StrategyPicker, type Allocation, type StrategyChoices } from "@/components/strategy-picker";
import { BtcMmSettings, type BtcMm, type BtcMmFamily } from "@/components/BtcMm";
import { StrategySection } from "@/components/StrategyCard";
import { NihilistSideSettings, type NihilistSettings, type NihilistStrategyChoice } from "@/components/NihilistSideSettings";
import { formatPercent, formatUsdt, inPeriod, summarize, toneClass, closeReasonGroup } from "@/lib/performance";
import {
  api, ApiFailure, positionSettingsText, runtimeText,
  type PerformanceTrade, type PositionChoices, type PositionSettings, type Subscription, type TradingReadiness,
} from "@/lib/subscriber-api";

type SubscriptionResponse = {
  subscription: Subscription; strategyChoices: StrategyChoices; keysConfigured: boolean; positionChoices: PositionChoices;
  tradingReadiness: TradingReadiness;
  telegramBot: string | null;
  /** Owner 2026-12-06: bots paused because the size went over the position limit (after the last settings change). */
  sizeLimitPause?: SizePause[];
  /** Owner 2026-12-11: CAB «По паттернам» — the size of each chosen pattern. */
  patternSizes?: Partial<Record<string, Allocation>>;
};
type SizePause = { source: string; position: number; limit: number; asset: string; at: string };

function Segmented<T extends string>({ value, options, onChange, disabled }: {
  value: T; options: { id: T; label: string }[]; onChange: (id: T) => void; disabled: boolean;
}) {
  return (
    <div className="grid grid-cols-2 border border-border">
      {options.map((option) => (
        <button key={option.id} type="button" disabled={disabled} onClick={() => onChange(option.id)}
          aria-pressed={value === option.id}
          className={`h-11 px-3 text-sm font-bold transition-colors disabled:cursor-not-allowed ${
            value === option.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: ReactNode }) {
  return (
    <section className={`border bg-card p-5 ${done ? "border-success/40" : "border-border"}`}>
      <h2 className="mb-4 flex items-center gap-3 text-base font-bold">
        <span className={`grid h-7 w-7 shrink-0 place-items-center border text-xs ${done ? "border-success/50 bg-success/10 text-success" : "border-primary/40 text-primary"}`}>
          {done ? <CheckCircle2 className="h-4 w-4" /> : n}
        </span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const { signOut } = useClerk();
  return (
    <div className="min-h-[100dvh] bg-background">
      <header className="flex h-16 items-center justify-between border-b border-border bg-card px-4 md:px-8">
        <BrandLockup />
        <button type="button" onClick={() => signOut({ redirectUrl: "/" })}
          className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
          <LogOut className="h-4 w-4" /> Выйти
        </button>
      </header>
      <main className="mx-auto max-w-3xl space-y-4 p-4 pb-16 md:p-8">{children}</main>
    </div>
  );
}

function Notice({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return (
    <div className="border border-border bg-card p-8 text-center">
      <div className="mx-auto mb-4 grid h-12 w-12 place-items-center">{icon}</div>
      <h1 className="text-xl font-bold">{title}</h1>
      <p className="mt-3 text-sm text-muted-foreground">{text}</p>
    </div>
  );
}

function KeyStep({ sub, keysConfigured, onChanged }: { sub: Subscription; keysConfigured: boolean; onChanged: () => void }) {
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [editing, setEditing] = useState(!sub.apiKeyVerifiedAt);
  const [message, setMessage] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => api<{ verified: boolean; balanceVst: string | null; balanceReal: string | null; realVerified: boolean }>("/me/api-key", { method: "POST", body: { apiKey, apiSecret } }),
    onSuccess: (data) => {
      setApiKey(""); setApiSecret(""); setEditing(false);
      setMessage(`Ключ проверен${data.balanceVst ? `, демо-счёт VST: ${data.balanceVst}` : ""}${
        data.realVerified ? `, реальный счёт: ${data.balanceReal ?? "—"} USDT` : ", реальный счёт ключ не принял"}`);
      onChanged();
    },
    onError: (error) => setMessage(error instanceof ApiFailure ? error.message : "Не удалось сохранить ключ"),
  });
  const remove = useMutation({
    mutationFn: () => api("/me/api-key", { method: "DELETE" }),
    onSuccess: () => { setEditing(true); setMessage("Ключ удалён, торговля остановлена"); onChanged(); },
  });
  return (
    <Step n={2} title="Ключ API BingX" done={Boolean(sub.apiKeyVerifiedAt) && !editing}>
      {!keysConfigured && <p className="mb-3 text-sm text-amber-300">Владелец ещё не включил хранилище ключей. Попробуйте позже.</p>}
      {sub.apiKeyVerifiedAt && !editing ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm">Ключ <b>••••{sub.apiKeyLast4}</b> проверен и сохранён в зашифрованном виде.
            {sub.realKeyVerifiedAt ? " Реальный счёт: ключ подходит." : " Реальный счёт: ключ не проверен."}</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => setEditing(true)} className="border border-border px-3 py-2 text-xs font-bold hover:bg-muted">Заменить</button>
            <button type="button" onClick={() => remove.mutate()} className="border border-destructive/40 px-3 py-2 text-xs font-bold text-destructive hover:bg-destructive/10">Удалить</button>
          </div>
        </div>
      ) : (
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); setMessage(null); save.mutate(); }}>
          <ol className="list-decimal space-y-1 pl-5 text-xs text-muted-foreground">
            <li>BingX → Профиль → Управление API → Создать API.</li>
            <li>Права: <b className="text-foreground">чтение</b> и <b className="text-foreground">торговля бессрочными фьючерсами</b>.</li>
            <li><b className="text-destructive">Вывод средств НЕ включайте.</b> Бот откажется торговать, если вывод разрешён.</li>
            <li>Скопируйте API Key и Secret Key сюда. Ключ хранится зашифрованным и больше нигде не показывается.</li>
          </ol>
          <input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="API Key" autoComplete="off" spellCheck={false}
            className="h-11 w-full border border-input px-3 text-sm" />
          <input value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} placeholder="Secret Key" type="password" autoComplete="new-password"
            className="h-11 w-full border border-input px-3 text-sm" />
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={save.isPending || !apiKey || !apiSecret || !keysConfigured}
              className="h-11 bg-primary px-5 text-sm font-bold text-primary-foreground disabled:opacity-50">
              {save.isPending ? "Проверяю ключ…" : "Проверить и сохранить"}
            </button>
            {sub.apiKeyVerifiedAt && (
              <button type="button" onClick={() => setEditing(false)} className="h-11 border border-border px-4 text-sm">Отмена</button>
            )}
          </div>
        </form>
      )}
      {message && <p className="mt-3 text-sm text-muted-foreground">{message}</p>}
      {sub.apiKeyError && !sub.apiKeyVerifiedAt && <p className="mt-2 text-xs text-destructive">Последняя ошибка BingX: {sub.apiKeyError}</p>}
    </Step>
  );
}

type SourcesInfo = {
  chosen: string[]; available: { cab: boolean; nihilist: boolean; btc?: boolean };
  nihilistStrategy: { id: string; label: string };
  nihilistSettings: NihilistSettings; nihilistStrategies: NihilistStrategyChoice[];
};

/** How trades are led (owner 2026-11-03): one tab per chosen bot — its strategy, same look as the owner's «Стратегии». 2026-11-14: Bitcoin Margin Master — its own tab. */
function StrategyStep({ sub, choices, patternSizes, onChanged }: { sub: Subscription; choices: StrategyChoices; patternSizes: Partial<Record<string, Allocation>>; onChanged: () => void }) {
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  // Owner 2026-11-06: the subscriber chooses by the numbers — each card shows what that way of leading
  // gave on the bot's real signals, at the subscriber's own size.
  const [days, setDays] = useState(180);
  const cabRep = useCabReport(days);
  const nhRep = useNihilistReport();
  const cabResults = (id: string) => {
    const r = cabRep.data;
    if (!r) return null;
    if (id === "patterns") {
      return (
        <span className="mt-3 block space-y-1 border-t border-border pt-2 text-xs">
          {CAB_PATTERNS.map(([pid, pname]) => (
            <span key={pid} className="block">
              <b>{pname}</b>
              {CAB_EXITS.map(([e, label]) => <ResultLine key={e} name={label} s={r.byPattern?.[pid]?.[e]} />)}
            </span>
          ))}
        </span>
      );
    }
    return <span className="mt-3 block border-t border-border pt-2 text-xs"><ResultLine name="Все паттерны" s={r.exits?.[id]} /></span>;
  };
  const sources = BOT_SOURCES.filter((s) => sub.tradeSources.includes(s));
  const [tab, setTab] = useState<BotSource>(sources[0] ?? "cab");
  const active = sources.includes(tab) ? tab : sources[0] ?? "cab";
  const info = useQuery({ queryKey: ["me-sources"], queryFn: () => api<SourcesInfo>("/me/sources"), refetchInterval: 15_000 });
  const btc = useQuery({ queryKey: ["me-btcmm"], queryFn: () => api<{ settings: BtcMm; maxLeverage: number; families: BtcMmFamily[] }>("/me/btcmm-settings"),
    enabled: sources.includes("btc") });
  const choose = useMutation({
    mutationFn: (choice: { strategy: string; patternExit?: string; patterns?: string[]; patternSizes?: Record<string, Allocation> }) =>
      api("/me/strategy", { method: "POST", body: choice }),
    onSuccess: () => { setError(null); onChanged(); },
    onError: (e) => setError(e instanceof ApiFailure ? e.message : "Не удалось выбрать"),
  });
  const unit = sub.tradingAccount === "real" ? "USDT" : "VST";
  return (
    <Step n={4} title="Как вести сделки" done={Boolean(sub.strategyText) || !sub.tradeSources.includes("cab")}>
      {sources.length > 1 && (
        <div role="tablist" className="mb-4 flex gap-1 border-b border-border">
          {sources.map((s) => (
            <button key={s} role="tab" type="button" aria-selected={active === s} onClick={() => setTab(s)}
              className={`-mb-px flex min-h-14 min-w-0 flex-1 items-center justify-center border border-b-0 px-2 sm:px-5 ${active === s ? "border-border bg-background" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              <BotBrand source={s} size="sm" />
            </button>
          ))}
        </div>
      )}
      <div className="space-y-4">
        {active === "cab" ? (
          <StrategySection title={`Как вести сделки ${BOT_BRAND_NAMES.cab}`} current={sub.strategyText ?? null}>
            <div className="flex flex-wrap items-center gap-3">
              <div className="grid grid-cols-3 border border-border sm:grid-cols-5">
                {CAB_PERIODS.map(([n, label]) => (
                  <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)}
                    className={`min-h-10 px-2 text-xs font-bold sm:px-3 ${days === n ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>{label}</button>
                ))}
              </div>
              <span className="text-xs text-muted-foreground">
                {cabRep.isLoading ? "Загрузка…" : cabRep.error ? (cabRep.error as Error).message
                  : cabRep.data ? `Расчёт ${BOT_BRAND_NAMES.cab} по его закрытым сигналам ${d8(cabRep.data.from)} — ${d8(cabRep.data.to)}, сигналов ${cabRep.data.trades}` : ""}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Под каждой стратегией — результат, который считает сам {BOT_BRAND_NAMES.cab} по своим сигналам, в % движения цены (без плеча и без пересчёта в валюту), с комиссиями.
              Среднее — результат на одну сделку за выбранный период. По умолчанию — последние 180 дней; это описание прошлых сделок, не прогноз.
            </p>
            <StrategyPicker extra={cabResults}
              value={{ strategy: sub.strategy, patternExit: sub.patternExit, patterns: sub.patterns }}
              choices={choices} disabled={sub.tradingEnabled} pending={choose.isPending}
              onSave={(choice) => choose.mutate(choice)}
              sizing={{ saved: patternSizes, general: { mode: sub.positionSettings.allocationMode, value: sub.positionSettings.allocationValue },
                asset: unit, equity: null, leverage: 10 }} />
            {sub.tradingEnabled && <p className="text-xs text-muted-foreground">Стратегию можно сменить после остановки торговли.</p>}
          </StrategySection>
        ) : active === "btc" ? (
          btc.data ? <BtcMmSettings saved={btc.data.settings} families={btc.data.families} maxLeverage={btc.data.maxLeverage}
            savePath="/me/btcmm-settings" onSaved={() => { void btc.refetch(); onChanged(); }} equity={null} asset={unit} />
            : <p role="status" className="text-sm text-muted-foreground">{btc.error ? `Не удалось загрузить настройки: ${(btc.error as Error).message}` : "Загрузка настроек Bitcoin Margin Master…"}</p>
        ) : (
          info.data?.nihilistSettings ? <NihilistSideSettings saved={info.data.nihilistSettings}
            strategies={info.data.nihilistStrategies} savePath="/me/nihilist-sides"
            onSaved={(settings) => {
              client.setQueryData<SourcesInfo>(["me-sources"], (old) => old ? { ...old, nihilistSettings: settings } : old);
              void info.refetch(); onChanged();
            }}
            extra={(strategy) => {
                  const live = nhDatasets(nhRep.data)[0] ?? null;
                  if (!live) return null;
                  return (
                    <span className="mt-3 block space-y-1 border-t border-border pt-2 text-xs">
                      <span className="block text-muted-foreground">Расчёт {BOT_BRAND_NAMES.nihilist} по его сигналам {d8(live.from)} — {d8(live.to)}</span>
                      {NH_SIDES.map(([g, name]) => <ResultLine key={g} name={name} s={live.groups?.[g]?.find((x) => x.id === strategy)?.stats} />)}
                    </span>
                  );
            }} /> : <p role="status" className="text-sm text-muted-foreground">
              {info.error ? `Не удалось загрузить настройки: ${(info.error as Error).message}` : "Загрузка настроек Нигилиста…"}
            </p>
        )}
        <div className="mt-3"><ExitRules source={active} path="/me/exit-rules" /></div>
      </div>
      {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
    </Step>
  );
}

function SizeStep({ sub, choices, paused, onChanged }: { sub: Subscription; choices: PositionChoices; paused: SizePause[]; onChanged: () => void }) {
  const saved = sub.positionSettings;
  const [mode, setMode] = useState<PositionSettings["allocationMode"]>(saved.allocationMode);
  const [value, setValue] = useState(String(saved.allocationValue));
  const leverage = 10;
  const margin: PositionSettings["marginMode"] = "ISOLATED";
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  const limits = choices.allocation[mode];
  const numeric = Number(value.replace(",", "."));
  const valid = Number.isFinite(numeric) && numeric >= limits.min && numeric <= limits.max;
  const changed = mode !== saved.allocationMode || numeric !== saved.allocationValue ||
    leverage !== saved.leverage || margin !== saved.marginMode;
  const locked = sub.tradingEnabled;
  // Owner 2026-12-06: an amount over a chosen bot's position limit is not saved (a percentage — checked with the balance on save).
  const limited = sub.tradeSources.filter((s) => POSITION_LIMITS[s] !== undefined) as BotSource[];
  const overBy = mode === "amount" && valid
    ? limited.map((s) => ({ s, b: overLimit(s, numeric, leverage) })).find((x) => x.b !== null) ?? null
    : null;
  const save = useMutation({
    mutationFn: () => api("/me/position-settings", {
      method: "POST", body: { allocationMode: mode, allocationValue: numeric, leverage, marginMode: margin },
    }),
    onSuccess: () => { setMessage({ text: "Сохранено", bad: false }); onChanged(); },
    onError: (e) => setMessage({ text: e instanceof ApiFailure ? e.message : "Не удалось сохранить", bad: true }),
  });
  const unit = sub.tradingAccount === "real" ? "USDT" : "VST";
  const example = valid
    ? mode === "percent"
      ? `При балансе 10 000 ${unit}: в сделку ${(10_000 * numeric / 100).toLocaleString("ru-RU")} ${unit} своих, позиция ${(10_000 * numeric / 100 * leverage).toLocaleString("ru-RU")} ${unit}.`
      : `В сделку ${numeric.toLocaleString("ru-RU")} ${unit} своих, позиция ${(numeric * leverage).toLocaleString("ru-RU")} ${unit}.`
    : mode === "percent" ? `Процент от ${limits.min} до ${limits.max}.` : `Сумма от ${limits.min} ${unit}.`;
  return (
    <Step n={5} title="Размер сделки" done={!changed}>
      <div className="space-y-5">
        {sub.tradeSources.includes("btc") && <p className="text-xs text-muted-foreground">Для {BOT_BRAND_NAMES.cab} и {BOT_BRAND_NAMES.nihilist}. У {BOT_BRAND_NAMES.btc} своя сумма, плечо и запас — во вкладке бота выше.</p>}
        <div className="space-y-2">
          <p className="text-xs font-bold uppercase text-muted-foreground">Сколько своих денег в одну сделку</p>
          <Segmented value={mode} disabled={locked} onChange={(next) => { setMode(next); setValue(next === "percent" ? "1" : "10"); }}
            options={[{ id: "percent", label: "Процент от баланса" }, { id: "amount", label: "Сумма" }]} />
          <div className="flex items-center gap-2">
            <input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" disabled={locked}
              className={`h-11 w-32 border px-3 text-sm tabular ${valid ? "border-input" : "border-destructive"}`} />
            <span className="text-sm text-muted-foreground">{mode === "percent" ? "% от баланса" : unit}</span>
          </div>
          <p className={`text-xs ${valid ? "text-muted-foreground" : "text-destructive"}`}>{example}</p>
          {limited.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Лимит позиции: {limited.map((s) => `${BOT_BRAND_NAMES[s]} — до ${limitMoney(POSITION_LIMITS[s]!)} ${unit}`).join(", ")}.
            </p>
          )}
          {overBy?.b && (
            <p className="border border-destructive bg-destructive/10 p-3 text-sm font-bold text-destructive" role="alert">
              Позиция {BOT_BRAND_NAMES[overBy.s]} ≈ {limitMoney(overBy.b.position)} {unit} — больше лимита {limitMoney(overBy.b.limit)} {unit}. Такой размер не сохранится: уменьшите сумму.
            </p>
          )}
        </div>
        {paused.map((p) => (
          <p key={p.source} className="border border-destructive bg-destructive/10 p-3 text-sm font-bold text-destructive" role="alert">
            Торговля {BOT_BRAND_NAMES[p.source as BotSource] ?? p.source} приостановлена: превышен лимит суммы позиции — по вашему размеру сделки позиция ≈ {limitMoney(p.position)} {p.asset}, лимит {limitMoney(p.limit)} {p.asset}. Измените сумму или процент от депозита в настройках.
          </p>
        ))}
        <p className="text-xs text-muted-foreground">Плечо 10x и изолированная маржа — всегда. Если ликвидация оказывается раньше стопа, бот доливает маржу; когда стоп переносится в безубыток, долитое выводится обратно. У BTC своё плечо и размер — в шаге «Как вести сделки».</p>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => { setMessage(null); save.mutate(); }}
            disabled={locked || !valid || !changed || save.isPending || Boolean(overBy)}
            className="h-11 bg-primary px-5 text-sm font-bold text-primary-foreground disabled:opacity-40">
            {save.isPending ? "Сохраняю…" : "Сохранить"}
          </button>
          <span className="text-xs text-muted-foreground">Сейчас: {saved.allocationMode === "percent" ? `${saved.allocationValue}% от баланса` : `${saved.allocationValue} ${unit}`}</span>
          {sub.strategy === "patterns" && <span className="block text-xs text-muted-foreground">
            Для {BOT_BRAND_NAMES.cab} со стратегией «По паттернам» размер задан у каждого паттерна в выборе стратегии.</span>}
        </div>
        {locked && <p className="text-xs text-muted-foreground">Менять можно после «Стоп» и закрытия открытых сделок.</p>}
        {message && <p className={`text-sm ${message.bad ? "text-destructive" : "text-success"}`}>{message.text}</p>}
      </div>
    </Step>
  );
}

function AccountStep({ sub, onChanged }: { sub: Subscription; onChanged: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: (account: "vst" | "real") => api("/me/account", { method: "POST", body: { account, confirm } }),
    onSuccess: () => { setError(null); setConfirm(false); onChanged(); },
    onError: (e) => setError(e instanceof ApiFailure ? e.message : "Не удалось"),
  });
  const real = sub.tradingAccount === "real";
  return (
    <Step n={1} title="Счёт" done>
      <div className="grid grid-cols-2 border border-border">
        <button type="button" disabled={sub.tradingEnabled || change.isPending || !real}
          onClick={() => change.mutate("vst")} aria-pressed={!real}
          className={`h-11 px-3 text-sm font-bold disabled:cursor-not-allowed ${!real ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}>
          Демо VST
        </button>
        <button type="button" disabled={sub.tradingEnabled || change.isPending || real}
          onClick={() => {
            if (!sub.realAllowed) { setError("Реальный счёт открывает владелец"); return; }
            if (!confirm) { setError("Сначала поставьте галочку ниже: торговля на реальные деньги"); return; }
            change.mutate("real");
          }} aria-pressed={real}
          className={`h-11 px-3 text-sm font-bold disabled:cursor-not-allowed ${real ? "bg-destructive text-destructive-foreground" : "text-muted-foreground hover:bg-muted"}`}>
          Реальный счёт
        </button>
      </div>
      {real ? (
        <p className="mt-3 text-sm font-semibold text-destructive">Торговля на реальном счёте BingX — реальные деньги (USDT).</p>
      ) : sub.realAllowed ? (
        <label className="mt-3 flex items-start gap-2 text-sm">
          <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} disabled={sub.tradingEnabled}
            className="mt-0.5 h-4 w-4" />
          <span>Понимаю: на реальном счёте бот торгует реальными деньгами по тем же правилам, что на демо.</span>
        </label>
      ) : (
        <p className="mt-3 text-xs text-muted-foreground">Реальный счёт открывает владелец.</p>
      )}
      {sub.tradingEnabled && <p className="mt-2 text-sm text-amber-300">Торговля запущена — чтобы сменить счёт, нажмите «Стоп» (шаг 5). Ждать закрытия сделок не нужно: открытые сделки старого счёта бот доведёт до конца сам.</p>}
      {error && <p className="mt-2 text-sm text-destructive">{error}</p>}
    </Step>
  );
}

function TradingStep({ sub, readiness, onChanged }: { sub: Subscription; readiness: TradingReadiness; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api("/me/trading", { method: "POST", body: { enabled } }),
    onSuccess: () => { setError(null); onChanged(); },
    onError: (e) => setError(e instanceof ApiFailure ? e.message : "Не удалось"),
  });
  const state = runtimeText(sub);
  const dot = { ok: "bg-success", wait: "bg-amber-400", bad: "bg-destructive", off: "bg-muted-foreground" }[state.tone];
  return (
    <Step n={6} title="Торговля" done={sub.tradingEnabled}>
      <p className="mb-4 flex items-start gap-2 text-sm"><span className={`mt-1.5 h-2 w-2 shrink-0 ${dot}`} />{state.text}</p>
      {sub.tradingEnabled ? (
        <button type="button" onClick={() => toggle.mutate(false)} disabled={toggle.isPending}
          className="flex h-12 w-full items-center justify-center gap-2 border border-destructive/50 bg-destructive/10 text-sm font-bold text-destructive sm:w-auto sm:px-8">
          <Square className="h-4 w-4" /> Стоп
        </button>
      ) : (
        <button type="button" onClick={() => toggle.mutate(true)} disabled={!readiness.canStart || toggle.isPending}
          className="flex h-12 w-full items-center justify-center gap-2 bg-success text-sm font-bold text-success-foreground disabled:opacity-40 sm:w-auto sm:px-8">
          <Play className="h-4 w-4" /> Старт
        </button>
      )}
      <div className="mt-4 space-y-3 border border-border bg-background p-4" data-testid="trading-readiness">
          <h3 className="text-sm font-bold">Проверка перед стартом</h3>
          <ul className="space-y-3">
            {readiness.checks.map((check) => (
              <li key={check.id} data-testid={`trading-readiness-${check.id}`} className="flex gap-3 text-sm">
                <span aria-hidden="true" className={`mt-0.5 shrink-0 font-bold ${check.ready ? "text-success" : check.blocking ? "text-destructive" : "text-amber-300"}`}>
                  {check.ready ? "✓" : check.blocking ? "!" : "i"}
                </span>
                <div>
                  <p className={`font-semibold ${!check.ready && check.blocking ? "text-destructive" : ""}`}>
                    {check.label}: {check.ready ? "готово" : check.blocking ? "нужно исправить" : "не настроено"}
                  </p>
                  <p className="text-xs text-muted-foreground">{check.detail}</p>
                </div>
              </li>
            ))}
          </ul>
          {readiness.canStart && (
            <p className="text-xs text-success">
              Все проверки пройдены. После старта бот ждёт новые сигналы из выбранных источников.
            </p>
          )}
      </div>
      <p className="mt-4 text-xs text-muted-foreground">
        {sub.tradingAccount === "real"
          ? <b className="text-destructive">Торговля идёт на РЕАЛЬНОМ счёте BingX. </b>
          : "Торговля идёт на демо-счёте BingX VST. "}
        «Стоп» сразу прекращает новые входы; уже открытые сделки бот доводит до закрытия.
      </p>
      {error && <p className="mt-3 whitespace-pre-line text-sm text-destructive">{error}</p>}
    </Step>
  );
}

/** The person's results in the trading bot, by signal source (owner 2026-11-03). */
/**
 * The cabinet itself (key, strategy, size, start/stop, results). `embedded`
 * renders it inside the owner's journal ("Мой кабинет") without the
 * subscriber page shell; the owner is approved automatically by the API.
 */
export function SubscriberCabinetBody({ embedded = false, inApp = false }: { embedded?: boolean; inApp?: boolean }) {
  // inApp (owner 2026-11-06): an approved subscriber's "Кабинет" tab inside the subscriber app —
  // no page shell, no owner note, results live on Обзор/История instead.
  const Wrap = embedded || inApp ? EmbeddedShell : Shell;
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["me-subscription"],
    queryFn: () => api<SubscriptionResponse>("/me/subscription"),
    refetchInterval: 15_000,
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["me-subscription"] });
  if (query.isLoading) return <Wrap><div className="h-48 animate-pulse border border-border bg-card" /></Wrap>;
  if (query.error || !query.data) {
    return <Wrap><Notice icon={<ShieldX className="h-10 w-10 text-destructive" />} title="Не удалось загрузить" text="Обновите страницу чуть позже." /></Wrap>;
  }
  const { subscription: sub, strategyChoices, keysConfigured, positionChoices, telegramBot, sizeLimitPause, patternSizes, tradingReadiness } = query.data;
  if (sub.status === "pending") {
    return <Wrap><Notice icon={<Clock className="h-10 w-10 text-primary" />} title="Заявка отправлена"
      text="Владелец получит её и одобрит. Эта страница обновится сама, ничего нажимать не нужно." />
      <TelegramLink sub={sub} bot={telegramBot} onChanged={refresh} /></Wrap>;
  }
  if (sub.status === "rejected" || sub.status === "blocked") {
    return <Wrap><Notice icon={<ShieldX className="h-10 w-10 text-destructive" />}
      title={sub.status === "rejected" ? "Заявка отклонена" : "Доступ приостановлен"}
      text="Если это ошибка — напишите владельцу." /></Wrap>;
  }
  return (
    <Wrap>
      {inApp ? null : embedded ? (
        <p className="border border-primary/30 bg-primary/5 p-4 text-sm">
          Ниже — кабинет так, как его видят подписчики: отдельный счёт со своим ключом BingX, не основной.
        </p>
      ) : (
        <div className="flex items-center gap-3">
          <Target className="h-5 w-5 text-primary" />
          <h1 className="text-xl font-bold">Мой торговый бот</h1>
        </div>
      )}
      <SubscriptionBanner sub={sub} />
      <TelegramLink sub={sub} bot={telegramBot} onChanged={refresh} />
      <TradeWarnings />
      <AccountStep sub={sub} onChanged={refresh} />
      <KeyStep sub={sub} keysConfigured={keysConfigured} onChanged={refresh} />
      <SourcesStep sub={sub} onChanged={refresh} />
      <StrategyStep sub={sub} choices={strategyChoices} patternSizes={patternSizes ?? {}} onChanged={refresh} />
      <SizeStep key={`${sub.tradingAccount}:${JSON.stringify(sub.positionSettings)}`} sub={sub} choices={positionChoices} paused={sizeLimitPause ?? []} onChanged={refresh} />
      <TradingStep sub={sub} readiness={tradingReadiness} onChanged={refresh} />
      {/* Owner 2026-11-17: results live in «Мой результат» only (one account at a time, with its money) — not repeated here. */}
      <p className="flex items-center gap-2 text-xs text-muted-foreground"><KeyRound className="h-3.5 w-3.5" />Ключ хранится зашифрованным и никому не показывается, включая владельца.</p>
    </Wrap>
  );
}

function EmbeddedShell({ children }: { children: ReactNode }) {
  return <div className="mx-auto max-w-3xl space-y-4 pb-16">{children}</div>;
}

export default function SubscriberCabinet() {
  return <SubscriberCabinetBody />;
}

const untilText = (s: string | null) =>
  s ? new Date(s).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Samara" }) : null;

/** Subscription term (owner 2026-11-03, as CAB): a month per approval. */
function SubscriptionBanner({ sub }: { sub: Subscription }) {
  const until = untilText(sub.subscribedUntil);
  if (sub.isOwner) return null; // the owner's access never ends: no date (owner 2026-11-09)
  if (sub.subscriptionEnded) {
    return <p className="border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
      Подписка закончилась {until} — бот отключён от вашего API, торговля и сопровождение позиций остановлены. Чтобы продлить доступ — напишите Люси.</p>;
  }
  if (!until) return null;
  const leftDays = Math.ceil((new Date(sub.subscribedUntil!).getTime() - Date.now()) / 86_400_000);
  return <p className={`border p-4 text-sm ${leftDays <= 3 ? "border-amber-400/50 bg-amber-400/10 text-amber-300" : "border-border bg-card"}`}>
    Подписка активна до <b>{until}</b>{leftDays <= 3 ? ` — осталось ${leftDays} дн.` : ""}.</p>;
}

/** Telegram subscription and trade notifications: /start in the bot → Chat ID → saved here. */
function TelegramLink({ sub, bot, onChanged }: { sub: Subscription; bot: string | null; onChanged: () => void }) {
  const [chatId, setChatId] = useState(sub.telegramChatId ?? "");
  const [message, setMessage] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (value: string) => api<{ telegramChatId: string | null }>("/me/telegram", { method: "POST", body: { chatId: value } }),
    onSuccess: (d) => { setMessage(d.telegramChatId ? "Telegram привязан — бот прислал вам проверочное сообщение" : "Telegram отвязан"); onChanged(); },
    onError: (e) => setMessage(e instanceof ApiFailure ? e.message : "Не удалось сохранить"),
  });
  const linked = Boolean(sub.telegramChatId);
  return (
    <section className={`border bg-card p-5 ${linked ? "border-success/40" : "border-border"}`}>
      <h2 className="mb-2 text-base font-bold">Telegram — уведомления о подписке и сделках</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        Сюда бот напишет об одобрении заявки, продлении и окончании подписки, а также об открытии, частичном закрытии, переносе стопа и закрытии сделок на BingX VST.
        {" "}Откройте {bot ? <a className="text-primary underline" href={`https://t.me/${bot}`} target="_blank" rel="noreferrer">@{bot}</a> : "бота"} в Telegram,
        нажмите /start — бот пришлёт ваш Chat ID. Впишите его сюда.
      </p>
      {linked && <p className="mb-2 text-sm text-success">Привязан: {sub.telegramChatId}{sub.telegramUsername ? ` (@${sub.telegramUsername})` : ""}</p>}
      <div className="flex flex-wrap gap-2">
        <input value={chatId} onChange={(e) => setChatId(e.target.value.trim())} inputMode="numeric" placeholder="Chat ID, например 123456789"
          className="h-11 w-56 border border-border bg-background px-3 text-sm" />
        <button type="button" disabled={save.isPending || !chatId || chatId === sub.telegramChatId} onClick={() => save.mutate(chatId)}
          className="h-11 border border-primary bg-primary px-4 text-xs font-bold uppercase text-primary-foreground disabled:opacity-40">
          {save.isPending ? "Проверяю…" : "Сохранить"}
        </button>
        {linked && <button type="button" onClick={() => { setChatId(""); save.mutate(""); }} className="h-11 border border-border px-3 text-xs">Отвязать</button>}
      </div>
      {message && <p className="mt-2 text-sm">{message}</p>}
    </section>
  );
}

/** Which bots' signals to trade (owner 2026-11-03; 2026-11-14 Bitcoin Margin Master): any of them. */
function SourcesStep({ sub, onChanged }: { sub: Subscription; onChanged: () => void }) {
  const q = useQuery({ queryKey: ["me-sources"], queryFn: () => api<SourcesInfo>("/me/sources") });
  const [message, setMessage] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (sources: string[]) => api<{ chosen: string[] }>("/me/sources", { method: "POST", body: { sources } }),
    onSuccess: () => { setMessage("Сохранено. Действует для новых сигналов."); void q.refetch(); onChanged(); },
    onError: (e) => setMessage(e instanceof ApiFailure ? e.message : "Не удалось сохранить"),
  });
  if (!q.data) return null;
  const chosen = new Set(q.data.chosen);
  const toggle = (s: BotSource) => {
    const next = new Set(chosen);
    if (next.has(s)) next.delete(s); else next.add(s);
    if (!next.size) { setMessage("Нужен хотя бы один бот"); return; }
    save.mutate([...next]);
  };
  const items: Array<{ id: BotSource; title: string; text: string }> = [
    { id: "cab", title: `Сигналы ${BOT_BRAND_NAMES.cab}`, text: "Лонги по паттернам Crypto Alts Bullet, ведение — по выбранной стратегии." },
    { id: "nihilist", title: `Сигналы ${BOT_BRAND_NAMES.nihilist}`, text: "Лонги и шорты по ордер-блокам (Smart Money), ведение сделки — по правилам владельца." },
    { id: "btc", title: `Сигналы ${BOT_BRAND_NAMES.btc}`, text: "Только биткоин: лонги и шорты по диапазонам, уровням, Smart Money и каскадам ликвидаций. Своя сумма, плечо и запас на добор маржи." },
  ];
  return (
    <Step n={3} title="По каким сигналам торговать" done={q.data.chosen.length > 0}>
      <p className="mb-3 text-sm text-muted-foreground">Можно один бот или несколько. Действует для новых сигналов.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {items.map((it) => {
          const available = q.data!.available[it.id] ?? false;
          const on = chosen.has(it.id);
          return (
            <button key={it.id} type="button" disabled={!available || save.isPending} onClick={() => toggle(it.id)} aria-pressed={on}
              className={`border p-4 text-left disabled:cursor-not-allowed disabled:opacity-50 ${on ? "border-primary bg-primary/10" : "border-border hover:border-primary/40"}`}>
              <span className="flex items-center justify-between gap-2">
                <span className="font-bold">{it.title}</span>
                <span className={`text-xs font-bold ${on ? "text-primary" : "text-muted-foreground"}`}>{!available ? "пока закрыт" : on ? "торгую" : "не торгую"}</span>
              </span>
              <span className="mt-2 block text-sm text-muted-foreground">{it.text}</span>
            </button>
          );
        })}
      </div>
      {message && <p className="mt-2 text-sm">{message}</p>}
    </Step>
  );
}
