import { createHash, timingSafeEqual } from "node:crypto";
import { isTradablePatternId } from "./pattern-eligibility.mjs";
import { cabExitRulesProblem } from "./cab-exit-rules.mjs";
export const SIGNAL_TTL_MS = 10 * 60_000;

const obj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const positive = (x) =>
  typeof x === "string" && x.trim() !== "" && Number.isFinite(+x) && +x > 0;

export function authorized(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !expected)
    return false;
  const a = createHash("sha256").update(actual).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function reject(status, code, field) {
  return { status, error: { code, field } };
}

/** Strict Bullet v2 wire contract. Never interpret a milestone as a TP order. */
export function validateSignal(s, now = Date.now()) {
  if (!obj(s)) return reject(400, "invalid_payload", "body");
  if (!/^cab-signal-[1-9]\d*$/.test(s.sourceSignalId ?? ""))
    return reject(400, "invalid_signal_id", "sourceSignalId");
  if (s.confirmationStatus !== "confirmed")
    return reject(422, "unconfirmed_signal", "confirmationStatus");
  if (!isTradablePatternId(s.patternId))
    return reject(422, "invalid_pattern_id", "patternId");
  if (
    typeof s.signalAt !== "string" ||
    !/Z$/.test(s.signalAt) ||
    !Number.isFinite(Date.parse(s.signalAt))
  )
    return reject(400, "invalid_timestamp", "signalAt");
  const age = now - Date.parse(s.signalAt);
  if (age > SIGNAL_TTL_MS || age < -30_000)
    return reject(422, "expired_or_future_signal", "signalAt");
  if (typeof s.symbol !== "string" || !/^[A-Z0-9]+USDT$/.test(s.symbol))
    return reject(400, "invalid_symbol", "symbol");
  if (
    s.side !== "buy" ||
    s.orderType !== "market" ||
    s.reduceOnly !== false ||
    Object.hasOwn(s, "takeProfit")
  )
    return reject(422, "unsupported_order", "orderType");
  for (const key of ["quantity", "referencePrice", "limitPrice", "stopLoss"])
    if (!positive(s[key])) return reject(400, "invalid_number", key);
  if (+s.referencePrice !== +s.limitPrice || +s.stopLoss >= +s.referencePrice)
    return reject(422, "invalid_entry_or_stop", "stopLoss");
  const p = s.payload;
  if (
    !obj(p) ||
    p.source !== "CryptoAltBullet" ||
    p.rulesVersion !== "bullet-long-exits-v2" ||
    p.marginMode !== "isolated" ||
    p.initialMarginUsd !== "10" ||
    p.leverage !== 10
  )
    return reject(422, "unsupported_plan", "payload");
  // Owner 2026-12-07: follow CAB's numbers from the signal; only shape / coherence (cab-exit-rules.mjs).
  const problem = cabExitRulesProblem(s.patternId, s.symbol, p.exitRules);
  if (problem) {
    if (problem === "unexpected_runner") return reject(422, "unexpected_runner", "payload.exitRules.runner");
    if (problem.startsWith("runner")) return reject(422, "unsupported_runner", "payload.exitRules.runner");
    if (problem.startsWith("invalid_") || problem === "trailing_gap_above_activation" ||
        problem === "protected_profit_above_its_level")
      return reject(422, "unsupported_ladder", "payload.exitRules");
    return reject(422, "unsupported_exit_rules", "payload.exitRules");
  }
  return { status: 200 };
}