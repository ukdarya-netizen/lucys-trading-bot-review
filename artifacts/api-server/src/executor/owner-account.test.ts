import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { pool } from "@workspace/db";
import { loadAccounts } from "./accounts";
import { listSignals, saveOwnerAccount, type KeyCheck } from "./owner-account";
import { ensureExecutorTables, inboxPut } from "./store";

const KEY = "A".repeat(32), SECRET = "B".repeat(40);
const okCheck: KeyCheck = async () => ({ ok: true, equity: 500 });

beforeEach(async () => {
  process.env.SUBSCRIBER_KEYS_SECRET = "x".repeat(40);
  delete process.env.BINGX_API_KEY; delete process.env.BINGX_API_SECRET; delete process.env.EXECUTOR_OWNER_VST;
  process.env.EXECUTOR_SUBSCRIBERS = "0";
  await ensureExecutorTables();
  await pool.query("DELETE FROM ex_owner_account");
  await pool.query("DELETE FROM ex_source_settings WHERE source LIKE '\\_\\_owner\\_account\\_%'");
  await pool.query("DELETE FROM ex_trades WHERE account_id LIKE 'owner-%'");
});

test("owner account: each bot gets its own account; PAPER needs no key; REAL needs a confirmation", async () => {
  assert.deepEqual(await loadAccounts(), []); // nothing chosen, no key in Secrets: no account (as «Счетов нет»)
  assert.equal((await saveOwnerAccount({ mode: "paper" }, okCheck)).ok, false); // an account is always chosen for a bot
  let r = await saveOwnerAccount({ source: "cab", mode: "paper" }, okCheck);
  assert.ok(r.ok);
  let acc = await loadAccounts();
  assert.equal(acc[0]?.id, "owner-paper");
  assert.equal(acc[0]?.paper, true);
  assert.deepEqual([...acc[0]!.sources], ["cab"]);

  assert.ok((await saveOwnerAccount({ source: "nihilist", mode: "paper" }, okCheck)).ok);
  r = await saveOwnerAccount({ source: "nihilist", mode: "real", apiKey: KEY, apiSecret: SECRET }, okCheck);
  assert.ok(!r.ok && r.status === 400); // REAL without the confirmation
  r = await saveOwnerAccount({ source: "nihilist", mode: "vst", apiKey: KEY, apiSecret: SECRET }, okCheck);
  assert.ok(r.ok && r.info.keyLast4 === "AAAA");
  acc = await loadAccounts();
  const vst = acc.find((a) => a.id === "owner-vst");
  assert.equal(vst?.key, KEY);
  assert.ok(vst?.sources.has("nihilist"));
  assert.ok(acc.find((a) => a.id === "owner-paper")?.sources.has("cab")); // CAB stays on PAPER
  const stored = (await pool.query("SELECT api_key_encrypted FROM ex_owner_account")).rows[0].api_key_encrypted as string;
  assert.ok(!stored.includes(KEY)); // encrypted at rest
});

test("owner account: a refused key is not saved and the account does not change", async () => {
  const bad: KeyCheck = async () => ({ ok: false, message: "BingX не принял ключ" });
  const r = await saveOwnerAccount({ source: "cab", mode: "vst", apiKey: KEY, apiSecret: SECRET }, bad);
  assert.ok(!r.ok && r.status === 422);
  assert.deepEqual(await loadAccounts(), []);
  const row = (await pool.query("SELECT api_key_encrypted, error FROM ex_owner_account")).rows[0];
  assert.equal(row?.api_key_encrypted ?? null, null);
  assert.equal(row?.error, "BingX не принял ключ");
});

test("signals list: every received signal with what each account did (or nothing when there was no account)", async () => {
  await pool.query("DELETE FROM ex_inbox WHERE source_signal_id IN ('cab-signal-990002', 'nh-signal-990003')");
  await inboxPut("signal", "cab-signal-990002", "cab-signal-990002", { sourceSignalId: "cab-signal-990002", symbol: "BIRBUSDT", side: "buy", stopLoss: 90, referencePrice: 100, signalAt: new Date().toISOString() });
  await inboxPut("signal", "nh-signal-990003", "nh-signal-990003", { sourceSignalId: "nh-signal-990003", symbol: "UAIUSDT", side: "short", stopLoss: 1.2, signalAt: new Date().toISOString() });
  await pool.query(
    `INSERT INTO ex_trades (account_id, source, source_signal_id, symbol, side, env, status, reason, signal_at, received_at)
     VALUES ('owner-vst', 'cab', 'cab-signal-990002', 'BIRBUSDT', 'long', 'vst', 'skipped', 'source_disabled', now(), now())`);
  const rows = (await listSignals(3)).filter((s) => s.sourceSignalId.endsWith("99000" + s.sourceSignalId.slice(-1)));
  const cab = rows.find((s) => s.sourceSignalId === "cab-signal-990002")!;
  const nh = rows.find((s) => s.sourceSignalId === "nh-signal-990003")!;
  assert.equal(cab.source, "cab"); assert.equal(cab.side, "long"); assert.equal(cab.stop, 90); assert.equal(cab.entry, 100);
  assert.equal(cab.trades[0]?.status, "skipped");
  assert.equal(cab.trades[0]?.reasonText, "торговля по этому источнику выключена в настройках");
  assert.equal(nh.source, "nihilist"); assert.equal(nh.side, "short"); assert.deepEqual(nh.trades, []);
});
