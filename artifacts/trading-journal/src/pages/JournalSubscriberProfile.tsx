/**
 * Owner 2026-12-21: a subscriber's profile for the admin — current balance on BingX, money in / out of the futures
 * account (90 days, BingX fund flow), the bot's result and every open / closed trade. Read only.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "wouter";
import { ArrowLeft } from "lucide-react";
import { api, type Subscription } from "@/lib/subscriber-api";
import { BOT_BRAND_NAMES } from "@/components/BotBrand";
import { coin, formatPercent, formatUsdt, Kpi, px, SUB_ASSET, toneClass, TradeTitle, type SubTrade } from "./subscriber/shared";

export type SubBalance = { account: "vst" | "real"; asset: string; equity: number | null; available: number | null; at: string; error: string | null };
type Profile = {
  subscriber: Subscription;
  strategies?: { size: string; cab: string | null; nihilist: string | null; btc: string | null };
  balance: SubBalance | null;
  transfers: { from: string; rows: Array<{ time: number; amount: number; asset: string }>; error: string | null } | null;
  trades: SubTrade[] | null;
  tradesError: string | null;
};

const dubai = (v: string | number | null) =>
  v === null ? "—" : new Date(v).toLocaleString("ru-RU", { timeZone: "Asia/Dubai", day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" });
const money = (v: number | null | undefined, asset: string) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : `${v.toFixed(2).replace(".", ",")} ${asset}`);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** The balance line for the subscriber list and the profile. */
export function BalanceText({ b }: { b: SubBalance | null | undefined }) {
  if (!b) return <span className="text-muted-foreground">нет ключа</span>;
  return (
    <span>
      <b className="tabular">{money(b.equity, b.asset)}</b>
      <span className="block text-[11px] text-muted-foreground">
        {b.account === "real" ? "реальный" : "демо"} · свободно {money(b.available, b.asset)}{b.error ? ` · ${b.error}` : ` · ${dubai(b.at)}`}
      </span>
    </span>
  );
}

