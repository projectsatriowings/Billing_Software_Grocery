import test from 'node:test';
import assert from 'node:assert/strict';
import { getPlanLimits, mergePlanLimits, normalizeLimitOverrides } from '../plans.ts';

test('single-branch Standard plan defaults to 3 total/per-branch counters and no branch creation', () => {
  const base = getPlanLimits('STANDARD', null);
  assert.equal(base.allowBranchCreation, false);
  assert.equal(base.maxBranches, 1);
  assert.equal(base.maxManagers, 0);
  assert.equal(base.maxCountersTotal, 3);
  assert.equal(base.maxCountersPerBranch, 3);
});

test('overriding maxCountersPerBranch on single-branch plan clears base maxCountersTotal so custom limit applies', () => {
  const base = getPlanLimits('STANDARD', null);
  const overrides = normalizeLimitOverrides({
    allowBranchCreation: false,
    maxBranches: 1,
    maxManagers: 0,
    maxCashiersPerBranch: 1,
    maxCountersPerBranch: 4,
  });
  const merged = mergePlanLimits(base, overrides);
  assert.equal(merged.allowBranchCreation, false);
  assert.equal(merged.maxBranches, 1);
  assert.equal(merged.maxManagers, 0);
  assert.equal(merged.maxCashiersPerBranch, 1);
  assert.equal(merged.maxCountersPerBranch, 4);
  assert.equal(merged.maxCountersTotal, null);
});

test('unlimited counters override sets both maxCountersPerBranch and maxCountersTotal to null', () => {
  const base = getPlanLimits('STANDARD', null);
  const overrides = normalizeLimitOverrides({
    allowBranchCreation: false,
    maxCountersPerBranch: null,
    maxCountersTotal: null,
  });
  const merged = mergePlanLimits(base, overrides);
  assert.equal(merged.maxCountersPerBranch, null);
  assert.equal(merged.maxCountersTotal, null);
});

test('normalizeLimitOverrides preserves valid per-client featurePrices and strips invalid entries', () => {
  const overrides = normalizeLimitOverrides({
    featurePrices: {
      wholesale: 450,
      expenses: 99,
      gst: -50,
      unknown_feature: 500,
    },
  });
  assert.deepEqual(overrides.featurePrices, {
    wholesale: 450,
    expenses: 99,
  });
});

