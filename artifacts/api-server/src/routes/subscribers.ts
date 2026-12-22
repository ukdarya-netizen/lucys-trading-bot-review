import { clerkClient, getAuth } from "@clerk/express";
import { Router, type IRouter, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { SetSubscriberSourcesBody, SetSubscriberSourcesParams, SetSubscriberSourcesResponse } from "@workspace/api-zod";
import { announceRequest, botUsername, decide, isOwnerRow, send as sendTelegram, TEXT as SUB_TEXT, type Decision, type Term } from "../lib/subscriber-bot";
import { getSourceSettings } from "../executor/store";
import { getTradingControl, productionTrading } from "../executor/trading-controls";
import { telegramSender } from "../executor/telegram";
import { LEVERAGE } from "../executor/accounts";
import { limitRefusal, positionOverLimit } from "../executor/size-limits";
import { describePatternSizes, getPatternSizes, parsePatternSizes, patternLabel, patternSizeOverLimit, savePatternSizes, sizeScope } from "../executor/pattern-sizes";
import { ownerBotEquity } from "../executor/index";
import { createBingX } from "../executor/bingx";
import { sourceExitRules } from "../executor/exit-rules";
import { BTC_MAX_LEVERAGE, FAMILIES, describeBtcMm, getBtcMm, saveBtcMm } from "../executor/btcmm";
import { closeReasonText } from "../executor/texts";
import { subscriberTrades } from "../lib/subscriber-trades";
import { cabReportFor, nihilistReport } from "./executor";
import { nihilistStrategies, nihilistStrategy } from "../executor/plan";
import { describeNihilistSettings, getNihilistSettings, saveNihilistSideSettings, validNihilistSettings } from "../executor/nihilist-settings";

type SrcStat = { closed: number; pnl: number };
type StatSrc = "cab" | "nihilist" | "btc";
async function executorStatsByAccount(): Promise<Map<string, Record<StatSrc, SrcStat> & { open: number }>> {
  const out = new Map<string, Record<StatSrc, SrcStat> & { open: number }>();
  try {
    const { rows } = await pool.query(
      `SELECT account_id, source, count(*) FILTER (WHERE status = 'closed')::int AS closed,
              coalesce(sum(pnl) FILTER (WHERE status = 'closed'), 0)::float8 AS pnl,
              count(*) FILTER (WHERE status IN ('open','closing','opening','unknown'))::int AS open
       FROM ex_trades WHERE account_id LIKE 'sub-%' GROUP BY 1, 2`);
    for (const r of rows as any[]) {
      const cur = out.get(r.account_id) ?? { cab: { closed: 0, pnl: 0 }, nihilist: { closed: 0, pnl: 0 }, btc: { closed: 0, pnl: 0 }, open: 0 };
      if (r.source === "cab" || r.source === "nihilist" || r.source === "btc") cur[r.source as StatSrc] = { closed: r.closed, pnl: Number(r.pnl) };
      cur.open += r.open;
      out.set(r.account_id, cur);
    }
  } catch { /* no executor tables yet */ }
  return out;
}
import { requireJournalOwner, requireJournalSession } from "../middlewares/journalAccess";
import { vstPerformanceRow } from "../lib/vst-performance";
// @ts-expect-error JavaScript module of the bot.
import { decryptSecret, encryptSecret, forbiddenPermissions, plausibleBingXKey, readBingXKeyPermissions, subscriberKeysConfigured } from "../bullet-bot/subscriber-keys.mjs";
// @ts-expect-error JavaScript module of the bot.
import { REAL_ACCOUNT_CAPABILITY, createBingXLiveApi } from "../bullet-bot/bingx-live-api.mjs";
// @ts-expect-error JavaScript module of the bot.
import { SUBSCRIBER_STRATEGIES, ensureSubscribersTable, subscriberAccount, subscriberSchema, subscriberTelegramLabel, subscriberTradingStrategy } from "../bullet-bot/subscriber-trading.mjs";
// @ts-expect-error JavaScript module of the bot.
import { postTelegramMessage, redactTelegramError, validateTelegramCredentials } from "../bullet-bot/telegram-client.mjs";
// @ts-expect-error JavaScript module of the bot.
import { EXIT_CHOICES, TRADE_PATTERNS, TRADE_PATTERN_LABELS, describeTradingStrategy, resolveTradingStrategy } from "../bullet-bot/trading-strategy.mjs";
// @ts-expect-error JavaScript module of the bot.
import { loadOwnerStrategy, saveOwnerStrategy } from "../bullet-bot/owner-trading-strategy.mjs";
// @ts-expect-error JavaScript module of the bot.
import { loadStrategyPaper } from "../bullet-bot/strategy-paper.mjs";
// @ts-expect-error JavaScript module of the bot.
import { ALLOCATION_LIMITS, SUBSCRIBER_LEVERAGE_CHOICES, normalizePositionProfile } from "../bullet-bot/vst-position-profile.mjs";

/**
 * Subscribers (owner's family first):
 *  - any signed-in person gets a pending request on first visit;
 *  - the owner approves / rejects / blocks in the journal;
 *  - an approved subscriber saves a BingX key (verified with a read-only
 *    VST balance request, then stored encrypted), picks a strategy and
 *    starts/stops trading. Phase 1: BingX VST demo only.
 * Keys are never returned by any endpoint.
 */
const router: IRouter = Router();

type Row = Record<string, unknown> & { id: number; status: string };
const strategies = SUBSCRIBER_STRATEGIES as Record<string, { label: string; available: boolean }>;

function publicView(row: Row) {
  return {
    id: row.id,
    status: row.status,
    email: row.email ?? null,
    name: row.name ?? null,
    requestedAt: row.requested_at,
    strategy: row.strategy ?? null,
    patternExit: (row.pattern_exit as string | null | undefined) ?? null,
    patterns: typeof row.patterns === "string" && row.patterns ? row.patterns.split(",") : [],
    strategyText: (() => {
      const resolved = subscriberTradingStrategy(row);
      return resolved ? describeTradingStrategy(resolved) : null;
    })(),
    apiKeyLast4: row.api_key_last4 ?? null,
    apiKeyVerifiedAt: row.api_key_verified_at ?? null,
    apiKeyError: row.api_key_error ?? null,
    positionSettings: {
      allocationMode: (row.allocation_mode as string | undefined) ?? "percent",
      allocationValue: Number(row.allocation_value ?? 1),
      leverage: Number(row.leverage ?? 10),
      marginMode: (row.margin_mode as string | undefined) ?? "ISOLATED",
    },
    tradingAccount: subscriberAccount(row) as "vst" | "real",
    realAllowed: Boolean(row.real_allowed),
    realKeyVerifiedAt: row.real_key_verified_at ?? null,
    keyIsOwnerMain: Boolean(row.key_is_owner_main),
    tradingEnabled: Boolean(row.trading_enabled),
    tradingStartedAt: row.trading_started_at ?? null,
    runtimeStatus: row.runtime_status ?? null,
    runtimeReason: row.runtime_reason ?? null,
    runtimeAt: row.runtime_at ?? null,
    telegramChatId: (row.telegram_chat_id as string | null | undefined) ?? null,
    telegramUsername: (row.telegram_username as string | null | undefined) ?? null,
    // Owner 2026-11-09: the owner's own access is unlimited — no date anywhere.
    isOwner: isOwnerRow(row),
    subscribedUntil: isOwnerRow(row) ? null : row.subscribed_until ?? null,
    subscriptionEnded: !isOwnerRow(row) && subscriptionEnded(row),
    tradeSources: String(row.trade_sources ?? "cab").split(",").filter(Boolean),
  };
}

/** Approved with an end date in the past (owner 2026-11-03, as CAB). */
const subscriptionEnded = (row: Row) =>
  row.status === "approved" && Boolean(row.subscribed_until) && new Date(row.subscribed_until as string).getTime() <= Date.now();

type TradingReadinessCheck = {
  id: string;
  label: string;
  ready: boolean;
  blocking: boolean;
  detail: string;
};

async function subscriberTradingReadiness(row: Row) {
  const checks: TradingReadinessCheck[] = [];
  const add = (id: string, label: string, ready: boolean, detail: string, blocking = true) =>
    checks.push({ id, label, ready, blocking, detail });
  const selectedSources = String(row.trade_sources ?? "").split(",").filter(Boolean);
  const sourceNames: Record<string, string> = { cab: "Crypto Alts Bullet", nihilist: "Нигилист", btc: "Bitcoin Margin Master" };
  const [subscriberControl, sourceSettings] = await Promise.all([
    getTradingControl("subscribers").catch(() => null),
    Promise.all(selectedSources.map(async (source) => {
      try { return [source, await getSourceSettings(source)] as const; }
      catch { return [source, null] as const; }
    })),
  ]);

  const production = productionTrading();
  add("production", "Опубликованная торговая среда", production,
    production ? "Сервер опубликован." : "Торговля запускается только на опубликованном сайте.");
  const executorEnabled = process.env.EXECUTOR_V2 === "1";
  add("executor", "Торговый исполнитель", executorEnabled,
    executorEnabled ? "Исполнитель включён." : "Исполнитель отключён; владелец должен включить его на сервере.");
  const subscriberExecutorEnabled = process.env.EXECUTOR_SUBSCRIBERS === "1";
  add("subscriber_executor", "Исполнитель подписчиков", subscriberExecutorEnabled,
    subscriberExecutorEnabled ? "Подписчики разрешены конфигурацией сервера." : "Владелец должен включить подписчиков в конфигурации сервера.");
  const keysConfigured = subscriberKeysConfigured();
  add("key_storage", "Хранилище ключа", keysConfigured,
    keysConfigured ? "Зашифрованное хранилище готово." : "Владелец должен настроить защищённое хранилище API-ключей.");
  add("subscriber_control", "Доступ подписчиков к торговле", Boolean(subscriberControl?.enabled),
    subscriberControl === null ? "Не удалось проверить серверный переключатель; сообщите владельцу."
      : subscriberControl.enabled ? "Владелец разрешил торговлю подписчиков."
        : "Владелец приостановил торговлю подписчиков.");

  add("approval", "Одобрение заявки", row.status === "approved",
    row.status === "approved" ? "Заявка одобрена." : "Дождитесь одобрения владельца.");
  const activeSubscription = row.status === "approved" && !subscriptionEnded(row);
  add("subscription", "Срок подписки", activeSubscription,
    activeSubscription ? "Подписка активна." : subscriptionEnded(row)
      ? "Подписка закончилась; попросите владельца продлить её."
      : "Торговля станет доступна после одобрения заявки.");
  const hasSavedKey = Boolean(row.api_key_encrypted && row.api_secret_encrypted);
  const keyVerified = Boolean(row.api_key_verified_at);
  let keyReadable = false;
  if (hasSavedKey && keysConfigured) {
    try {
      keyReadable = Boolean(
        decryptSecret(row.api_key_encrypted as string) &&
        decryptSecret(row.api_secret_encrypted as string),
      );
    } catch { /* the UI reports that the encrypted key must be saved again */ }
  }
  add("api_key", "Ключ BingX", hasSavedKey && keyVerified && keyReadable,
    !hasSavedKey ? "Добавьте API Key и Secret на шаге 2."
      : !keysConfigured ? "Хранилище ключа не настроено; сообщите владельцу."
        : !keyReadable ? "Сохранённый ключ не читается. Удалите его и сохраните заново на шаге 2."
          : !keyVerified ? "Ключ не прошёл проверку; смотрите ошибку в шаге 2."
            : "Ключ сохранён, проверен и доступен исполнителю; значения скрыты.");

  const account = subscriberAccount(row);
  if (account === "real") {
    const realReady = Boolean(row.real_allowed && row.real_key_verified_at);
    add("real_account", "Подготовка REAL-счёта", realReady,
      !row.real_allowed ? "Попросите владельца разрешить REAL."
        : !row.real_key_verified_at ? "Проверьте ключ на реальном счёте на шаге 2."
          : "REAL разрешён владельцем, ключ проверен.");
  } else {
    const vstReady = !row.key_is_owner_main;
    add("vst_account", "Подготовка VST-счёта", vstReady,
      vstReady ? "Ключ относится к отдельному счёту." : "Этот ключ уже занят основным ботом. Выберите REAL или другой ключ BingX.");
  }

  add("sources_selected", "Источники сигналов", selectedSources.length > 0,
    selectedSources.length ? `Выбрано: ${selectedSources.map((source) => sourceNames[source] ?? source).join(", ")}.`
      : "Выберите хотя бы один источник на шаге 3.");
  for (const [source, settings] of sourceSettings) {
    const sourceReady = Boolean(settings?.enabled && settings.subscribers);
    add(`source_${source}`, sourceNames[source] ?? source, sourceReady,
      !settings ? "Не удалось прочитать настройки источника; сообщите владельцу."
        : !settings.enabled ? "Источник выключен владельцем."
          : !settings.subscribers ? "Источник пока закрыт для подписчиков; попросите владельца открыть его."
            : "Источник включён и открыт подписчикам.");
  }
  const needsCabStrategy = selectedSources.includes("cab");
  const cabStrategyReady = !needsCabStrategy || Boolean(subscriberTradingStrategy(row));
  add("cab_strategy", "Стратегия Crypto Alts Bullet", cabStrategyReady,
    !needsCabStrategy ? "Не требуется: Crypto Alts Bullet не выбран."
      : cabStrategyReady ? "Стратегия выбрана."
        : "Выберите стратегию Crypto Alts Bullet на шаге 4 или снимите этот источник на шаге 3.");

  add("telegram", "Уведомления Telegram", Boolean(row.telegram_chat_id),
    row.telegram_chat_id ? "Чат привязан; туда придут уведомления о запуске и сделках."
      : "Не блокирует торговлю. Привяжите Telegram в кабинете, чтобы получать сообщения.", false);
  const runtimeReason = typeof row.runtimeReason === "string" ? row.runtimeReason.trim() : "";
  if (row.trading_enabled && ["blocked", "error"].includes(String(row.runtime_status))) {
    add("runtime", "Состояние исполнителя", false,
      runtimeReason || "Исполнитель сообщил блокировку без пояснения; владельцу нужны логи сервера.");
  }
  return {
    canStart: checks.every((check) => !check.blocking || check.ready),
    checks,
  };
}

/** The owner uses the same cabinet as a subscriber ("Мой кабинет"), approved at once. */
const isOwner = (userId: string | null | undefined) =>
  Boolean(userId) && userId === process.env.JOURNAL_OWNER_USER_ID;

async function subscriberFor(req: Request): Promise<Row> {
  const row = await findOrCreateSubscriber(req);
  const userId = getAuth(req).userId;
  if (isOwner(userId) && row.status !== "approved") {
    const approved = await pool.query(
      `UPDATE subscribers SET status = 'approved', real_allowed = true, decided_at = now(), decided_by = $2,
         subscribed_until = NULL, expiry_notice = NULL, version = version + 1, updated_at = now() WHERE id = $1 RETURNING *`,
      [row.id, userId]);
    return approved.rows[0] as Row;
  }
  // The owner's access never ends (owner 2026-11-09): a date set by an earlier approval is removed.
  if (isOwner(userId) && (row.subscribed_until || row.expiry_notice || !row.real_allowed)) {
    const fixed = await pool.query(
      "UPDATE subscribers SET subscribed_until = NULL, expiry_notice = NULL, real_allowed = true, updated_at = now() WHERE id = $1 RETURNING *", [row.id]);
    return fixed.rows[0] as Row;
  }
  return row;
}

async function findOrCreateSubscriber(req: Request): Promise<Row> {
  const userId = getAuth(req).userId!;
  const existing = await pool.query("SELECT * FROM subscribers WHERE clerk_user_id = $1", [userId]);
  if (existing.rows[0]) return existing.rows[0] as Row;
  let email: string | null = null;
  let name: string | null = null;
  try {
    const user = await clerkClient.users.getUser(userId);
    email = user.primaryEmailAddress?.emailAddress ?? null;
    name = [user.firstName, user.lastName].filter(Boolean).join(" ") || null;
  } catch {}
  const inserted = await pool.query(
    `INSERT INTO subscribers (clerk_user_id, email, name) VALUES ($1, $2, $3)
     ON CONFLICT (clerk_user_id) DO UPDATE SET clerk_user_id = EXCLUDED.clerk_user_id
     RETURNING *, (xmax = 0) AS created`,
    [userId, email, name],
  );
  if (inserted.rows[0]?.created && userId !== process.env.JOURNAL_OWNER_USER_ID) {
    // To the owner's Telegram with «Одобрить» / «Отклонить» buttons (as CAB).
    void announceRequest(inserted.rows[0] as Row).catch(() => undefined);
  }
  return inserted.rows[0] as Row;
}

// Owner 2026-10-29: every change in a cabinet is reported to the owner's
// Telegram chat (plain text). Never blocks or fails the request itself.
const ACCOUNT_NAME = (account: string) => (account === "real" ? "РЕАЛЬНЫЙ счёт" : "демо-счёт VST");
function notifyOwner(row: Row, lines: (string | null | undefined | false)[]) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const text = [subscriberTelegramLabel(row), ...lines.filter(Boolean)].join("\n");
  void (async () => {
    try {
      validateTelegramCredentials(token, chatId);
      await postTelegramMessage({ token, chatId, text, fetcher: fetch });
    } catch (error) {
      process.stderr.write(`Cabinet notice failed: ${redactTelegramError(error)}\n`);
    }
  })();
}
async function notifySubscriber(row: Row, lines: (string | null | undefined | false)[], req: Request): Promise<boolean> {
  if (isOwnerRow(row)) return true;
  const chatId = row.telegram_chat_id as string | null | undefined;
  if (!chatId) {
    req.log.warn({ subscriberId: row.id }, "subscriber cabinet notification skipped: Telegram is not linked");
    return false;
  }
  const sent = await sendTelegram(chatId, lines.filter(Boolean).join("\n"));
  if (!sent) req.log.warn({ subscriberId: row.id }, "subscriber cabinet notification was not accepted by Telegram");
  return sent;
}
function sizeText(row: Row) {
  const unit = subscriberAccount(row) === "real" ? "USDT" : "VST";
  const size = row.allocation_mode === "amount" ? `${Number(row.allocation_value)} ${unit}` : `${Number(row.allocation_value)}% от баланса`;
  return `${size} · ${row.margin_mode === "CROSSED" ? "кросс" : "изолированная"} · ${Number(row.leverage)}x`;
}

