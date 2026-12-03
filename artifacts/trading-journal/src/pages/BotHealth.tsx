// Bot Health (owner 2026-11-03): is the trading bot alive and doing its job — problems first,
// then the bot, sources, BingX, trades that need attention, errors of 24 h and Telegram.
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, AlertTriangle, CheckCircle2, Radio, Send, Server, ShieldAlert, XCircle } from "lucide-react";
import { api } from "@/lib/subscriber-api";
import { InboxLine, type InboxInfo } from "@/components/SourceSettings";
import { BOT_HEALTH_STATUS_LABEL, getBotHealthOverallStatus, type BotHealthCheck, type BotHealthLevel } from "@/lib/bot-health-status";

type Sync = { at: number | null; ok: boolean | null; error: string | null };
type TradeRef = { id: number; accountId: string; source: string; symbol: string; side: string; status: string; since: string | null };
type Health = {
  asOf: string; enabled: boolean; running: boolean; startedAt: string | null;
  reconcile: { at: string | null; ms: number | null; ok: boolean | null; error: string | null };
  checks?: BotHealthCheck[]; missingData?: string[];
  security?: SecurityHealth;
  sources: Array<{ source: string; name: string; inbox: InboxInfo; open: number; sync: Sync }>;
  accounts: Array<{
    id: string; label: string; env: string; hedge: boolean | null;
    balance: { ok: true; equity: number; available: number } | { ok: false; error: string };
    requests: number; rate: Array<{ path: string; lastHour: number; lastAt: number | null }>; lastError: { at: number; message: string } | null;
    connection: { lastAttemptAt: number | null; lastSuccessAt: number | null; requests30m: number; errors30m: number; errorRate30m: number | null };
  }>;
  backgroundTasks: Array<{ name: string; intervalMs: number; lastAt: number | null; level: BotHealthLevel; detail: string }>;
  stuck: TradeRef[]; unannounced: TradeRef[];
  errors: Array<{ kind: string; text: string; n: number; lastAt: string | null; lastSymbol: string | null; lastMessage: string | null }>;
  failed: Array<{ reason: string; text: string; n: number }>;
  telegram: { pending: number; oldestPendingAt: string | null; failed24h: number; lastError: string | null; lastErrorAt: string | null; lastSentAt: string | null } | null;
};
type SecurityHealth = {
  level: "ok" | "warn" | "crit";
  reasons: string[];
  sinceStart: string;
  clerkSecretSet: boolean;
  signingProvider: "Clerk";
  rejected1h: number;
  counts24h: Array<{ kind: string; label: string; count: number }>;
  topIps24h: Array<{ ip: string; count: number; lastAt: string; kinds: string[] }>;
  activeLocks: string[];
  lastEvents: Array<{ at: string; label: string; ip: string; path: string; email?: string }>;
};

