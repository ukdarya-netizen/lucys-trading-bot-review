/**
 * Owner 2026-12-07: «торговать как CAB» — the exit numbers come from each CAB signal (payload.exitRules).
 * The bot never compares them with a stored copy of CAB's rules: when CAB changes B.U., trailing, the IB
 * core/runner split or the watch period, the bot follows the next signal without any change here.
 * Only the shape and coherence are checked (finite positive numbers, fractions that add up to 1,
 * a trailing gap not above its activation), so a broken payload is still refused.
 */
const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const pos = (x) => typeof x === "number" && Number.isFinite(x) && x > 0;
const nonNeg = (x) => typeof x === "number" && Number.isFinite(x) && x >= 0;

/** null when the rules can be followed, otherwise a short reason. */
export function cabExitRulesProblem(patternId, symbol, r) {
  if (!isObject(r)) return "exit_rules_missing";
  if (
    r.priceMoveBasis !== "unleveraged_percent_from_actual_entry_fill" ||
    r.noFixedTakeProfit !== true ||
    r.rMultipleTargets !== false ||
    r.trailingGapBasis !== "percentage_points_of_entry_pnl" ||
    r.trailingStopNeverDecreases !== true ||
    r.trailingExitAction !== "close_remaining_position" ||
    r.expiryExitPrice !== "observed_market_quote"
  ) return "exit_rule_semantics";
  const btc = symbol === "BTCUSDT" || symbol === "BTC-USDT";
  const impulse = patternId === "impulse_buy" && !btc;
  if (!(r.firstTargetAction === "milestone_not_full_close" ||
      (impulse && r.firstTargetAction === "close_core_fraction"))) return "first_target_action";
  for (const k of ["firstTargetPct", "breakevenAtPct", "trailingActivationPct", "trailingGapPercentagePoints", "maxWatchDays"])
    if (!pos(r[k])) return `invalid_${k}`;
  if (!(r.maxWatchDays <= 30)) return "invalid_maxWatchDays";
  for (const k of ["protectedProfitAtPct", "protectedProfitPct", "breakevenStopGainPct"])
    if (!nonNeg(r[k])) return `invalid_${k}`;
  if (r.protectedProfitPct > r.protectedProfitAtPct) return "protected_profit_above_its_level";
  if (r.trailingGapPercentagePoints > r.trailingActivationPct) return "trailing_gap_above_activation";
  if (r.partialProfitAdvice !== undefined) {
    const a = r.partialProfitAdvice;
    if (!isObject(a) || a.execution !== "advice_only_not_automated") return "partial_profit_advice";
  }
  // BTC Impulse Buy carries no runner from CAB; one sent anyway is checked like an altcoin runner.
  if (impulse || (patternId === "impulse_buy" && Object.hasOwn(r, "runner"))) {
    const x = r.runner;
    if (!isObject(x) || x.policyVersion !== "impulse_runner_v1") return "runner_missing";
    if (!["standard_trailing_stop", "take_profit_at_first_target"].includes(x.coreExit)) return "runner_core_exit";
    if (!(pos(x.coreFraction) && x.coreFraction < 1 && pos(x.runnerFraction) &&
        Math.abs(x.coreFraction + x.runnerFraction - 1) < 1e-8)) return "runner_fractions";
    if (x.coreExit === "take_profit_at_first_target" && !pos(x.coreTakeProfitPct ?? r.firstTargetPct))
      return "runner_core_take";
    if (x.afterCoreEmergencyStop !== "original_entry_breakeven") return "runner_emergency_stop";
    if (!pos(x.trailingActivationPct) || !pos(x.trailingGapPercentagePoints) ||
        x.trailingGapPercentagePoints > x.trailingActivationPct) return "runner_trailing";
    if (x.trailingGapBasis !== "percentage_points_of_entry_pnl") return "runner_trailing_basis";
    if (!pos(x.maxAgeHoursFromOriginalEntry) || x.maxAgeHoursFromOriginalEntry > 24 * 30) return "runner_max_age";
    if (x.expiryExitPrice !== "observed_market_quote") return "runner_expiry_price";
  } else if (Object.hasOwn(r, "runner")) return "unexpected_runner";
  return null;
}

/** IB core take-profit % when CAB closes the core at its first target, else null. */
export function cabCoreTakeProfitPct(rules) {
  const x = rules?.runner;
  if (!isObject(x) || x.coreExit !== "take_profit_at_first_target") return null;
  const v = x.coreTakeProfitPct ?? rules.firstTargetPct;
  return pos(v) ? v : null;
}