function refuse(res: Response, status: number, code: string, message: string) {
  res.status(status).json({ error: { code, message } });
}

async function schemaExists(id: number, account: string): Promise<boolean> {
  const result = await pool.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'vst_positions'",
    [subscriberSchema(id, account)],
  );
  return Boolean(result.rowCount);
}

/** Read-only balance check of a key on the REAL BingX account (USDT). */
async function realAccountBalance(key: string, secret: string): Promise<string | null> {
  const api = createBingXLiveApi({
    environment: "vst", account: REAL_ACCOUNT_CAPABILITY,
    credentials: () => ({ key, secret }), writePermission: () => false,
  });
  const balance = await api.getBalance();
  const row = (balance as { balance?: { balance?: string; equity?: string } } | null)?.balance;
  return row?.balance ?? row?.equity ?? null;
}

/** Equity of the subscriber's current account (VST or REAL) with his own key; null when it cannot be read. */
async function subscriberEquity(row: Row): Promise<number | null> {
  if (!row.api_key_encrypted || !row.api_secret_encrypted) return null;
  const key = decryptSecret(row.api_key_encrypted as string);
  const secret = decryptSecret(row.api_secret_encrypted as string);
  if (subscriberAccount(row) === "real") {
    const v = Number(await realAccountBalance(key, secret));
    return Number.isFinite(v) ? v : null;
  }
  const api = createBingXLiveApi({ environment: "vst", credentials: () => ({ key, secret }), writePermission: () => false });
  const b = (await api.getBalance() as { balance?: { balance?: string; equity?: string } } | null)?.balance;
  const v = Number(b?.equity ?? b?.balance);
  return Number.isFinite(v) ? v : null;
}

