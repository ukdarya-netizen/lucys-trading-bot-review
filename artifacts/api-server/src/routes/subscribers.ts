/** The owner's subscriber pages: the list with balances, a profile, decisions, REAL access, sources; her own CAB strategy. */
import { getAuth } from "@clerk/express";
import { Router, type IRouter } from "express";
import { pool } from "@workspace/db";
import { SetSubscriberSourcesBody, SetSubscriberSourcesParams, SetSubscriberSourcesResponse } from "@workspace/api-zod";
import { decide, type Decision, type Term } from "../lib/subscriber-bot";
import { getSourceSettings } from "../executor/store";
import { productionTrading } from "../executor/trading-controls";
import { telegramSender } from "../executor/telegram";
import { LEVERAGE } from "../executor/accounts";
import { limitRefusal } from "../executor/size-limits";
import { describePatternSizes, getPatternSizes, parsePatternSizes, patternLabel, patternSizeOverLimit, savePatternSizes, sizeScope } from "../executor/pattern-sizes";
import { ownerBotEquity } from "../executor/status";
import { createBingX } from "../executor/bingx";
import { describeBtcMm, getBtcMm } from "../executor/btcmm";
import { subscriberTrades } from "../lib/subscriber-trades";
import { describeNihilistSettings, getNihilistSettings } from "../executor/nihilist-settings";
import { requireJournalOwner, requireJournalSession } from "../middlewares/journalAccess";
import { decryptSecret, subscriberKeysConfigured } from "../lib/subscriber-keys";
import { ensureSubscribersTable, subscriberAccount, subscriberTradingStrategy } from "../lib/subscribers";
import { describeTradingStrategy } from "../lib/trading-strategy";
import { loadOwnerStrategy, saveOwnerStrategy } from "../lib/owner-strategy";

import { type Row, STRATEGY_ERRORS, type SrcStat, type StatSrc, executorStatsByAccount, notifyOwner, notifySubscriber, publicView, refuse, sizeText, strategyChoiceFrom, strategyChoices } from "../lib/subscriber-cabinet";
const router: IRouter = Router();

// The table creates itself on first use (no drizzle push needed).
router.use("/journal/subscribers", async (_req, _res, next) => {
  try {
    await ensureSubscribersTable(pool);
    next();
  } catch (error) {
    next(error);
  }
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