export default function JournalSubscriberProfile() {
  const { id } = useParams<{ id: string }>();
  const q = useQuery({
    queryKey: ["owner-subscriber-profile", id],
    queryFn: () => api<Profile>(`/journal/subscribers/${id}/profile`),
    refetchInterval: 30_000,
  });
  const [scope, setScope] = useState<"open" | "closed">("open");
  const d = q.data;
  const current: "vst" | "real" = d?.balance?.account ?? (d?.subscriber.tradingAccount === "real" ? "real" : "vst");
  const [picked, setPicked] = useState<"vst" | "real" | null>(null);
  const account = picked ?? current;
  const asset = SUB_ASSET[account];
  const trades = (d?.trades ?? []).filter((t) => t.account === account);
  const open = trades.filter((t) => t.status !== "closed");
  const closed = trades.filter((t) => t.status === "closed");
  const since = (days: number) => closed.filter((t) => t.closedAt && Date.parse(t.closedAt) > Date.now() - days * 86_400_000);
  const pnlOf = (xs: SubTrade[]) => sum(xs.map((t) => t.pnl ?? 0));
  const livePnl = sum(open.map((t) => t.livePnl ?? 0));
  const transfers = account === current ? d?.transfers ?? null : null;
  const deposits = sum((transfers?.rows ?? []).filter((r) => r.amount > 0).map((r) => r.amount));
  const withdrawals = sum((transfers?.rows ?? []).filter((r) => r.amount < 0).map((r) => r.amount));
  const pnl90 = pnlOf(since(90));
  const hasAccounts = [...new Set([current, ...(d?.trades ?? []).map((t) => t.account)])];
  const list = scope === "open" ? open : closed;

  return (
    <section className="page-frame mx-auto max-w-5xl space-y-4" data-testid="page-subscriber-profile">
      <Link href="/journal/subscribers" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-3.5 w-3.5" />Подписчики
      </Link>
      {q.isLoading ? <div className="h-32 animate-pulse border border-border bg-card" /> : q.error || !d ? (
        <p className="border border-destructive/40 bg-destructive/10 p-4 text-sm">Не удалось загрузить профиль.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="truncate text-lg font-bold">{d.subscriber.name || d.subscriber.email || `Пользователь #${d.subscriber.id}`}</h1>
              <p className="truncate text-xs text-muted-foreground">{d.subscriber.email ?? "email не указан"} · торговля {d.subscriber.tradingEnabled ? "включена" : "выключена"}</p>
            </div>
            {hasAccounts.length > 1 && (
              <div className="inline-grid grid-cols-2 border border-border">
                {hasAccounts.map((a) => (
                  <button key={a} type="button" aria-pressed={account === a} onClick={() => setPicked(a)}
                    className={`min-h-10 px-3 text-xs font-bold ${account === a ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>{a === "real" ? "Реальный · USDT" : "Демо · VST"}</button>
                ))}
              </div>
            )}
          </div>

          {d.strategies && (
            <div className="border border-border bg-card p-3 text-sm" data-testid="subscriber-strategies">
              <p className="text-[11px] uppercase text-muted-foreground">Стратегии подписчика</p>
              <p className="mt-1 text-xs">Размер сделки по умолчанию: <b>{d.strategies.size}</b></p>
              <div className="mt-2 grid gap-2 sm:grid-cols-3">
                {([["cab", BOT_BRAND_NAMES.cab], ["nihilist", BOT_BRAND_NAMES.nihilist], ["btc", BOT_BRAND_NAMES.btc]] as const).map(([k, name]) => (
                  <div key={k} className="border border-border p-2 text-xs">
                    <p className="font-bold">{name}</p>
                    <p className="mt-1 whitespace-pre-line text-muted-foreground">{d.strategies![k] ?? "не торгует"}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="border border-border bg-card p-3">
              <p className="text-[11px] uppercase text-muted-foreground">Баланс сейчас</p>
              <div className="mt-1 text-sm">{account === current ? <BalanceText b={d.balance} /> : <span className="text-muted-foreground">BingX отдаёт баланс только текущего счёта подписчика</span>}</div>
            </div>
            <Kpi label="Сделки бота · 90 дней" value={`${formatUsdt(pnl90)} ${asset}`} tone={since(90).length ? pnl90 : null} hint={`${since(90).length} закрытых · 30 дн: ${formatUsdt(pnlOf(since(30)))} · 7 дн: ${formatUsdt(pnlOf(since(7)))}`} />
            <Kpi label="Открытые сейчас" value={`${formatUsdt(open.length ? livePnl : null)} ${asset}`} tone={open.length ? livePnl : null} hint={`${open.length} позиций, нереализованный результат`} />
            <Kpi label="Пополнения / выводы · 90 дней" value={transfers && !transfers.error ? `${formatUsdt(deposits + withdrawals)} ${asset}` : "—"}
              tone={transfers && !transfers.error ? deposits + withdrawals : null}
              hint={transfers ? (transfers.error ? transfers.error : `пришло ${money(deposits, asset)} · ушло ${money(-withdrawals, asset)}`) : account === current ? "нет ключа" : "только для текущего счёта"} />
          </div>
          <p className="text-xs text-muted-foreground">
            Изменение депозита за 90 дней = сделки бота ({formatUsdt(pnl90)}) + пополнения и выводы ({transfers && !transfers.error ? formatUsdt(deposits + withdrawals) : "—"}) + комиссии и фандинг.
            Пополнения и выводы — переводы на фьючерсный счёт BingX и с него за 90 дней, по данным самой биржи.
          </p>

          {transfers && transfers.rows.length > 0 && (
            <details className="border border-border bg-card p-3 text-sm">
              <summary className="cursor-pointer text-xs font-bold">Переводы на счёт и со счёта ({transfers.rows.length})</summary>
              <ul className="mt-2 space-y-1">
                {transfers.rows.map((r, i) => (
                  <li key={i} className="flex justify-between gap-3 text-xs">
                    <span className="text-muted-foreground">{dubai(r.time)}</span>
                    <b className={`tabular ${toneClass(r.amount)}`}>{r.amount > 0 ? "пополнение" : "вывод"} {formatUsdt(r.amount)} {r.asset || asset}</b>
                  </li>
                ))}
              </ul>
            </details>
          )}

          <div className="flex items-center gap-2">
            {(["open", "closed"] as const).map((s) => (
              <button key={s} type="button" aria-pressed={scope === s} onClick={() => setScope(s)}
                className={`min-h-10 border px-3 text-xs font-bold ${scope === s ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground"}`}>
                {s === "open" ? `Открытые (${open.length})` : `Закрытые (${closed.length})`}
              </button>
            ))}
          </div>
          {d.tradesError && <p className="text-sm text-destructive">{d.tradesError}</p>}
          {list.length === 0 ? <p className="text-sm text-muted-foreground">{scope === "open" ? "Открытых позиций нет." : "Закрытых сделок нет."}</p> : (
            <ul className="space-y-2">
              {list.map((t) => (
                <li key={t.id} className="border border-border bg-card p-3 text-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <TradeTitle t={t} />
                    <div className="text-right">
                      {t.status === "closed"
                        ? <p className={`font-bold tabular ${toneClass(t.pnl)}`}>{formatUsdt(t.pnl)} {asset} <span className="text-xs">({formatPercent(t.pnlPct)})</span></p>
                        : <p className={`font-bold tabular ${toneClass(t.livePnl)}`}>{formatUsdt(t.livePnl)} {asset} <span className="text-xs">({formatPercent(t.livePricePct)})</span></p>}
                      <p className="text-[11px] text-muted-foreground">{t.status === "closed" ? t.closeText ?? "закрыта" : "открыта"}</p>
                    </div>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground tabular">
                    {coin(t.symbol)} · вход {px(t.entryPrice)} {dubai(t.openedAt)}
                    {t.status === "closed" ? ` → выход ${px(t.exitPrice)} ${dubai(t.closedAt)}` : ` · сейчас ${px(t.currentPrice)} · ${t.stopLabel} ${px(t.stopPrice)}`}
                    {t.margin !== null ? ` · маржа ${money(t.margin, asset)}` : ""}{t.leverage ? ` · ${t.leverage}x` : ""}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