/**
 * Owner 2026-12-06: the position limit of every chosen bot (CAB 5 000, Nihilist 10 000; margin × 10x). An amount is
 * checked as is, a percentage with the balance BingX gives now (unreadable — the entry checks it at every signal).
 * Returns the warning, or null when the size is within the limits.
 */
async function sizeLimitRefusal(row: Row, mode: string, value: number, sources: string[]): Promise<string | null> {
  const asset = subscriberAccount(row) === "real" ? "USDT" : "VST";
  let margin: number | null = mode === "amount" ? value : null;
  if (margin === null) {
    const equity = await subscriberEquity(row).catch(() => null);
    if (equity !== null) margin = (equity * value) / 100;
  }
  if (margin === null) return null;
  for (const source of sources) {
    const breach = positionOverLimit(source, margin, LEVERAGE);
    if (breach) return limitRefusal(breach, asset);
  }
  return null;
}

/**
 * Owner 2026-12-06: bots whose trading stands paused for this subscriber because the size went over the position
 * limit — the last such skip in 24 hours that came after the last change of his settings.
 */
async function sizeLimitPause(row: Row): Promise<Array<{ source: string; position: number; limit: number; asset: string; at: string }>> {
  const r = await pool.query(
    `SELECT DISTINCT ON (detail->>'source') detail->>'source' AS source, (detail->>'position')::float AS position,
            (detail->>'limit')::float AS lim, detail->>'asset' AS asset, created_at
       FROM ex_events
      WHERE kind = 'size_limit' AND account_id LIKE $1 AND created_at > now() - interval '24 hours' AND created_at > $2
      ORDER BY detail->>'source', created_at DESC`,
    [`sub-${row.id}-%`, row.updated_at ?? new Date(0)],
  );
  return r.rows.map((x: any) => ({ source: x.source, position: Number(x.position), limit: Number(x.lim), asset: x.asset, at: new Date(x.created_at).toISOString() }));
}

/** Open positions on BOTH accounts (a switched-away account may still be closing trades). */
async function openPositionsAnywhere(id: number): Promise<number> {
  const [vst, real] = await Promise.all([performance(id, "vst"), performance(id, "real")]);
  return vst.openPositions + real.openPositions;
}

async function performance(id: number, account = "vst") {
  if (!(await schemaExists(id, account))) return { trades: [], openPositions: 0 };
  const schema = subscriberSchema(id, account) as string;
  const [closed, open] = await Promise.all([
    pool.query(
      `SELECT p.source_signal_id, p.symbol, p.snapshot, p.updated_at, s.body->>'patternId' AS pattern_id
       FROM ${schema}.vst_positions p LEFT JOIN ${schema}.vst_signals s ON s.source_signal_id = p.source_signal_id
       WHERE p.status = 'closed' ORDER BY p.updated_at DESC LIMIT 2000`,
    ),
    pool.query(`SELECT count(*)::int AS n FROM ${schema}.vst_positions WHERE status IN ('open','closing','unknown')`),
  ]);
  return { trades: closed.rows.map(vstPerformanceRow), openPositions: open.rows[0]?.n ?? 0 };
}

// The table creates itself on first use (no drizzle push needed).
router.use(["/me", "/journal/subscribers"], async (_req, _res, next) => {
  try {
    await ensureSubscribersTable(pool);
    next();
  } catch (error) {
    next(error);
  }
});

// ---------------- subscriber (any signed-in person) ----------------

router.use("/me", requireJournalSession);

router.get("/me/subscription", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  res.json({
    subscription: publicView(row),
    strategies: Object.entries(strategies).map(([id, s]) => ({ id, label: s.label, available: s.available })),
    strategyChoices: strategyChoices(),
    keysConfigured: subscriberKeysConfigured(),
    tradingReadiness: await subscriberTradingReadiness(row),
    telegramBot: await botUsername().catch(() => null),
    positionChoices: { leverage: SUBSCRIBER_LEVERAGE_CHOICES, allocation: ALLOCATION_LIMITS },
    sizeLimitPause: await sizeLimitPause(row).catch(() => []),
    patternSizes: await getPatternSizes(sizeScope(row.id as number)).catch(() => ({})),
  });
});

router.get("/me/strategy-paper", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  res.json(await loadStrategyPaper(pool, { patterns: patternsQuery(req), days: daysQuery(req) }));
});

