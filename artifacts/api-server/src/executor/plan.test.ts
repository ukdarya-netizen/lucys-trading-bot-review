import assert from "node:assert/strict";
import test from "node:test";
import { CAB_REAL_MGMT_ID, cabRealExitPolicy, manageStep } from "./plan";

test("CAB REAL Impulse Buy takes 20% at +10% and trails from +20% by 20 points", () => {
  const policy = cabRealExitPolicy("impulse_buy");
  assert.ok(policy);
  assert.equal(policy.maxHoldH, 120);
  assert.equal(policy.mgmt.id, CAB_REAL_MGMT_ID);
  assert.deepEqual(policy.mgmt.partial, { at: 10, share: 0.2 });
  assert.deepEqual(policy.mgmt.trail, { act: 20, gap: 20 });

  const atPartial = manageStep({
    side: "long", entry: 100, stop: 90, peakPct: 10,
    partialDone: false, beMoved: false, m: policy.mgmt,
  });
  assert.deepEqual(atPartial, { partial: true, stop: 100, be: true });

  const trailing = manageStep({
    side: "long", entry: 100, stop: 100, peakPct: 21,
    partialDone: true, beMoved: true, m: policy.mgmt,
  });
  assert.deepEqual(trailing, { partial: false, stop: 101, be: true });
});

for (const pattern of ["stealth_breakout", "neon_support_bounce"]) {
  test(`CAB REAL ${pattern} takes 20% at +10%, then uses its 10-point trail`, () => {
    const policy = cabRealExitPolicy(pattern);
    assert.ok(policy);
    assert.equal(policy.maxHoldH, 96);
    assert.deepEqual(policy.mgmt.partial, { at: 10, share: 0.2 });
    assert.deepEqual(policy.mgmt.trail, { act: 20, gap: 10 });

    const atPartial = manageStep({
      side: "long", entry: 100, stop: 90, peakPct: 10,
      partialDone: false, beMoved: false, m: policy.mgmt,
    });
    assert.deepEqual(atPartial, { partial: true, stop: 100, be: true });

    const trailing = manageStep({
      side: "long", entry: 100, stop: 100, peakPct: 21,
      partialDone: true, beMoved: true, m: policy.mgmt,
    });
    assert.equal(trailing.partial, false);
    assert.equal(trailing.be, true);
    assert.ok(Math.abs((trailing.stop ?? 0) - 111) < 1e-9);
  });
}

test("CAB REAL Liquidation Cascade keeps its existing management", () => {
  assert.equal(cabRealExitPolicy("liquidation_cascade"), null);
});
