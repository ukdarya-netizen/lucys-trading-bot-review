/** The subscriber's own cabinet: subscription, key, strategy, sources, sizes, account, trading on/off. */
import { Router, type IRouter } from "express";
import { pool } from "@workspace/db";
import { botUsername, send as sendTelegram, TEXT as SUB_TEXT } from "../lib/subscriber-bot";
import { getSourceSettings } from "../executor/store";
import { LEVERAGE } from "../executor/accounts";
import { limitRefusal } from "../executor/size-limits";
import { describePatternSizes, getPatternSizes, parsePatternSizes, patternLabel, patternSizeOverLimit, savePatternSizes, sizeScope } from "../executor/pattern-sizes";
import { createBingX } from "../executor/bingx";
import { sourceExitRules } from "../executor/exit-rules";
import { BTC_MAX_LEVERAGE, FAMILIES, describeBtcMm, getBtcMm, saveBtcMm } from "../executor/btcmm";
import { subscriberTrades } from "../lib/subscriber-trades";
import { cabReportFor, nihilistReport } from "./executor";
import { nihilistStrategies, nihilistStrategy } from "../executor/plan";
import { describeNihilistSettings, getNihilistSettings, saveNihilistSideSettings, validNihilistSettings } from "../executor/nihilist-settings";
import { requireJournalSession } from "../middlewares/journalAccess";
import { decryptSecret, encryptSecret, forbiddenPermissions, plausibleBingXKey, readBingXKeyPermissions, subscriberKeysConfigured } from "../lib/subscriber-keys";
import { ALLOCATION_LIMITS, SUBSCRIBER_LEVERAGE_CHOICES, ensureSubscribersTable, normalizePositionProfile, subscriberAccount, subscriberTradingStrategy } from "../lib/subscribers";
import { describeTradingStrategy } from "../lib/trading-strategy";

import { ACCOUNT_NAME, type Row, STRATEGY_ERRORS, notifyOwner, notifySubscriber, openPositionsAnywhere, publicView, realAccountBalance, refuse, sizeLimitPause, sizeLimitRefusal, sizeText, strategies, strategyChoiceFrom, strategyChoices, subscriberEquity, subscriberFor, subscriberTradingReadiness } from "../lib/subscriber-cabinet";
const router: IRouter = Router();

// The table creates itself on first use (no drizzle push needed).
router.use("/me", async (_req, _res, next) => {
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
  let balanceVst: number | null = null;
  try {
    balanceVst = (await createBingX({ env: "vst", key: apiKey, secret: apiSecret }).balance()).equity;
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
  notifyOwner(row, [`Ключ BingX сохранён (••••${apiKey.slice(-4)}).`,
    `Демо-счёт: ключ подходит. Реальный счёт: ${realOk ? "ключ подходит" : "ключ НЕ принят"}.`]);
  await notifySubscriber(row, [
    "✅ Ключ BingX сохранён и проверен.",
    `VST: ключ подходит. REAL: ${realOk ? "ключ подходит" : "ключ не подтверждён"}.`,
  ], req);
  res.json({ verified: true, balanceVst: balanceVst === null ? null : String(balanceVst), balanceReal, realVerified: realOk });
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


export default router;