// The person's trades in the new trading bot, by signal source (owner 2026-11-03).
router.get("/me/results", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  try {
    const { rows } = await pool.query(
      `SELECT source, symbol, side, status, close_reason, pnl, pnl_pct, opened_at, closed_at FROM ex_trades
       WHERE account_id = ANY($1::text[]) AND status IN ('open','closing','closed') ORDER BY coalesce(closed_at, opened_at) DESC NULLS LAST LIMIT 300`,
      [[`sub-${row.id}-vst`, `sub-${row.id}-real`]]);
    res.json({ trades: rows.map((t: any) => ({
      source: t.source, symbol: t.symbol, side: t.side, status: t.status, closeReason: t.close_reason,
      closeText: t.close_reason ? closeReasonText(t.close_reason, t.source) : null,
      pnl: t.pnl === null ? null : Number(t.pnl), pnlPct: t.pnl_pct === null ? null : Number(t.pnl_pct), openedAt: t.opened_at, closedAt: t.closed_at,
    })) });
  } catch {
    res.json({ trades: [] });
  }
});

// Owner 2026-11-06: the subscriber's own positions and history for the subscriber pages (own accounts only).
router.get("/me/trades", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  const scope = req.query.scope === "open" || req.query.scope === "closed" ? req.query.scope : "all";
  const days = Number(req.query.days ?? 90);
  try {
    res.json(await subscriberTrades(row.id, { scope, days: Number.isFinite(days) ? days : 90 }));
  } catch {
    res.status(503).json({ error: { code: "trades_unavailable", message: "Не удалось загрузить сделки" } });
  }
});

// Owner 2026-11-06: the bots' own results (every way to lead the trades, on the bots' real signals and the
// Nihilist backtest) for approved subscribers — read only; no "run" for them. Same reports as the owner's «Боты».
router.get("/me/bot-report/cab", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  const out = await cabReportFor(req.query.days);
  res.status(out.status).json(out.body);
});
router.get("/me/bot-report/nihilist", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  const out = await nihilistReport();
  res.status(out.status).json(out.body);
});

router.get("/me/performance", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  const perf = await performance(row.id, subscriberAccount(row));
  res.json({ ...perf, openPositions: await openPositionsAnywhere(row.id) });
});

router.post("/me/api-key", async (req, res) => {
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  if (!subscriberKeysConfigured()) {
    return refuse(res, 503, "keys_secret_missing", "Хранилище ключей не настроено владельцем");
  }
  if ((await openPositionsAnywhere(row.id)) > 0) {
    return refuse(res, 409, "positions_open", "Есть открытые сделки: ключ можно заменить после их закрытия");
  }
  const apiKey = String(req.body?.apiKey ?? "").trim();
  const apiSecret = String(req.body?.apiSecret ?? "").trim();
  if (!plausibleBingXKey(apiKey) || !plausibleBingXKey(apiSecret)) {
    return refuse(res, 422, "key_format", "Ключ и секрет — это латинские буквы и цифры из BingX");
  }
  // The owner's main bot trades the DEMO (VST) account of BINGX_API_KEY. The
  // same key is fine for REAL, but never for a second bot on that demo account.
  const keyIsOwnerMain = Boolean(process.env.BINGX_API_KEY) && apiKey === process.env.BINGX_API_KEY!.trim();
  // 1) The key must not be able to move money (withdraw / transfers).
  let permissions: number[];
  try {
    permissions = (await readBingXKeyPermissions({ key: apiKey, secret: apiSecret })).permissions;
  } catch (error) {
    const message = error instanceof Error ? error.message : "BingX error";
    await pool.query("UPDATE subscribers SET api_key_error = $2, updated_at = now() WHERE id = $1",
      [row.id, message.slice(0, 300)]);
    return refuse(res, 422, "key_permissions_unverified", `Не удалось проверить права ключа: ${message.slice(0, 200)}`);
  }
  const forbidden = forbiddenPermissions(permissions) as number[];
  if (forbidden.length) {
    await pool.query("UPDATE subscribers SET api_key_error = $2, updated_at = now() WHERE id = $1",
      [row.id, `key_has_money_moving_permissions:${forbidden.join(",")}`]);
    return refuse(res, 422, "key_can_withdraw",
      "У ключа включён вывод или перевод средств. Создайте ключ только с правами «чтение» и «торговля фьючерсами».");
  }
  // 2) Read-only check on the VST demo account with this exact key.
  const api = createBingXLiveApi({
    environment: "vst",
    credentials: () => ({ key: apiKey, secret: apiSecret }),
    writePermission: () => false,
  });
  let balance: unknown = null;
  try {
    balance = await api.getBalance();
  } catch (error) {
    const message = error instanceof Error ? error.message : "BingX error";
    await pool.query("UPDATE subscribers SET api_key_error = $2, updated_at = now() WHERE id = $1",
      [row.id, message.slice(0, 300)]);
    return refuse(res, 422, "key_rejected", `BingX не принял ключ: ${message.slice(0, 200)}`);
  }
  // 3) Read-only check on the REAL account; failure only means REAL is unavailable.
  let balanceReal: string | null = null;
  let realOk = false;
  try { balanceReal = await realAccountBalance(apiKey, apiSecret); realOk = true; } catch {}
  await pool.query(
    `UPDATE subscribers SET api_key_encrypted = $2, api_secret_encrypted = $3, api_key_last4 = $4,
       api_key_verified_at = now(), api_key_error = NULL, key_is_owner_main = $5,
       real_key_verified_at = CASE WHEN $6 THEN now() ELSE NULL END,
       version = version + 1, updated_at = now()
     WHERE id = $1`,
    [row.id, encryptSecret(apiKey), encryptSecret(apiSecret), apiKey.slice(-4), keyIsOwnerMain, realOk],
  );
  const vst = (balance as { balance?: { balance?: string; equity?: string } } | null)?.balance;
  notifyOwner(row, [`Ключ BingX сохранён (••••${apiKey.slice(-4)}).`,
    `Демо-счёт: ключ подходит. Реальный счёт: ${realOk ? "ключ подходит" : "ключ НЕ принят"}.`]);
  await notifySubscriber(row, [
    "✅ Ключ BingX сохранён и проверен.",
    `VST: ключ подходит. REAL: ${realOk ? "ключ подходит" : "ключ не подтверждён"}.`,
  ], req);
  res.json({ verified: true, balanceVst: vst?.balance ?? vst?.equity ?? null, balanceReal, realVerified: realOk });
});

router.delete("/me/api-key", async (req, res) => {
  const row = await subscriberFor(req);
  // Without the key the bot cannot manage open positions (stop, take, close).
  if ((await openPositionsAnywhere(row.id)) > 0) {
    return refuse(res, 409, "positions_open", "Есть открытые сделки: ключ можно удалить после их закрытия");
  }
  await pool.query(
    `UPDATE subscribers SET api_key_encrypted = NULL, api_secret_encrypted = NULL, api_key_last4 = NULL,
       api_key_verified_at = NULL, real_key_verified_at = NULL, key_is_owner_main = false, trading_enabled = false, trading_stopped_at = now(),
       version = version + 1, updated_at = now()
     WHERE id = $1`,
    [row.id],
  );
  notifyOwner(row, ["Ключ BingX удалён. Торговля остановлена."]);
  await notifySubscriber(row, ["🔐 Ключ BingX удалён. Торговля остановлена."], req);
  res.json({ removed: true });
});

/** Choices for the strategy pickers (subscriber cabinet and owner journal). */
function strategyChoices() {
  return {
    strategies: Object.entries(strategies).map(([id, s]) => ({ id, label: s.label })),
    exits: Object.entries(EXIT_CHOICES as Record<string, { label: string }>)
      .map(([id, e]) => ({ id, label: e.label })),
    patterns: (TRADE_PATTERNS as string[]).map((id) => ({
      id, label: (TRADE_PATTERN_LABELS as Record<string, string>)[id] })),
  };
}

