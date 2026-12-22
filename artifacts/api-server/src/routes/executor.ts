import { Router, type IRouter } from "express";
import { requireJournalOwner, requireJournalSession } from "../middlewares/journalAccess";
import { cabOrigin, executorHealth, executorStatus, executorTradeEvents, saveNihilistSettings, saveSourceSettingsFrom } from "../executor";
import { btcMmReport, describeBtcMm, getBtcMm, saveBtcMm } from "../executor/btcmm";
import { sourceExitRules } from "../executor/exit-rules";
import { isBot } from "../executor/accounts";
import { listSignals, ownerAccountInfo, saveOwnerAccount, setOwnerBotTrading } from "../executor/owner-account";
import {
  GetExecutorTradingControlsResponse,
  UpdateExecutorTradingControlBody,
  UpdateExecutorTradingControlResponse,
} from "@workspace/api-zod";
import { CONTROL_TARGETS, getTradingControl, productionTrading, saveTradingControl } from "../executor/trading-controls";
import { describeNihilistSettings, getNihilistSettings, saveNihilistSideSettings, validNihilistSettings } from "../executor/nihilist-settings";
import { telegramSender } from "../executor/telegram";
import { getSourceSettings, type SourceSettings } from "../executor/store";
import { getResult, putResult } from "../executor/strategy-results";
import { getSecurityHealth } from "../lib/security-monitor";

/** Owner: the new executor's accounts, trades and events (owner 2026-11-02). */
const router: IRouter = Router();
async function executorTradingControlStates() {
  const [rawStatus, owner] = await Promise.all([executorStatus(), ownerAccountInfo()]);
  const status = rawStatus as { enabled?: boolean; accounts?: Array<{ id: string; env: string }> };
  return Promise.all(CONTROL_TARGETS.map(async (target) => {
    const setting = await getTradingControl(target);
    const activeAccounts = (status.accounts ?? []).filter((account) =>
      target === "owner" ? (account.env === "vst" && account.id.startsWith("owner-")) : account.id.startsWith("sub-")
    ).length;
    const canManage = productionTrading();
    const ownerConfigured = owner.mode === "vst"
      && (Boolean(owner.keyLast4) || (owner.secretsKey && !owner.secretsOff) || activeAccounts > 0);
    const blockedReason = !canManage
      ? "В dev торговля заблокирована. Управление доступно на опубликованном сайте."
      : status.enabled !== true
        ? "Торговый сервис отключён конфигурацией сервера."
        : target === "owner" && !ownerConfigured
          ? "Для переключателя VST выберите демо-счёт и настройте ключ BingX."
          : target === "subscribers" && (process.env.SUBSCRIBER_KEYS_SECRET?.length ?? 0) < 32
            ? "Не настроен ключ шифрования счетов подписчиков."
            : target === "subscribers" && process.env.EXECUTOR_SUBSCRIBERS !== "1"
              ? "Счета подписчиков отключены конфигурацией сервера."
              : null;
    return {
      target,
      env: "vst" as const,
      enabled: setting.enabled,
      effective: setting.enabled && blockedReason === null && activeAccounts > 0,
      canManage,
      canEnable: blockedReason === null,
      blockedReason,
      activeAccounts,
      startedAt: setting.startedAt ? new Date(setting.startedAt).toISOString() : null,
    };
  }));
}

router.get("/journal/executor/trading-controls", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json(GetExecutorTradingControlsResponse.parse(await executorTradingControlStates()));
  } catch {
    res.status(503).json({ error: { code: "control_unavailable", message: "Не удалось получить состояние торговли." } });
  }
});
router.post("/journal/executor/trading-controls", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const input = UpdateExecutorTradingControlBody.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ error: { code: "invalid_control", message: "Неверный переключатель торговли." } });
    return;
  }
  try {
    if (!productionTrading()) {
      res.status(409).json({ error: { code: "trading_blocked", message: "Торговлю нельзя переключать из dev. Откройте опубликованный сайт." } });
      return;
    }
    if (input.data.enabled) {
      const state = (await executorTradingControlStates()).find((control) => control.target === input.data.target);
      if (!state?.canEnable) {
        res.status(409).json({ error: { code: "trading_blocked", message: state?.blockedReason ?? "Торговля сейчас недоступна." } });
        return;
      }
    }
    await saveTradingControl(input.data.target, input.data.enabled);
    // Owner 2026-12-08: confirmed in her Telegram like every other cabinet change.
    await ownerNotice(`Торговля (${input.data.target}): ${input.data.enabled ? "включена" : "выключена"}`, req.log);
    res.json(UpdateExecutorTradingControlResponse.parse(await executorTradingControlStates()));
  } catch {
    res.status(503).json({ error: { code: "control_unconfirmed", message: "Не удалось подтвердить состояние торговли. Обновите данные перед повторным переключением." } });
  }
});

