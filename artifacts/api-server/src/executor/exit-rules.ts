/**
 * How and where each «as the bot» strategy takes profit (owner 2026-12-22). The numbers are read from the exitRules of
 * the latest signal each source sent (ex_inbox) — no copy of the sources' rules here, so a rule change in CAB,
 * Nihilist or Bitcoin MM shows up with their next signal.
 */
import { pool } from "@workspace/db";
import { parseCabExit } from "./intake";
import { patternLabel } from "./pattern-sizes";

export type ExitRuleLine = { title: string; lines: string[]; at: string };
export type ExitRules = { cab: ExitRuleLine[]; cabFollow: string; cabReal: string[]; sourceHow: string; nihilist: ExitRuleLine | null; btc: ExitRuleLine | null };

const pct = (v: number) => `${Number(v.toFixed(2))}%`;
const num = (v: unknown) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const stopPct = (b: any): number | null => {
  const entry = num(b?.entryPrice ?? b?.referencePrice), stop = num(b?.stopLoss);
  return entry > 0 && stop > 0 ? (Math.abs(entry - stop) / entry) * 100 : null;
};
const hold = (h: number | null) => (h && h > 0 ? (h % 24 === 0 ? `${h / 24} дн.` : `${h} ч`) : null);

const STOP_WHERE = "стоп-ордер стоит на бирже с момента входа";

/** Latest signal body per key (pattern for CAB) from the last 90 days. */
async function latest(prefix: string, byPattern: boolean): Promise<Array<{ body: any; at: Date }>> {
  const where = "kind = 'signal' AND source_signal_id LIKE $1 AND received_at > now() - interval '90 days'";
  const key = "COALESCE(body->>'patternId', body->>'setup', '')";
  const sql = byPattern
    ? `SELECT DISTINCT ON (${key}) body, received_at AS at FROM ex_inbox WHERE ${where} ORDER BY ${key}, id DESC`
    : `SELECT body, received_at AS at FROM ex_inbox WHERE ${where} ORDER BY id DESC LIMIT 1`;
  return (await pool.query<{ body: any; at: Date }>(sql, [`${prefix}-signal-%`])).rows;
}

function cabLines(b: any): string[] {
  const e = parseCabExit(b?.payload?.exitRules ?? b?.exitRules);
  const sp = stopPct(b);
  const out: string[] = [];
  if (sp !== null) out.push(`Стоп −${pct(sp)} (по последнему сигналу) — ${STOP_WHERE}.`);
  if (!e) return [...out, "CAB не прислал правил выхода в последнем сигнале — бот ведёт сделку по командам CAB."];
  if (e.coreTakePrice && e.coreFraction) out.push(`${Math.round(e.coreFraction * 100)}% позиции закрывается по цене, которую CAB задаёт в каждом сигнале.`);
  if (e.be) out.push(`Безубыток: при +${pct(e.be)} стоп переносится на вход.`);
  if (e.trailAct && e.trailGap) out.push(`Трейлинг: с +${pct(e.trailAct)} стоп идёт за ценой на ${Number(e.trailGap.toFixed(2))} п.п. ниже пика.`);
  if (e.runnerAct && e.runnerGap) out.push(`Остаток после фиксации: в безубытке, трейлинг с +${pct(e.runnerAct)} на ${Number(e.runnerGap.toFixed(2))} п.п. ниже пика.`);
  const h = hold(e.maxHoldH);
  if (h) out.push(`Срок сделки: до ${h}, потом закрытие.`);
  return out;
}

function takeProfitsLines(r: any, entry: number, side: string): string[] {
  const tps: any[] = Array.isArray(r?.takeProfits) ? r.takeProfits : [];
  return tps.map((t, i) => {
    const price = num(t?.price), f = num(t?.closeFractionOfInitial);
    const move = entry > 0 && price > 0 ? ((side === "short" ? entry - price : price - entry) / entry) * 100 : NaN;
    return `Тейк ${i + 1}: ${Number.isFinite(f) ? `${Math.round(f * 100)}% позиции` : "часть позиции"}${Number.isFinite(move) ? ` на +${pct(move)}` : ""} (цена задаётся в каждом сигнале).`;
  });
}

function sourceLines(b: any): string[] {
  const r = b?.exitRules ?? {};
  const out: string[] = [];
  const sp = stopPct(b);
  if (sp !== null) out.push(`Стоп −${pct(sp)} (по последнему сигналу) — ${STOP_WHERE}.`);
  const entry = num(b?.entryPrice), side = String(b?.side ?? "").toLowerCase() === "short" || String(b?.side ?? "").toLowerCase() === "sell" ? "short" : "long";
  out.push(...takeProfitsLines(r, entry, side));
  if (num(r.partialAtPct) > 0) out.push(`${num(r.partialCloseFractionOfInitial) > 0 ? `${Math.round(num(r.partialCloseFractionOfInitial) * 100)}%` : "Часть"} позиции закрывается на +${pct(num(r.partialAtPct))}.`);
  if (num(r.breakevenAtPct) > 0) out.push(`Безубыток: при +${pct(num(r.breakevenAtPct))} стоп переносится на вход.`);
  if (r.breakevenAfterFirstTake === true) out.push("После первого тейка стоп переносится на вход.");
  if (num(r.trailingActivationPct) > 0 && num(r.trailingGapPercentagePoints) > 0) out.push(`Трейлинг: с +${pct(num(r.trailingActivationPct))} стоп идёт за ценой на ${num(r.trailingGapPercentagePoints)} п.п. от пика.`);
  const h = hold(num(r.maxHoldHours) > 0 ? num(r.maxHoldHours) : null);
  if (h) out.push(`Срок сделки: до ${h}, потом закрытие.`);
  return out;
}

export async function sourceExitRules(): Promise<ExitRules> {
  const [cab, nh, btc] = await Promise.all([latest("cab", true), latest("nh", false), latest("btc", false)]);
  const pattern = (b: any) => String(b?.patternId ?? b?.setup ?? "");
  return {
    cab: cab.filter((x) => pattern(x.body)).map((x) => ({ title: patternLabel(pattern(x.body)), lines: cabLines(x.body), at: x.at.toISOString() }))
      .sort((a, b) => a.title.localeCompare(b.title)),
    cabFollow: "Безубыток, трейлинг, фиксацию и закрытие по сроку присылает сам CAB командами: бот переносит стоп-ордер на бирже или закрывает позицию в момент, когда команда пришла.",
    cabReal: [
      "На реальном счёте по сигналам CAB при любой выбранной стратегии: 50% позиции закрывается на +10% от вашего входа — тейк-ордер ставится на бирже сразу после входа.",
      "Остальное ведётся по цифрам CAB выше (безубыток, трейлинг, срок): стоп на бирже переносит сам бот, проверка каждые 20 секунд.",
    ],
    sourceHow: "Каждый шаг присылает сам бот-источник командой в момент, когда цена дошла: закрытие части — рыночным ордером бота, безубыток и трейлинг — перенос стоп-ордера на бирже.",
    nihilist: nh[0] ? { title: "Nihilyst Crypto Trading", lines: sourceLines(nh[0].body), at: nh[0].at.toISOString() } : null,
    btc: btc[0] ? { title: "Bitcoin Margin Master", lines: sourceLines(btc[0].body), at: btc[0].at.toISOString() } : null,
  };
}