type StrategyChoice = { strategy: string; patternExit: string | null; patterns: string[] | null };
function strategyChoiceFrom(body: unknown): StrategyChoice | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const choice = {
    strategy: String(b.strategy ?? ""),
    patternExit: b.strategy === "patterns" ? String(b.patternExit ?? "") : null,
    patterns: b.strategy === "patterns" && Array.isArray(b.patterns) ? b.patterns.map(String) : null,
  };
  try {
    const resolved = resolveTradingStrategy(choice);
    return { strategy: resolved.strategy, patternExit: resolved.patternExit ?? null,
      patterns: resolved.patterns ?? null };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "invalid_strategy" };
  }
}
const STRATEGY_ERRORS: Record<string, string> = {
  unknown_strategy: "Такой стратегии нет",
  pattern_exit_required: "Выберите выход для стратегии «По паттернам»",
  patterns_must_be_1_to_4_of_4: "Выберите от 1 до 4 паттернов",
};

router.post("/me/strategy", async (req, res) => {
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  const choice = strategyChoiceFrom(req.body);
  if ("error" in choice) return refuse(res, 422, choice.error, STRATEGY_ERRORS[choice.error] ?? "Неверная стратегия");
  if (row.trading_enabled) return refuse(res, 409, "trading_running", "Сначала остановите торговлю");
  // Owner 2026-12-11: «По паттернам» — a size per pattern (only the chosen ones), within the CAB position limit.
  const ps = parsePatternSizes((req.body as any)?.patternSizes, choice.patterns ?? []);
  if (!ps.ok) return refuse(res, 422, "pattern_sizes", ps.message);
  if (Object.keys(ps.sizes).length) {
    const needsEquity = Object.values(ps.sizes).some((a) => a?.mode === "percent");
    const equity = needsEquity ? await subscriberEquity(row).catch(() => null) : null;
    const over = patternSizeOverLimit(ps.sizes, equity, LEVERAGE);
    if (over) {
      const asset = subscriberAccount(row) === "real" ? "USDT" : "VST";
      return refuse(res, 422, "size_limit", `${patternLabel(over.pattern)}: ${limitRefusal({ source: "cab", position: over.position, limit: over.limit }, asset)}`);
    }
  }
  await pool.query(
    `UPDATE subscribers SET strategy = $2, pattern_exit = $3, patterns = $4,
       version = version + 1, updated_at = now() WHERE id = $1`,
    [row.id, choice.strategy, choice.patternExit, choice.patterns?.join(",") ?? null]);
  {
    const resolved = subscriberTradingStrategy({ strategy: choice.strategy, pattern_exit: choice.patternExit,
      patterns: choice.patterns?.join(",") ?? null });
    await savePatternSizes(sizeScope(row.id as number), choice.strategy === "patterns" ? ps.sizes : {});
    const sizesText = choice.strategy === "patterns" ? describePatternSizes(ps.sizes) : "";
    notifyOwner(row, [`Стратегия изменена: ${resolved ? describeTradingStrategy(resolved) : choice.strategy}.${sizesText ? ` Размеры: ${sizesText}.` : ""}`]);
    await notifySubscriber(row, [
      `⚙️ Стратегия изменена: ${resolved ? describeTradingStrategy(resolved) : choice.strategy}.`,
      sizesText ? `Размеры: ${sizesText}.` : null,
    ], req);
  }
  res.json({ ...choice, patternSizes: choice.strategy === "patterns" ? ps.sizes : {} });
});

// Telegram of the subscriber (owner 2026-11-03, as CAB): Chat ID from /start in the trading bot's Telegram.
router.post("/me/telegram", async (req, res) => {
  const row = await subscriberFor(req);
  const raw = String(req.body?.chatId ?? "").trim();
  if (raw === "") {
    if (row.telegram_chat_id) {
      const sent = await sendTelegram(row.telegram_chat_id as string, "🔕 Telegram-уведомления кабинета отключены.");
      if (!sent) req.log.warn({ subscriberId: row.id }, "subscriber Telegram unlink notice was not accepted");
    }
    await pool.query("UPDATE subscribers SET telegram_chat_id = NULL, telegram_username = NULL, updated_at = now() WHERE id = $1", [row.id]);
    return res.json({ telegramChatId: null });
  }
  if (!/^-?\d{5,20}$/.test(raw)) return refuse(res, 422, "chat_id", "Chat ID — это число, его присылает бот в ответ на /start");
  const taken = await pool.query("SELECT 1 FROM subscribers WHERE telegram_chat_id = $1 AND id <> $2", [raw, row.id]);
  if (taken.rowCount) return refuse(res, 409, "chat_id_taken", "Этот Telegram уже привязан к другому кабинету");
  const updated = (await pool.query("UPDATE subscribers SET telegram_chat_id = $2, updated_at = now() WHERE id = $1 RETURNING *", [row.id, raw])).rows[0] as Row;
  // A test message proves the bot can write there (the person pressed /start).
  if (!(await sendTelegram(raw, SUB_TEXT.linked(updated)))) {
    await pool.query("UPDATE subscribers SET telegram_chat_id = NULL WHERE id = $1", [row.id]);
    const name = await botUsername();
    return refuse(res, 422, "chat_unreachable", `Бот не может вам написать. Откройте ${name ? `@${name}` : "бота"} в Telegram, нажмите /start и сохраните Chat ID снова`);
  }
  if (updated.trading_enabled) {
    const account = subscriberAccount(updated);
    const sources = String(updated.trade_sources ?? "cab").split(",").filter(Boolean)
      .map((s) => s === "cab" ? "CAB" : s === "btc" ? "Bitcoin MM" : "Нигилист").join(" + ");
    const strategy = subscriberTradingStrategy(updated);
    const sent = await sendTelegram(raw, [
      "📋 Текущее состояние торговли:",
      `Режим: ${account === "real" ? "REAL" : "VST"} · запущена.`,
      `Источники: ${sources || "—"}.`,
      `Стратегия CAB: ${strategy ? describeTradingStrategy(strategy) : "—"}.`,
    ].join("\n"));
    if (!sent) req.log.warn({ subscriberId: row.id }, "subscriber trading status was not accepted by Telegram");
  }
  res.json({ telegramChatId: raw });
});

// How and where each «as the bot» strategy takes profit (owner 2026-12-22).
router.get("/me/exit-rules", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  await subscriberFor(req);
  res.json(await sourceExitRules());
});

// Which signals the person trades (owner 2026-11-03): CAB, Nihilist or both; Nihilist only when the owner opened it.
router.get("/me/sources", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  const [cab, nh, btc] = await Promise.all([getSourceSettings("cab"), getSourceSettings("nihilist"), getSourceSettings("btc")]);
  const m = nihilistStrategy(nh.strategy);
  res.json({ chosen: String(row.trade_sources ?? "cab").split(",").filter(Boolean), available: { cab: cab.subscribers, nihilist: nh.subscribers, btc: btc.subscribers },
    nihilistStrategy: { id: m.id, label: m.label },
    nihilistSettings: await getNihilistSettings(`sub-${row.id}`, nh.strategy),
    nihilistStrategies: nihilistStrategies().map(({ id, label }) => ({ id, label })) });
});
router.post("/me/nihilist-sides", async (req, res) => {
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  if (!validNihilistSettings(req.body)) return refuse(res, 422, "invalid_nihilist_settings", "Выберите стороны и стратегии Нигилиста");
  const key = `sub-${row.id}`;
  const previous = await getNihilistSettings(key);
  const settings = await saveNihilistSideSettings(key, req.body);
  if (previous.sides !== settings.sides || previous.longStrategy !== settings.longStrategy || previous.shortStrategy !== settings.shortStrategy) {
    notifyOwner(row, [`Nihilyst Crypto Trading: ${describeNihilistSettings(settings)}`]);
    await notifySubscriber(row, [`⚙️ Nihilyst Crypto Trading:\n${describeNihilistSettings(settings)}`], req);
  }
  res.json({ settings });
});
router.post("/me/sources", async (req, res) => {
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  const list = Array.isArray(req.body?.sources) ? [...new Set(req.body.sources.map(String))] as string[] : null;
  if (!list || !list.length || list.some((s) => s !== "cab" && s !== "nihilist" && s !== "btc")) return refuse(res, 422, "sources", "Выберите хотя бы один бот");
  const [cab, nh, btc] = await Promise.all([getSourceSettings("cab"), getSourceSettings("nihilist"), getSourceSettings("btc")]);
  if ((list.includes("cab") && !cab.subscribers) || (list.includes("nihilist") && !nh.subscribers) || (list.includes("btc") && !btc.subscribers)) {
    return refuse(res, 403, "source_closed", "Этот бот пока закрыт для подписчиков");
  }
  const value = ["cab", "nihilist", "btc"].filter((s) => list.includes(s)).join(",");
  const overLimit = await sizeLimitRefusal(row, String(row.allocation_mode ?? "percent"), Number(row.allocation_value ?? 1), value.split(","));
  if (overLimit) return refuse(res, 422, "size_limit", overLimit);
  await pool.query("UPDATE subscribers SET trade_sources = $2, version = version + 1, updated_at = now() WHERE id = $1", [row.id, value]);
  const sourceText = value.split(",").map((s) => (s === "cab" ? "CAB" : s === "btc" ? "Bitcoin MM" : "Нигилист")).join(" + ");
  notifyOwner(row, [`Сигналы для торговли: ${sourceText}.`]);
  await notifySubscriber(row, [`📡 Источники сигналов изменены: ${sourceText}.`], req);
  res.json({ chosen: value.split(",") });
});