router.get("/journal/executor", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await executorStatus());
});
router.get("/journal/executor/health", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await executorHealth());
});
router.get("/journal/executor/security", requireJournalSession, requireJournalOwner, (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(getSecurityHealth());
});
router.get("/journal/executor/trades/:id", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  const out = await executorTradeEvents(id);
  if (!out) { res.status(404).json({ error: "not_found" }); return; }
  res.json(out);
});
router.get("/journal/executor/nihilist-sides", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ settings: await getNihilistSettings("owner") });
});
router.post("/journal/executor/nihilist-sides", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!validNihilistSettings(req.body)) {
    res.status(422).json({ error: { code: "invalid_nihilist_settings", message: "Выберите стороны и стратегии Нигилиста" } });
    return;
  }
  const previous = await getNihilistSettings("owner");
  const settings = await saveNihilistSideSettings("owner", req.body);
  if (previous.sides !== settings.sides || previous.longStrategy !== settings.longStrategy || previous.shortStrategy !== settings.shortStrategy) {
    await telegramSender(`Кабинет владельца · Nihilyst Crypto Trading\n${describeNihilistSettings(settings)}`)
      .catch(() => req.log.warn("Nihilist cabinet notice failed"));
  }
  res.json({ settings });
});
router.post("/journal/executor/nihilist-settings", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const out = await saveNihilistSettings(req.body);
  if (!out.ok) { res.status(400).json({ error: { code: out.code, message: out.message ?? "Неверные настройки" } }); return; }
  res.json(out.settings);
});
/**
 * Owner 2026-12-08 (CAB real trading switched on three times, no Telegram): every change in the owner's
 * cabinet — a bot's trading on/off, its account, the BingX key, the trade size, subscribers — is confirmed
 * in her Telegram, like the Nihilist sides and Bitcoin MM settings already were.
 */
const OWNER_BOT_NAME: Record<string, string> = { cab: "Crypto Alts Bullet", nihilist: "Nihilyst Crypto Trading", btc: "Bitcoin Margin Master" };
const OWNER_MODE_NAME: Record<string, string> = { paper: "PAPER", vst: "VST", real: "REAL" };
const sizeText = (s: Pick<SourceSettings, "allocationMode" | "allocationValue">) =>
  s.allocationMode === "percent" ? `${s.allocationValue}% от депозита` : `${s.allocationValue} на сделку`;
async function ownerNotice(text: string, log: { warn: (m: string) => void }): Promise<void> {
  await telegramSender(`Кабинет владельца · ${text}`).catch(() => log.warn("owner cabinet notice failed"));
}

