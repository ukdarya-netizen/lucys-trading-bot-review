/**
 * Shared by the subscriber cabinet (/me) and the owner's subscriber pages: the subscriber row and its public
 * view, readiness to trade, Telegram notices, balances and size limits, open trades.
 */
import { clerkClient, getAuth } from "@clerk/express";
import { type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { announceRequest, isOwnerRow, send as sendTelegram } from "./subscriber-bot";
import { getSourceSettings } from "../executor/store";
import { getTradingControl, productionTrading } from "../executor/trading-controls";
import { LEVERAGE } from "../executor/accounts";
import { limitRefusal, positionOverLimit } from "../executor/size-limits";
import { createBingX } from "../executor/bingx";
import { decryptSecret, subscriberKeysConfigured } from "./subscriber-keys";
import { SUBSCRIBER_STRATEGIES, subscriberAccount, subscriberTelegramLabel, subscriberTradingStrategy } from "./subscribers";
import { postTelegramMessage, redactTelegramError, validateTelegramCredentials } from "./telegram-client";
import { EXIT_CHOICES, TRADE_PATTERNS, TRADE_PATTERN_LABELS, describeTradingStrategy, resolveTradingStrategy } from "./trading-strategy";

export type SrcStat = { closed: number; pnl: number };
export type StatSrc = "cab" | "nihilist" | "btc";
export async function executorStatsByAccount(): Promise<Map<string, Record<StatSrc, SrcStat> & { open: number }>> {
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

/**
 * Subscribers (owner's family first):
 *  - any signed-in person gets a pending request on first visit;
 *  - the owner approves / rejects / blocks in the journal;
 *  - an approved subscriber saves a BingX key (verified with a read-only
 *    VST balance request, then stored encrypted), picks a strategy and
 *    starts/stops trading. Phase 1: BingX VST demo only.
 * Keys are never returned by any endpoint.
 */

export type Row = Record<string, unknown> & { id: number; status: string };
export const strategies = SUBSCRIBER_STRATEGIES as Record<string, { label: string; available: boolean }>;

export function publicView(row: Row) {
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

export async function subscriberTradingReadiness(row: Row) {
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

export async function subscriberFor(req: Request): Promise<Row> {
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
export const ACCOUNT_NAME = (account: string) => (account === "real" ? "РЕАЛЬНЫЙ счёт" : "демо-счёт VST");
export function notifyOwner(row: Row, lines: (string | null | undefined | false)[]) {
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
export async function notifySubscriber(row: Row, lines: (string | null | undefined | false)[], req: Request): Promise<boolean> {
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
export function sizeText(row: Row) {
  const unit = subscriberAccount(row) === "real" ? "USDT" : "VST";
  const size = row.allocation_mode === "amount" ? `${Number(row.allocation_value)} ${unit}` : `${Number(row.allocation_value)}% от баланса`;
  return `${size} · ${row.margin_mode === "CROSSED" ? "кросс" : "изолированная"} · ${Number(row.leverage)}x`;
}

export function refuse(res: Response, status: number, code: string, message: string) {
  res.status(status).json({ error: { code, message } });
}

/** Read-only balance check of a key on the REAL BingX account (USDT); throws when BingX refuses the key. */
export async function realAccountBalance(key: string, secret: string): Promise<string | null> {
  const { equity } = await createBingX({ env: "real", key, secret }).balance();
  return Number.isFinite(equity) ? String(equity) : null;
}

/** Equity of the subscriber's current account (VST or REAL) with his own key; null when it cannot be read. */
export async function subscriberEquity(row: Row): Promise<number | null> {
  if (!row.api_key_encrypted || !row.api_secret_encrypted) return null;
  const key = decryptSecret(row.api_key_encrypted as string);
  const secret = decryptSecret(row.api_secret_encrypted as string);
  const { equity } = await createBingX({ env: subscriberAccount(row), key, secret }).balance();
  return Number.isFinite(equity) ? equity : null;
}

/**
 * Owner 2026-12-06: the position limit of every chosen bot (CAB 5 000, Nihilist 10 000; margin × 10x). An amount is
 * checked as is, a percentage with the balance BingX gives now (unreadable — the entry checks it at every signal).
 * Returns the warning, or null when the size is within the limits.
 */
export async function sizeLimitRefusal(row: Row, mode: string, value: number, sources: string[]): Promise<string | null> {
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
export async function sizeLimitPause(row: Row): Promise<Array<{ source: string; position: number; limit: number; asset: string; at: string }>> {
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

/**
 * Open positions of the person in the executor on BOTH accounts (a switched-away account may still be
 * closing trades). Before 2026-12-25 this read the old bot's per-subscriber schemas, which the executor
 * never writes, so the key / account guards always saw 0.
 */
export async function openPositionsAnywhere(id: number): Promise<number> {
  const r = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ex_trades
     WHERE account_id = ANY($1::text[]) AND status IN ('open','closing','opening','unknown')`,
    [[`sub-${id}-vst`, `sub-${id}-real`]]);
  return r.rows[0]?.n ?? 0;
}


export function strategyChoices() {
  return {
    strategies: Object.entries(strategies).map(([id, s]) => ({ id, label: s.label })),
    exits: Object.entries(EXIT_CHOICES).map(([id, e]) => ({ id, label: e.label })),
    patterns: TRADE_PATTERNS.map((id) => ({ id, label: TRADE_PATTERN_LABELS[id] })),
  };
}

type StrategyChoice = { strategy: string; patternExit: string | null; patterns: string[] | null };
export function strategyChoiceFrom(body: unknown): StrategyChoice | { error: string } {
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
export const STRATEGY_ERRORS: Record<string, string> = {
  unknown_strategy: "Такой стратегии нет",
  pattern_exit_required: "Выберите выход для стратегии «По паттернам»",
  patterns_must_be_1_to_4_of_4: "Выберите от 1 до 4 паттернов",
};