// Bitcoin Margin Master (owner 2026-11-14): the person's own settings — size, leverage, margin reserve, template.
router.get("/me/btcmm-settings", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberFor(req);
  res.json({ settings: await getBtcMm(`sub-${row.id}`), maxLeverage: BTC_MAX_LEVERAGE,
    families: FAMILIES.map(({ id, label, signalLeverage, maxStopPct }) => ({ id, label, signalLeverage, maxStopPct })) });
});
router.post("/me/btcmm-settings", async (req, res) => {
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  const previous = await getBtcMm(`sub-${row.id}`);
  const out = await saveBtcMm(`sub-${row.id}`, req.body);
  if (!out.ok) return refuse(res, 422, out.code, "Проверьте значения: плечо 1–125, процент 0,1–100, сумма и запас больше 0");
  if (JSON.stringify(previous) !== JSON.stringify(out.settings)) {
    const description = describeBtcMm(out.settings);
    notifyOwner(row, [`Bitcoin Margin Master:\n${description}`]);
    await notifySubscriber(row, [`⚙️ Bitcoin Margin Master:\n${description}`], req);
  }
  res.json({ settings: out.settings });
});

router.post("/me/position-settings", async (req, res) => {
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  if (row.trading_enabled) return refuse(res, 409, "trading_running", "Сначала остановите торговлю");
  // Open positions are managed with the leverage/margin they were opened with.
  if ((await openPositionsAnywhere(row.id)) > 0) {
    return refuse(res, 409, "positions_open", "Дождитесь закрытия открытых сделок, потом меняйте настройки");
  }
  const leverage = Number(req.body?.leverage);
  if (!(SUBSCRIBER_LEVERAGE_CHOICES as number[]).includes(leverage)) {
    return refuse(res, 422, "leverage", "Такого плеча нет в списке");
  }
  let profile: { leverage: number; marginMode: string; allocation: { mode: string; value: number } };
  try {
    profile = normalizePositionProfile({
      leverage,
      marginMode: String(req.body?.marginMode ?? ""),
      allocation: { mode: String(req.body?.allocationMode ?? ""), value: Number(req.body?.allocationValue) },
    });
  } catch {
    return refuse(res, 422, "position_settings", "Проверьте значения: процент от 0.1 до 100, сумма от 1");
  }
  const overLimit = await sizeLimitRefusal(row, profile.allocation.mode, profile.allocation.value,
    String(row.trade_sources ?? "cab").split(",").filter(Boolean));
  if (overLimit) return refuse(res, 422, "size_limit", overLimit);
  await pool.query(
    `UPDATE subscribers SET allocation_mode = $2, allocation_value = $3, leverage = $4, margin_mode = $5,
       version = version + 1, updated_at = now() WHERE id = $1`,
    [row.id, profile.allocation.mode, String(profile.allocation.value), profile.leverage, profile.marginMode],
  );
  notifyOwner(row, [`Размер сделки изменён: ${sizeText({ ...row, allocation_mode: profile.allocation.mode,
    allocation_value: profile.allocation.value, leverage: profile.leverage, margin_mode: profile.marginMode } as Row)}.`]);
  await notifySubscriber(row, [`⚙️ Настройки позиции изменены: ${sizeText({ ...row, allocation_mode: profile.allocation.mode,
    allocation_value: profile.allocation.value, leverage: profile.leverage, margin_mode: profile.marginMode } as Row)}.`], req);
  res.json({
    positionSettings: {
      allocationMode: profile.allocation.mode, allocationValue: profile.allocation.value,
      leverage: profile.leverage, marginMode: profile.marginMode,
    },
  });
});

// Account: "vst" (demo) or "real". Switch only when stopped and flat.
router.post("/me/account", async (req, res) => {
  const row = await subscriberFor(req);
  if (row.status !== "approved") return refuse(res, 403, "not_approved", "Заявка ещё не одобрена");
  const account = String(req.body?.account ?? "");
  if (account !== "vst" && account !== "real") return refuse(res, 422, "account", "Такого счёта нет");
  if (account === subscriberAccount(row)) return res.json({ account });
  // Open trades on the old account are not a blocker: the bot keeps managing
  // them there (stops, takes, CAB closes) until they are closed.
  if (row.trading_enabled) return refuse(res, 409, "trading_running", "Сначала нажмите «Стоп»");
  let realVerified = Boolean(row.real_key_verified_at);
  if (account === "real") {
    if (!row.real_allowed) return refuse(res, 403, "real_not_allowed", "Владелец не разрешил реальный счёт");
    if (req.body?.confirm !== true) return refuse(res, 422, "confirm", "Подтвердите торговлю на реальные деньги");
    // Without a key yet the account is just chosen; the key is checked on the
    // real account when it is saved, and "Старт" requires that check.
    if (row.api_key_encrypted && row.api_secret_encrypted) try {
      await realAccountBalance(decryptSecret(row.api_key_encrypted as string), decryptSecret(row.api_secret_encrypted as string));
      realVerified = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "BingX error";
      return refuse(res, 422, "real_key_rejected", `Реальный счёт BingX не принял ключ: ${message.slice(0, 200)}`);
    }
  }
  await pool.query(
    `UPDATE subscribers SET trading_account = $2,
       real_key_verified_at = CASE WHEN $3 THEN COALESCE(real_key_verified_at, now()) ELSE real_key_verified_at END,
       version = version + 1, updated_at = now() WHERE id = $1`,
    [row.id, account, realVerified]);
  notifyOwner(row, [`Счёт переключён: ${ACCOUNT_NAME(subscriberAccount(row))} → ${ACCOUNT_NAME(account)}.`,
    "Торговля начнётся после «Старт»."]);
  await notifySubscriber(row, [
    `💳 Счёт переключён: ${ACCOUNT_NAME(subscriberAccount(row))} → ${ACCOUNT_NAME(account)}.`,
    "Торговля начнётся после нажатия «Старт».",
  ], req);
  res.json({ account });
});