router.post("/journal/executor/source-settings/:source", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const source = req.params.source;
  if (!isBot(source)) { res.status(404).json({ error: { code: "unknown_source", message: "Нет такого источника" } }); return; }
  const before = await getSourceSettings(source);
  const out = await saveSourceSettingsFrom(source, req.body);
  if (!out.ok) { res.status(400).json({ error: { code: out.code, message: out.message ?? "Неверные настройки" } }); return; }
  const lines: string[] = [];
  if (before.allocationMode !== out.settings.allocationMode || before.allocationValue !== out.settings.allocationValue) {
    lines.push(`Размер сделки: ${sizeText(before)} → ${sizeText(out.settings)}`);
  }
  if (before.subscribers !== out.settings.subscribers) lines.push(`Сделки подписчиков: ${out.settings.subscribers ? "включены" : "выключены"}`);
  if (before.enabled !== out.settings.enabled) lines.push(`Сигналы бота: ${out.settings.enabled ? "включены" : "выключены"}`);
  if (before.strategy !== out.settings.strategy) lines.push(`Стратегия: ${out.settings.strategy}`);
  if (lines.length) await ownerNotice(`${OWNER_BOT_NAME[source] ?? source}\n${lines.join("\n")}`, req.log);
  res.json(out.settings);
});
// The owner's main account: PAPER / VST / REAL and its BingX key (owner 2026-11-04).
router.get("/journal/executor/owner-account", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await ownerAccountInfo());
});
router.post("/journal/executor/owner-account", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const before = await ownerAccountInfo();
  const out = await saveOwnerAccount(req.body);
  if (!out.ok) { res.status(out.status).json({ error: { code: "owner_account", message: out.message } }); return; }
  const lines: string[] = [];
  for (const [bot, info] of Object.entries(out.info.bots)) {
    const was = before.bots[bot as keyof typeof before.bots]?.mode;
    if (was && was !== info.mode) {
      lines.push(`${OWNER_BOT_NAME[bot] ?? bot}: счёт ${OWNER_MODE_NAME[was]} → ${OWNER_MODE_NAME[info.mode]}${info.mode === "real" ? " (реальные деньги)" : ""}`);
    }
  }
  if (out.info.keyLast4 !== before.keyLast4 || out.info.verifiedAt !== before.verifiedAt) {
    lines.push(`Ключ BingX сохранён и проверен${out.info.keyLast4 ? ` (…${out.info.keyLast4})` : ""}`);
  }
  if (lines.length) await ownerNotice(lines.join("\n"), req.log);
  res.json({ ...out.info, equity: out.equity });
});
// Owner 2026-11-06: new trades of one bot on/off, on its own account (the other bot is not touched).
router.post("/journal/executor/owner-bot/:source/trading", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const out = await setOwnerBotTrading(req.params.source, req.body?.enabled);
  if (!out.ok) { res.status(out.status).json({ error: { code: "owner_bot_trading", message: out.message } }); return; }
  const src = String(req.params.source);
  const bot = out.info.bots[src as keyof typeof out.info.bots];
  if (bot) {
    const where = `BingX ${OWNER_MODE_NAME[bot.mode] ?? bot.mode}`;
    await ownerNotice(`${OWNER_BOT_NAME[src] ?? src}\n` + (bot.enabled
      ? `Торговля включена — новые сделки открываются на ${where}.`
      : `Торговля выключена — новые сделки на ${where} не открываются; открытые позиции бот ведёт до закрытия.`), req.log);
  }
  res.json(out.info);
});
// Every received signal and what each account did with it (owner 2026-11-04).
router.get("/journal/executor/signals", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ signals: await listSignals(Number(req.query.days ?? 3)) });
});
// Bitcoin MM (owner 2026-11-14): the owner's settings — size, leverage, margin reserve, template per pattern family.
router.post("/journal/executor/btcmm-settings", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const previous = await getBtcMm("owner");
  const out = await saveBtcMm("owner", req.body);
  if (!out.ok) { res.status(400).json({ error: { code: out.code, message: "Проверьте значения: плечо 1–125, процент 0,1–100, сумма и запас больше 0" } }); return; }
  if (JSON.stringify(previous) !== JSON.stringify(out.settings)) {
    await telegramSender(`Кабинет владельца · Bitcoin Margin Master\n${describeBtcMm(out.settings)}`).catch(() => req.log.warn("Bitcoin MM cabinet notice failed"));
  }
  res.json({ settings: out.settings });
});
// Strategy reports come from the source bots themselves (owner 2026-12-17: «вся статистика считалась из всех ботов, из
// их интерфейса»): CAB, Nihilist and Bitcoin MM each answer with their own report; the bot only shows it.
// The dev environment asks no other bot: it shows the last report kept here.
const DEV_OFF = { status: 503, body: { error: { code: "dev_no_external", message: "в dev другие боты не запрашиваются" } } };
router.get("/journal/executor/btcmm-report", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const out = await cached("src:btcmm", productionTrading() ? await btcMmReport() : DEV_OFF, (b) => Array.isArray(b?.groups));
  res.status(out.status).json(out.body);
});

/**
 * Owner 2026-11-16: a report read from another bot is kept here after every good answer; when that bot does not
 * answer (publishing, error, timeout) the last good one is shown with the error, never an empty page.
 */
export async function cached(key: string, out: { status: number; body: any }, good: (b: any) => boolean): Promise<{ status: number; body: any }> {
  if (out.status === 200 && good(out.body)) {
    await putResult(key, { at: Date.now(), body: out.body }).catch(() => undefined);
    return out;
  }
  const last = await getResult<{ at: number; body: any }>(key).catch(() => null);
  if (!last) return out;
  return { status: 200, body: { ...last.body, staleAt: new Date(last.at).toISOString(), staleError: out.body?.error?.message ?? "нет ответа" } };
}