const when = (v: string | number | null) => (v ? new Date(v).toLocaleString("ru-RU", { timeZone: "Europe/Samara", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—");
const ago = (v: string | number | null) => {
  if (!v) return "—";
  const s = Math.max(0, Math.round((Date.now() - new Date(v).getTime()) / 1000));
  return s < 60 ? `${s} с назад` : s < 3600 ? `${Math.round(s / 60)} мин назад` : `${Math.round(s / 3600)} ч назад`;
};
const money = (v: number, asset: string) => `${v.toLocaleString("ru-RU", { maximumFractionDigits: 2 })} ${asset}`;
const short = (path: string) => path.replace("/openApi/swap/", "").replace(/^v\d\//, "");

function Card({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 border border-border bg-card p-4">
      <h2 className="flex items-center gap-2 font-bold">{icon}{title}</h2>
      {children}
    </section>
  );
}
const Row = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="flex flex-wrap justify-between gap-2 border-t border-border py-1.5 text-sm first:border-t-0"><span className="text-muted-foreground">{k}</span><span className="text-right">{children}</span></div>
);
const Ok = ({ ok, children }: { ok: boolean | null; children: ReactNode }) => (
  <span className={ok === null ? "text-muted-foreground" : ok ? "text-success" : "text-destructive"}>{children}</span>
);
const levelLabel: Record<BotHealthLevel, string> = { ok: "OK", warn: "WARN", crit: "CRITICAL" };
const levelClass: Record<BotHealthLevel, string> = {
  ok: "text-success",
  warn: "text-amber-200",
  crit: "text-destructive",
};

function TradeList({ rows }: { rows: TradeRef[] }) {
  return (
    <ul className="space-y-1 text-sm">
      {rows.map((t) => (
        <li key={t.id} className="flex flex-wrap gap-x-3 tabular">
          <b>{t.source} · {t.symbol.replace(/-?USDT$/, "")}</b>
          <span className={t.side === "long" ? "text-success" : "text-destructive"}>{t.side === "long" ? "лонг" : "шорт"}</span>
          <span>{t.status}</span><span className="text-muted-foreground">с {when(t.since)}</span>
        </li>
      ))}
    </ul>
  );
}

export default function BotHealth() {
  const q = useQuery({ queryKey: ["executor-health"], queryFn: () => api<Health>("/journal/executor/health"), refetchInterval: 15_000 });
  const h = q.data;
  if (!h) return <p className="text-sm text-muted-foreground">{q.error ? `Не удалось загрузить: ${(q.error as Error).message}` : "Загрузка…"}</p>;
  const checks = h.checks ?? [];
  const overall = getBotHealthOverallStatus(checks);
  const tone = overall === "ok" ? "border-success/50 bg-success/10" : overall === "degraded" ? "border-amber-400/50 bg-amber-400/10" : "border-destructive/60 bg-destructive/10";
  const security = h.security;
  return (
    <div className="mx-auto max-w-6xl space-y-4" data-testid="bot-health">
      <section className={`border p-4 ${tone}`}>
        <p className="flex items-center gap-2 text-lg font-bold">
          {overall === "ok" ? <CheckCircle2 className="h-5 w-5 text-success" /> : overall === "degraded" ? <AlertTriangle className="h-5 w-5 text-amber-300" /> : <XCircle className="h-5 w-5 text-destructive" />}
          {BOT_HEALTH_STATUS_LABEL[overall]}
        </p>
        <p className="mt-2 text-xs text-muted-foreground">Обновляется каждые 15 с · {when(h.asOf)} · уровни: OK / DEGRADED / CRITICAL</p>
      </section>

      <Card icon={<Activity className="h-4 w-4 text-primary" />} title="11 контрольных критериев">
        <div className="grid gap-3 md:grid-cols-2">
          {checks.map((check) => (
            <div key={check.id} className="border border-border p-3 text-sm">
              <p className={`font-bold ${levelClass[check.level]}`}>{levelLabel[check.level]} · {check.title}</p>
              <p className="mt-1">{check.summary}</p>
              {check.details.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                  {check.details.map((detail, index) => <li key={index}>• {detail}</li>)}
                </ul>
              )}
              {check.missingData?.map((item, index) => <p key={index} className="mt-1 text-xs text-amber-200">Нет данных: {item}</p>)}
            </div>
          ))}
        </div>
        {(h.missingData?.length ?? 0) > 0 && (
          <div className="border-t border-border pt-2 text-xs text-muted-foreground">
            <p className="font-semibold">Ограничения источников данных</p>
            {h.missingData?.map((item, index) => <p key={index}>• {item}</p>)}
          </div>
        )}
      </Card>

      <div className="grid gap-4 md:grid-cols-2">
        <Card icon={<Activity className="h-4 w-4 text-primary" />} title="Торговый бот">
          <div>
            <Row k="Состояние"><Ok ok={h.enabled && h.running}>{!h.enabled ? "выключен (EXECUTOR_V2)" : h.running ? "работает" : "не запустился"}</Ok></Row>
            <Row k="Запущен">{when(h.startedAt)}</Row>
            <Row k="Последняя сверка с биржей"><Ok ok={h.reconcile.ok}>{ago(h.reconcile.at)}</Ok>{h.reconcile.ms !== null ? <span className="text-muted-foreground"> · {(h.reconcile.ms / 1000).toFixed(1)} с</span> : null}</Row>
            {h.reconcile.error && <Row k="Ошибка сверки"><span className="text-destructive">{h.reconcile.error}</span></Row>}
          </div>
          <p className="text-xs text-muted-foreground">Сверка идёт каждые 20 с: держит стопы и тейки на бирже, подхватывает позиции после сбоев, закрывает то, что закрыл источник.</p>
        </Card>

        <Card icon={<Radio className="h-4 w-4 text-primary" />} title="Источники сигналов">
          {h.sources.map((s) => (
            <div key={s.source}>
              <p className="text-sm font-bold">{s.name}</p>
              <Row k="Сигналы"><InboxLine name={s.name} info={s.inbox} /></Row>
              <Row k="Открыто сделок">{s.open}</Row>
              <Row k="Синхронизация позиций">
                {s.sync.at === null ? <span className="text-muted-foreground">{s.open ? "ещё не было" : "не нужна — открытых сделок нет"}</span>
                  : <Ok ok={s.sync.ok}>{s.sync.ok ? "в порядке" : `ошибка: ${s.sync.error}`} · {ago(s.sync.at)}</Ok>}
              </Row>
            </div>
          ))}
        </Card>

        <Card icon={<Server className="h-4 w-4 text-primary" />} title="BingX">
          {h.accounts.length === 0 && <p className="text-sm text-muted-foreground">Счетов нет.</p>}
          {h.accounts.map((a) => {
            const asset = a.env === "real" ? "USDT" : "VST";
            return (
              <div key={a.id}>
                <p className="text-sm font-bold">{a.label}</p>
                <Row k="Баланс">{a.balance.ok ? <span className="tabular">{money(a.balance.equity, asset)} · свободно {money(a.balance.available, asset)}</span> : <span className="text-destructive">не читается: {a.balance.error}</span>}</Row>
                <Row k="Режим хеджирования"><Ok ok={a.hedge}>{a.hedge === null ? "ещё не проверялся" : a.hedge ? "включён" : "выключен"}</Ok></Row>
                <Row k="Запросов с запуска"><span className="tabular">{a.requests.toLocaleString("ru-RU")}</span></Row>
                <Row k="Лимит запросов за час">
                  {a.rate.length === 0 ? <span className="text-success">не было</span>
                    : <span className="text-amber-200">{a.rate.map((r) => `${short(r.path)}: ${r.lastHour}`).join(" · ")}</span>}
                </Row>
                {a.lastError && <Row k="Последний отказ биржи"><span className="text-muted-foreground">{a.lastError.message} · {ago(a.lastError.at)}</span></Row>}
              </div>
            );
          })}
          <p className="text-xs text-muted-foreground">При лимите BingX бот ждёт разблокировки и повторяет запрос — сделки не теряются.</p>
        </Card>

        <Card icon={<Send className="h-4 w-4 text-primary" />} title="Telegram">
          {!h.telegram ? <p className="text-sm text-muted-foreground">Нет данных.</p> : (
            <div>
              <Row k="Последнее отправлено">{ago(h.telegram.lastSentAt)}</Row>
              <Row k="В очереди"><Ok ok={h.telegram.pending === 0}>{h.telegram.pending}</Ok></Row>
              <Row k="Не доставлено за сутки"><Ok ok={h.telegram.failed24h === 0}>{h.telegram.failed24h}</Ok></Row>
              {h.telegram.lastError && <Row k="Последний ответ Telegram"><span className="text-muted-foreground">{h.telegram.lastError} · {ago(h.telegram.lastErrorAt)}</span></Row>}
            </div>
          )}
        </Card>
      </div>

      <Card icon={<AlertTriangle className="h-4 w-4 text-primary" />} title="Сделки, которым нужно внимание">
        {h.stuck.length === 0 && h.unannounced.length === 0 ? <p className="text-sm text-success">Таких нет.</p> : <>
          {h.stuck.length > 0 && <div><p className="text-sm font-bold text-destructive">Застряли при открытии или закрытии</p><TradeList rows={h.stuck} /></div>}
          {h.unannounced.length > 0 && <div><p className="text-sm font-bold text-amber-200">Открыты, но сообщение «Открыт…» ещё не ушло</p><TradeList rows={h.unannounced} /></div>}
        </>}
      </Card>

      <Card icon={<XCircle className="h-4 w-4 text-primary" />} title="Ошибки за 24 часа">
        {h.errors.length === 0 && h.failed.length === 0 ? <p className="text-sm text-success">Ошибок нет.</p> : <>
          {h.errors.map((e) => (
            <div key={e.kind} className="border-t border-border pt-2 text-sm first:border-t-0 first:pt-0">
              <p><b>{e.text}</b> · {e.n} раз · последний {ago(e.lastAt)}{e.lastSymbol ? ` · ${e.lastSymbol.replace(/-?USDT$/, "")}` : ""}</p>
              {e.lastMessage && <p className="break-words text-xs text-muted-foreground">{e.lastMessage}</p>}
            </div>
          ))}
          {h.failed.length > 0 && (
            <div className="border-t border-border pt-2 text-sm">
              <p className="font-bold">Сделки не открылись из-за ошибки</p>
              {h.failed.map((f) => <p key={f.reason}>{f.text} · {f.n}</p>)}
            </div>
          )}
        </>}
      </Card>

      <Card icon={<ShieldAlert className="h-4 w-4 text-primary" />} title="Безопасность">
        {security ? (
          <>
            <div className={`border p-3 text-sm ${
              security.level === "crit" ? "border-destructive/60 bg-destructive/10"
                : security.level === "warn" ? "border-amber-400/50 bg-amber-400/10"
                  : "border-success/50 bg-success/10"
            }`}>
              <p className="font-bold">
                {security.level === "crit" ? "CRITICAL" : security.level === "warn" ? "Есть замечания" : "Активных угроз не выявлено"}
              </p>
              {security.reasons.map((reason) => <p key={reason} className="mt-1">{reason}</p>)}
            </div>
            <Row k="Подпись входа">Clerk</Row>
            <Row k="Секрет проверки Clerk задан">{security.clerkSecretSet ? "да" : "нет"}</Row>
            <Row k="Отклонено за 1 час">{security.rejected1h}</Row>
            <div className="border-t border-border pt-2 text-sm">
              <p className="font-semibold">По видам за 24 часа</p>
              {security.counts24h.map((item) => (
                <Row key={item.kind} k={item.label}>{item.count}</Row>
              ))}
            </div>
            <div className="border-t border-border pt-2 text-sm">
              <p className="font-semibold">Топ IP за 24 часа</p>
              {security.topIps24h.length
                ? security.topIps24h.map((item) => (
                    <Row key={item.ip} k={item.ip}>{item.count} · {when(item.lastAt)}</Row>
                  ))
                : <p className="mt-1 text-muted-foreground">Отказов нет.</p>}
            </div>
            <div className="border-t border-border pt-2 text-sm">
              <p className="font-semibold">Последние события</p>
              {security.lastEvents.length
                ? security.lastEvents.map((item, index) => (
                    <div key={`${item.at}-${index}`} className="border-t border-border py-1.5 first:border-t-0">
                      <p>{item.label} · {item.ip} · {when(item.at)}</p>
                      <p className="break-all text-xs text-muted-foreground">{item.path}{item.email ? ` · ${item.email}` : ""}</p>
                    </div>
                  ))
                : <p className="mt-1 text-muted-foreground">Событий пока нет.</p>}
            </div>
            {security.activeLocks.map((lock) => <p key={lock} className="text-sm text-destructive">{lock}</p>)}
            <p className="text-xs text-muted-foreground">
              Счётчики обнуляются при деплое · с {when(security.sinceStart)}
            </p>
          </>
        ) : <p className="text-sm text-muted-foreground">Нет данных.</p>}
      </Card>
    </div>
  );
}