router.post("/me/trading", async (req, res) => {
  const row = await subscriberFor(req);
  const enable = req.body?.enabled === true;
  if (enable) {
    const readiness = await subscriberTradingReadiness(row);
    const blockers = readiness.checks.filter((check) => check.blocking && !check.ready);
    if (blockers.length) {
      res.status(409).json({
        error: {
          code: "trading_not_ready",
          message: blockers.map((check) => `${check.label}: ${check.detail}`).join("\n"),
        },
      });
      return;
    }
    await pool.query(
      "UPDATE subscribers SET trading_enabled = true, trading_started_at = now(), updated_at = now() WHERE id = $1",
      [row.id],
    );
    if (!row.trading_enabled) {
      const account = subscriberAccount(row);
      const sources = String(row.trade_sources ?? "cab").split(",").filter(Boolean)
        .map((s) => s === "cab" ? "CAB" : s === "btc" ? "Bitcoin MM" : "Нигилист").join(" + ");
      const strategy = subscriberTradingStrategy(row);
      await notifySubscriber(row, [
        `▶️ Торговля запущена · ${account === "real" ? "REAL" : "VST"}.`,
        `Источники: ${sources || "—"}.`,
        ...(String(row.trade_sources ?? "cab").split(",").includes("cab")
          ? [`Стратегия CAB: ${strategy ? describeTradingStrategy(strategy) : "—"}.`]
          : []),
        "Бот подключит счёт в течение ~20 секунд и будет присылать уведомления об открытии, переносе стопа, частичном закрытии и закрытии новых сделок.",
      ], req);
    }
  } else {
    const account = subscriberAccount(row);
    // Announced here (always, at once); the worker sees this state and does not repeat it.
    await pool.query(
      `UPDATE subscribers SET trading_enabled = false, trading_stopped_at = now(), updated_at = now(),
         trading_notice = $2 WHERE id = $1`,
      [row.id, `${account}:off`],
    );
    if (row.trading_enabled) {
      const open = await openPositionsAnywhere(row.id);
      notifyOwner(row, [`BingX ${account === "real" ? "REAL" : "VST"} · Нажат «Стоп»: торговля на ${account === "real" ? "РЕАЛЬНОМ счёте" : "демо-счёте"} остановлена.`,
        open ? `Новые сделки не открываются; открытые (${open}) бот доведёт до закрытия.` : "Открытых сделок нет."]);
      const delivered = await notifySubscriber(row, [
        `⏹ Торговля остановлена · ${account === "real" ? "REAL" : "VST"}.`,
        open ? `Новые сделки не открываются; открытые позиции (${open}) бот продолжит сопровождать.` : "Открытых позиций нет.",
      ], req);
      if (delivered) {
        await pool.query("UPDATE subscribers SET trading_notice = $2 WHERE id = $1", [row.id, `${account}:off:complete`]);
      }
    }
  }
  res.json({ tradingEnabled: enable });
});

// ---------------- owner ----------------

// The owner's own strategy (owner 2026-10-28). Applies to the owner's bot's
// NEW entries within ~15 s; open positions keep the strategy they opened with.
router.get("/journal/trading-strategy", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const current = await loadOwnerStrategy(pool);
  res.json({
    strategy: current.strategy, patternExit: current.patternExit ?? null,
    patterns: current.patterns ?? [], strategyText: describeTradingStrategy(current),
    updatedAt: current.updatedAt, choices: strategyChoices(),
    patternSizes: await getPatternSizes("owner").catch(() => ({})),
  });
});

// Background PAPER per strategy (% to the deposit), same for owner and subscribers.
function daysQuery(req: Request): number | null {
  const days = Number(req.query.days);
  return [7, 30, 90].includes(days) ? days : null;
}
function patternsQuery(req: Request): string[] {
  const raw = typeof req.query.patterns === "string" ? req.query.patterns : "";
  return raw.split(",").map((p) => p.trim()).filter((p) => (TRADE_PATTERNS as string[]).includes(p)).slice(0, 3);
}
router.get("/journal/strategy-paper", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await loadStrategyPaper(pool, { patterns: patternsQuery(req), days: daysQuery(req) }));
});

router.post("/journal/trading-strategy", requireJournalSession, requireJournalOwner, async (req, res) => {
  const choice = strategyChoiceFrom(req.body);
  if ("error" in choice) return refuse(res, 422, choice.error, STRATEGY_ERRORS[choice.error] ?? "Неверная стратегия");
  // Owner 2026-12-11: «По паттернам» — a size per pattern (only the chosen ones), within the CAB position limit.
  const ps = parsePatternSizes((req.body as any)?.patternSizes, choice.patterns ?? []);
  if (!ps.ok) return refuse(res, 422, "pattern_sizes", ps.message);
  if (Object.keys(ps.sizes).length) {
    const { equity, asset } = await ownerBotEquity("cab");
    const over = patternSizeOverLimit(ps.sizes, equity, LEVERAGE);
    if (over) return refuse(res, 422, "size_limit", `${patternLabel(over.pattern)}: ${limitRefusal({ source: "cab", position: over.position, limit: over.limit }, asset)}`);
  }
  const saved = await saveOwnerStrategy(pool, choice);
  const sizes = choice.strategy === "patterns" ? ps.sizes : {};
  await savePatternSizes("owner", sizes);
  const sizesText = describePatternSizes(sizes);
  // Owner 2026-12-08: the CAB strategy of her own cabinet is confirmed in her Telegram like every other cabinet change.
  await telegramSender(`Кабинет владельца · Crypto Alts Bullet\nСтратегия: ${describeTradingStrategy(saved)}${sizesText ? `\nРазмеры: ${sizesText}` : ""}`)
    .catch(() => req.log.warn("owner cabinet notice failed"));
  res.json({ strategy: saved.strategy, patternExit: saved.patternExit ?? null,
    patterns: saved.patterns ?? [], strategyText: describeTradingStrategy(saved), patternSizes: sizes });
});

// Owner: allow / forbid the REAL account for a person. Forbidding stops new
// entries at once; open REAL positions keep being managed until closed.
router.post("/journal/subscribers/:id/real", requireJournalSession, requireJournalOwner, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) return refuse(res, 422, "invalid_id", "Неверный подписчик");
  const allowed = req.body?.allowed === true;
  const result = await pool.query(
    `UPDATE subscribers SET real_allowed = $2,
       trading_enabled = CASE WHEN $2 = false AND trading_account = 'real' THEN false ELSE trading_enabled END,
       updated_at = now() WHERE id = $1 RETURNING *`,
    [id, allowed]);
  if (!result.rowCount) return refuse(res, 404, "not_found", "Подписчик не найден");
  notifyOwner(result.rows[0] as Row, [allowed ? "Владелец разрешил реальный счёт."
    : "Владелец закрыл реальный счёт: новые реальные сделки не открываются, открытые доводятся до закрытия."]);
  await notifySubscriber(result.rows[0] as Row, [allowed
    ? "✅ Владелец разрешил торговлю на REAL-счёте."
    : "⛔ Владелец отключил новые входы на REAL-счёте. Открытые позиции продолжают сопровождаться."], req);
  res.json({ subscriber: publicView(result.rows[0] as Row) });
});

/**
 * Owner 2026-12-21: the admin sees each subscriber's current balance on BingX (his own key, read only) and, on his
 * profile, the money that came into / left the futures account. Read at most once a minute per person; the dev
 * environment asks BingX nothing.
 */
type SubBalance = { account: "vst" | "real"; asset: string; equity: number | null; available: number | null; at: string; error: string | null };
const balanceCache = new Map<number, { at: number; value: SubBalance }>();
// Fund flow is 13 requests (7-day windows over 90 days): read at most once in 10 minutes per person and account.
const transferCache = new Map<string, { at: number; rows: Array<{ time: number; amount: number; asset: string }> }>();
function subscriberClient(row: Row) {
  const env = subscriberAccount(row) === "real" ? "real" : "vst";
  return { env, ex: createBingX({ env, key: decryptSecret(row.api_key_encrypted as string), secret: decryptSecret(row.api_secret_encrypted as string) }) } as const;
}
async function subscriberBalance(row: Row): Promise<SubBalance | null> {
  if (row.status !== "approved" || !row.api_key_encrypted || !row.api_secret_encrypted) return null;
  const account = subscriberAccount(row) === "real" ? "real" : "vst";
  const asset = account === "real" ? "USDT" : "VST";
  const hit = balanceCache.get(row.id as number);
  if (hit && hit.value.account === account && Date.now() - hit.at < 60_000) return hit.value;
  let value: SubBalance;
  if (!productionTrading()) value = { account, asset, equity: null, available: null, at: new Date().toISOString(), error: "в dev биржа не запрашивается" };
  else {
    try {
      const b = await Promise.race([
        subscriberClient(row).ex.balance(),
        new Promise<never>((_r, rej) => setTimeout(() => rej(new Error("BingX не ответил за 8 с")), 8000)),
      ]);
      value = { account, asset, equity: Number.isFinite(b.equity) ? b.equity : null, available: Number.isFinite(b.available) ? b.available : null, at: new Date().toISOString(), error: null };
    } catch (e) {
      value = { account, asset, equity: hit?.value.equity ?? null, available: hit?.value.available ?? null, at: hit?.value.at ?? new Date().toISOString(), error: e instanceof Error ? e.message.slice(0, 160) : "не удалось прочитать" };
    }
  }
  balanceCache.set(row.id as number, { at: Date.now(), value });
  return value;
}

