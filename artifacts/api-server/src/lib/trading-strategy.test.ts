import test from "node:test";
import assert from "node:assert/strict";
import { normalizePositionProfile, subscriberAccount, subscriberTelegramLabel, subscriberTradingStrategy } from "./subscribers";
import { describeTradingStrategy, resolveTradingStrategy } from "./trading-strategy";

test("the five strategies resolve to an exit and a pattern filter", () => {
  assert.equal(resolveTradingStrategy({ strategy: "follow_cab" }).exitStrategy, "source");
  assert.equal(resolveTradingStrategy({ strategy: "take5" }).exitStrategy, "full_take_5pct");
  assert.equal(resolveTradingStrategy({ strategy: "take8" }).exitStrategy, "full_take_8pct");
  assert.equal(resolveTradingStrategy({ strategy: "take10" }).exitStrategy, "full_take_10pct");
  assert.equal(resolveTradingStrategy({ strategy: "take10" }).allowedPatterns, null);
  const p = resolveTradingStrategy({ strategy: "patterns", patternExit: "take8",
    patterns: "impulse_buy,liquidation_cascade" });
  assert.equal(p.exitStrategy, "full_take_8pct");
  assert.deepEqual([...p.allowedPatterns!].sort(), ["impulse_buy", "liquidation_cascade"]);
  assert.match(describeTradingStrategy(p), /По паттернам: Impulse Buy, Liquidation Cascade · Полная фиксация на \+8%/);
  assert.equal(resolveTradingStrategy({ strategy: "patterns", patternExit: "follow_cab",
    patterns: ["stealth_breakout"] }).exitStrategy, "source");
});

test("all 4 patterns can be chosen", () => {
  const r = resolveTradingStrategy({ strategy: "patterns", patternExit: "take5",
    patterns: ["stealth_breakout", "neon_support_bounce", "impulse_buy", "liquidation_cascade"] });
  assert.equal(r.allowedPatterns!.size, 4);
});

test("invalid choices are refused", () => {
  assert.throws(() => resolveTradingStrategy({ strategy: "classic" }), /unknown_strategy/);
  assert.throws(() => resolveTradingStrategy({ strategy: "patterns", patterns: ["impulse_buy"] }),
    /pattern_exit_required/);
  assert.throws(() => resolveTradingStrategy({ strategy: "patterns", patternExit: "take5", patterns: [] }),
    /patterns_must_be_1_to_4_of_4/);
  assert.throws(() => resolveTradingStrategy({ strategy: "patterns", patternExit: "take5",
    patterns: ["price_led_momentum"] }), /patterns_must_be_1_to_4_of_4/);
});

test("subscriber profile validation refuses unknown modes and out-of-range values", () => {
  const ok = { leverage: 5, marginMode: "CROSSED", allocation: { mode: "amount", value: 50 } };
  assert.doesNotThrow(() => normalizePositionProfile(ok));
  assert.throws(() => normalizePositionProfile({ ...ok, marginMode: "CROSS" }));
  assert.throws(() => normalizePositionProfile({ ...ok, leverage: 0 }));
  assert.throws(() => normalizePositionProfile({ ...ok, leverage: 2.5 }));
  assert.throws(() => normalizePositionProfile({ ...ok, allocation: { mode: "percent", value: 0 } }));
  assert.throws(() => normalizePositionProfile({ ...ok, allocation: { mode: "percent", value: 101 } }));
  assert.throws(() => normalizePositionProfile({ ...ok, allocation: { mode: "both", value: 1 } }));
});

test("the subscriber's account and strategy are read from his row", () => {
  assert.equal(subscriberAccount({ trading_account: "real" }), "real");
  assert.equal(subscriberAccount({ trading_account: "x" }), "vst");
  assert.equal(subscriberTradingStrategy({ strategy: "take8" })?.exitStrategy, "full_take_8pct");
  assert.equal(subscriberTradingStrategy({ strategy: "nope" }), null);
  assert.equal(subscriberTelegramLabel({ id: 7, name: "Ann <b>" }), "Кабинет · Ann b");
});
