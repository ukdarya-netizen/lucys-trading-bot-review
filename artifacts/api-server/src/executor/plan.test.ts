import assert from "node:assert/strict";
import test from "node:test";
import { CAB_REAL_V2, cabRealExitPolicy, manageStep, tradeMgmt, type CabExit } from "./plan";

const ib: CabExit = { be: 5, trailAct: 10, trailGap: 5, maxHoldH: 96, coreTakePrice: null, coreFraction: null, runnerAct: null, runnerGap: null };

test("CAB REAL Impulse Buy: owner's 20% at +10%, the rest by CAB's numbers (B.U. +5%, trailing +10% / 5 p.p., 4 days)", () => {
  const policy = cabRealExitPolicy("impulse_buy", ib);
  assert.ok(policy);
  assert.equal(policy.maxHoldH, 96);
  assert.ok(policy.mgmt.id.startsWith(CAB_REAL_V2 + ";"));
  assert.equal(policy.mgmt.be, 5);
  assert.deepEqual(policy.mgmt.trail, { act: 10, gap: 5 });
  assert.equal(policy.mgmt.partial?.share, 0.2);
  assert.equal(policy.mgmt.partial?.at, 10);
  // the stored id rebuilds the same management on every later pass
  assert.deepEqual(tradeMgmt({ mgmt: policy.mgmt.id, source: "cab", pattern: "impulse_buy" }), policy.mgmt);

  const atBe = manageStep({ side: "long", entry: 100, stop: 90, peakPct: 5, partialDone: false, beMoved: false, m: policy.mgmt });
  assert.deepEqual(atBe, { partial: false, stop: 100, be: true });
  const atPartial = manageStep({ side: "long", entry: 100, stop: 100, peakPct: 10, partialDone: false, beMoved: true, m: policy.mgmt });
  assert.equal(atPartial.partial, true);
  assert.ok(Math.abs((atPartial.stop ?? 0) - 105) < 1e-9);
});

test("CAB REAL ABNeon without exit numbers falls back to CAB's rules (B.U. +10%, trailing +20% / 10 p.p.)", () => {
  const policy = cabRealExitPolicy("neon_support_bounce", null);
  assert.ok(policy);
  assert.equal(policy.mgmt.be, 10);
  assert.deepEqual(policy.mgmt.trail, { act: 20, gap: 10 });
  assert.equal(policy.mgmt.partial?.share, 0.2);
});

test("CAB REAL Stealth: CAB's 50% at its take price, no B.U. before it, the rest trails from +50% by 30 points", () => {
  const cab: CabExit = { be: null, trailAct: null, trailGap: null, maxHoldH: 168, coreTakePrice: 125, coreFraction: 0.5, runnerAct: 50, runnerGap: 30 };
  const policy = cabRealExitPolicy("stealth_breakout", cab);
  assert.ok(policy);
  assert.equal(policy.maxHoldH, 168);
  assert.equal(policy.mgmt.be, null);
  assert.equal(policy.mgmt.partial?.price, 125);
  assert.equal(policy.mgmt.partial?.share, 0.5);
  // before the take: nothing moves, even at +60% the whole position does not trail
  const before = manageStep({ side: "long", entry: 100, stop: 85, peakPct: 20, partialDone: false, beMoved: false, m: policy.mgmt });
  assert.deepEqual(before, { partial: false, stop: null, be: false });
  const take = manageStep({ side: "long", entry: 100, stop: 85, peakPct: 25, partialDone: false, beMoved: false, m: policy.mgmt });
  assert.deepEqual(take, { partial: true, stop: 100, be: true });
  const runner = manageStep({ side: "long", entry: 100, stop: 100, peakPct: 60, partialDone: true, beMoved: true, m: policy.mgmt });
  assert.ok(Math.abs((runner.stop ?? 0) - 130) < 1e-9);
  // no take price → the bot follows CAB's commands
  assert.equal(cabRealExitPolicy("stealth_breakout", { ...cab, coreTakePrice: null }), null);
});

test("CAB REAL Liquidation Cascade keeps its existing management", () => {
  assert.equal(cabRealExitPolicy("liquidation_cascade"), null);
});