router.get("/journal/subscribers", requireJournalSession, requireJournalOwner, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const { rows } = await pool.query("SELECT * FROM subscribers ORDER BY status = 'pending' DESC, requested_at DESC");
  const balances = new Map<number, SubBalance | null>(await Promise.all((rows as Row[]).map(async (r) => [r.id as number, await subscriberBalance(r).catch(() => null)] as const)));
  // Results of the new trading bot per person and signal source (owner 2026-11-03).
  const ex = await executorStatsByAccount();
  const list = (rows as Row[]).map((row) => {
    const sv = ex.get(`sub-${row.id}-vst`);
    const sr = ex.get(`sub-${row.id}-real`);
    const add = (src: StatSrc): SrcStat => ({
      closed: (sv?.[src].closed ?? 0) + (sr?.[src].closed ?? 0),
      pnl: Number(((sv?.[src].pnl ?? 0) + (sr?.[src].pnl ?? 0)).toFixed(4)),
    });
    const bySource = { cab: add("cab"), nihilist: add("nihilist"), btc: add("btc") };
    const stats = {
      closed: bySource.cab.closed + bySource.nihilist.closed + bySource.btc.closed,
      netUsdt: Number((bySource.cab.pnl + bySource.nihilist.pnl + bySource.btc.pnl).toFixed(4)),
      openPositions: (sv?.open ?? 0) + (sr?.open ?? 0),
      bySource,
    };
    return { ...publicView(row), stats, balance: balances.get(row.id as number) ?? null };
  });
  res.json({ subscribers: list, keysConfigured: subscriberKeysConfigured() });
});

async function subscriberRow(id: unknown): Promise<Row | null> {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  return ((await pool.query("SELECT * FROM subscribers WHERE id = $1", [n])).rows[0] as Row | undefined) ?? null;
}
// The subscriber's profile for the admin: balance, deposits / withdrawals (90 days), all his trades.
router.get("/journal/subscribers/:id/profile", requireJournalSession, requireJournalOwner, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = await subscriberRow(req.params.id);
  if (!row) return refuse(res, 404, "not_found", "Подписчик не найден");
  const days = Number(req.query.days ?? 3650);
  const [balance, trades] = await Promise.all([
    subscriberBalance(row).catch(() => null),
    subscriberTrades(row.id as number, { scope: "all", days: Number.isFinite(days) ? days : 3650 }).catch(() => null),
  ]);
  let transfers: { from: string; rows: Array<{ time: number; amount: number; asset: string }>; error: string | null } | null = null;
  if (row.status === "approved" && row.api_key_encrypted && row.api_secret_encrypted) {
    const to = Date.now(), from = to - 90 * 86_400_000;
    if (!productionTrading()) transfers = { from: new Date(from).toISOString(), rows: [], error: "в dev биржа не запрашивается" };
    else {
      try {
        const key = `${row.id}:${subscriberAccount(row)}`;
        const hit = transferCache.get(key);
        const rowsIn = hit && to - hit.at < 600_000 ? hit.rows
          : (await subscriberClient(row).ex.income("TRANSFER", from, to)).map(({ time, amount, asset }) => ({ time, amount, asset }));
        if (!hit || to - hit.at >= 600_000) transferCache.set(key, { at: to, rows: rowsIn });
        transfers = { from: new Date(from).toISOString(), rows: rowsIn, error: null };
      } catch (e) {
        transfers = { from: new Date(from).toISOString(), rows: [], error: e instanceof Error ? e.message.slice(0, 160) : "не удалось прочитать" };
      }
    }
  }
  // Owner 2026-12-22: which strategy the subscriber trades, per bot.
  const chosen = String(row.trade_sources ?? "cab").split(",").filter(Boolean);
  const nhSrc = await getSourceSettings("nihilist").catch(() => null);
  const cabStrategy = subscriberTradingStrategy(row);
  const sizes = cabStrategy?.strategy === "patterns" ? describePatternSizes(await getPatternSizes(sizeScope(row.id as number)).catch(() => ({}))) : "";
  const strategies = {
    size: sizeText(row),
    cab: chosen.includes("cab") ? `${cabStrategy ? describeTradingStrategy(cabStrategy) : "—"}${sizes ? `\nРазмеры по паттернам: ${sizes}` : ""}${subscriberAccount(row) === "real" ? "\nНа реальном счёте: 50% на +10%, остальное по цифрам CAB" : ""}` : null,
    nihilist: chosen.includes("nihilist") && nhSrc ? describeNihilistSettings(await getNihilistSettings(`sub-${row.id}`, nhSrc.strategy)) : null,
    btc: chosen.includes("btc") ? describeBtcMm(await getBtcMm(`sub-${row.id}`)) : null,
  };
  res.json({ subscriber: publicView(row), strategies, balance, transfers, trades: trades?.trades ?? null, tradesError: trades ? null : "Не удалось загрузить сделки" });
});

router.post("/journal/subscribers/:id/sources", requireJournalSession, requireJournalOwner, async (req, res) => {
  const params = SetSubscriberSourcesParams.safeParse(req.params);
  if (!params.success) return refuse(res, 400, "invalid_subscriber_id", "Неверный идентификатор подписчика");
  const body = SetSubscriberSourcesBody.safeParse(req.body);
  if (!body.success) return refuse(res, 400, "invalid_sources", "Выберите хотя бы один бот: Crypto Alts Bullet, Nihilyst Crypto Trading, Bitcoin Margin Master");
  if (new Set(body.data.sources).size !== body.data.sources.length) {
    return refuse(res, 400, "duplicate_sources", "Каждый бот можно выбрать только один раз");
  }

  const sources = (["cab", "nihilist", "btc"] as const).filter((source) => body.data.sources.includes(source));
  const value = sources.join(",");
  const updated = await pool.query(
    `UPDATE subscribers SET trade_sources = $2, version = version + 1, updated_at = now()
     WHERE id = $1 AND status IN ('pending', 'approved')
     RETURNING *`,
    [params.data.id, value],
  );
  if (!updated.rowCount) {
    const existing = await pool.query("SELECT id FROM subscribers WHERE id = $1", [params.data.id]);
    if (!existing.rowCount) return refuse(res, 404, "not_found", "Подписчик не найден");
    return refuse(res, 409, "subscription_not_editable", "Доступ можно менять только для новой заявки или одобренной подписки");
  }

  const row = updated.rows[0] as Row;
  const sourceText = String(row.trade_sources).split(",").filter(Boolean)
    .map((s) => s === "cab" ? "CAB" : s === "btc" ? "Bitcoin MM" : "Нигилист").join(" + ");
  await notifySubscriber(row as Row, [`📡 Владелец обновил доступные источники торговли: ${sourceText || "нет"}.`], req);
  res.json(SetSubscriberSourcesResponse.parse({
    id: Number(row.id),
    tradeSources: String(row.trade_sources).split(",").filter(Boolean),
  }));
});

router.post("/journal/subscribers/:id/decision", requireJournalSession, requireJournalOwner, async (req, res) => {
  const id = Number(req.params.id);
  // Owner 2026-11-09: approval for a term — a date from the calendar (to the end of that day, Samara time) or N months.
  const untilRaw = typeof req.body?.until === "string" ? req.body.until : "";
  const months = Number(req.body?.months);
  let term: Term = {};
  if (untilRaw) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(untilRaw)) return refuse(res, 422, "invalid_until", "Неверная дата");
    const until = new Date(`${untilRaw}T23:59:59+04:00`);
    if (!(until.getTime() > Date.now())) return refuse(res, 422, "until_in_past", "Дата окончания должна быть в будущем");
    term = { until };
  } else if (Number.isInteger(months) && months > 0 && months <= 24) term = { months };
  // "extend" = approve again: one more month (owner 2026-11-03, as CAB). The subscriber is told in Telegram.
  const raw = String(req.body?.decision ?? "");
  const decision = (raw === "extend" ? "approve" : raw) as Decision;
  if (!Number.isSafeInteger(id) || !["approve", "reject", "block", "unblock"].includes(decision)) return refuse(res, 422, "invalid_decision", "Неверное решение");
  const out = await decide(id, decision, String(getAuth(req).userId ?? "owner"), term);
  if (!out) return refuse(res, 404, "not_found", "Подписчик не найден");
  res.json({ subscriber: publicView(out.row as Row) });
});

export default router;