// Nihilist's strategy report, read from Nihilist with the trading token.
function nihilistBase(): string | null {
  const explicit = process.env.NIHILIST_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const sync = process.env.NIHILIST_POSITION_SYNC_URL?.trim();
  try { return sync ? new URL(sync).origin : null; } catch { return null; }
}
async function nihilistCall(path: string, method: "GET" | "POST") {
  if (!productionTrading()) return DEV_OFF;
  const base = nihilistBase(), token = process.env.NIHILIST_TRADING_TOKEN?.trim();
  if (!base || !token) return { status: 503, body: { error: { code: "nihilist_not_configured", message: "Не заданы NIHILIST_POSITION_SYNC_URL и NIHILIST_TRADING_TOKEN" } } };
  try {
    const r = await fetch(`${base}${path}`, { method, headers: { "x-trading-token": token, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    const body = (await r.json().catch(() => ({}))) as any;
    return { status: r.status, body: r.ok ? body : { error: { code: String(body?.error ?? r.status), message: r.status === 409 ? "Расчёт уже идёт" : r.status === 401 ? "Нигилист не принял токен" : "Нигилист не ответил" } } };
  } catch {
    return { status: 502, body: { error: { code: "nihilist_unreachable", message: "Нигилист недоступен" } } };
  }
}
const hasDatasets = (b: any) => Array.isArray(b?.report?.datasets) && b.report.datasets.length > 0;
/** Nihilist's own report; while Nihilist recalculates, its last finished results stay on the page. */
export async function nihilistReport(): Promise<{ status: number; body: any }> {
  const live = await nihilistCall("/api/trading/strategy-report", "GET");
  if (live.status === 200 && !hasDatasets(live.body)) {
    const last = await getResult<{ at: number; body: any }>("src:nihilist").catch(() => null);
    if (last && hasDatasets(last.body)) {
      return { status: 200, body: { ...live.body, report: { ...(live.body.report ?? last.body.report), datasets: last.body.report.datasets, finishedAt: last.body.report.finishedAt } } };
    }
    return live;
  }
  const out = await cached("src:nihilist", live, hasDatasets);
  return out.status === 200 ? out : { status: 200, body: { running: false, report: null, sourceError: out.body?.error?.message ?? "Нигилист не ответил" } };
}
router.get("/journal/executor/nihilist-report", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const out = await nihilistReport();
  res.status(out.status).json(out.body);
});
router.post("/journal/executor/nihilist-report/run", requireJournalSession, requireJournalOwner, async (_req, res) => {
  const out = await nihilistCall("/api/trading/strategy-report/run", "POST");
  res.status(out.status).json(out.body);
});

// CAB's strategy report: each way to lead a CAB trade on CAB's own closed signals, calculated by CAB.
async function cabReport(daysRaw: unknown): Promise<{ status: number; body: any }> {
  if (!productionTrading()) return DEV_OFF;
  const token = process.env.TRADING_INGEST_TOKEN?.trim();
  if (!token) return { status: 503, body: { error: { code: "cab_not_configured", message: "Не задан TRADING_INGEST_TOKEN" } } };
  const days = Number(daysRaw);
  const url = new URL("/api/trading/strategy-report", cabOrigin());
  if (Number.isInteger(days) && days > 0) url.searchParams.set("days", String(days));
  try {
    const r = await fetch(url, { headers: { "x-trading-token": token, accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    const body = (await r.json().catch(() => ({}))) as any;
    if (r.ok) return { status: 200, body };
    return { status: r.status, body: { error: { code: String(body?.error ?? r.status), message: r.status === 401 ? "CAB не принял токен" : "CAB не ответил" } } };
  } catch {
    return { status: 502, body: { error: { code: "cab_unreachable", message: "CAB недоступен" } } };
  }
}
export async function cabReportFor(days: unknown): Promise<{ status: number; body: any }> {
  return cached(`src:cab:${String(days ?? "")}`, await cabReport(days), (b) => Boolean(b?.exits));
}
router.get("/journal/executor/cab-report", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const out = await cabReportFor(req.query.days);
  res.status(out.status).json(out.body);
});
// How and where each «as the bot» strategy takes profit, from the sources' latest signals (owner 2026-12-22).
router.get("/journal/executor/exit-rules", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await sourceExitRules());
});

export default router;
