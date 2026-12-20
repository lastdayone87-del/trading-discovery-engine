import test from 'node:test';
import assert from 'node:assert/strict';
import {
  coverageComplete,
  coverageDeficit,
  classifyLifecycleTier,
  reprobeOutcome,
  dormancyDaysForCycle,
  armCoverageComplete,
  type ArmEvidence,
} from './queryLifecycle';

const fullArm = (lane: string, ordering: string): ArmEvidence => ({ lane, ordering, runs: 3, results: 400 });
const planned = [
  fullArm('VIDEO', 'RELEVANCE'),
  fullArm('CHANNEL', 'RELEVANCE'),
  fullArm('VIDEO', 'DATE'),
];

test('coverage-complete requires every planned arm at ≥2 runs AND ≥200 results', () => {
  assert.equal(coverageComplete(planned), true);
  // One arm shallow → not complete (the old OR rule would have passed it).
  const shallow = planned.map(a => a.lane === 'VIDEO' && a.ordering === 'DATE' ? { ...a, results: 40 } : a);
  assert.equal(coverageComplete(shallow), false);
  // Missing arm entirely → not complete.
  assert.equal(coverageComplete(planned.slice(0, 2)), false);
  assert.equal(armCoverageComplete({ lane: 'VIDEO', ordering: 'RELEVANCE', runs: 9, results: 199 }), false);
  assert.equal(armCoverageComplete({ lane: 'VIDEO', ordering: 'RELEVANCE', runs: 2, results: 200 }), true);
  assert.equal(armCoverageComplete(undefined), false);
});

test('extra arm evidence (CHANNEL/DATE) joins the planned set', () => {
  const withExtra = [...planned, fullArm('CHANNEL', 'DATE')];
  assert.equal(coverageComplete(withExtra), true);
  assert.equal(coverageComplete(withExtra.slice(0, 3)), true, 'default planned set is the three prod arms');
  // A shallow extra arm that IS present in evidence joins the requirement:
  // coverage must fail until that arm also completes.
  const shallowExtra = [...planned, { lane: 'CHANNEL', ordering: 'DATE', runs: 1, results: 20 }];
  assert.equal(coverageComplete(shallowExtra), false, 'present-but-shallow extra arm blocks completeness');
});

test('coverage deficit orders exploring candidates by missing evidence', () => {
  const untouched: ArmEvidence[] = [];
  const half = [{ lane: 'VIDEO', ordering: 'RELEVANCE', runs: 2, results: 200 }];
  assert.ok(coverageDeficit(untouched) > coverageDeficit(half));
  assert.ok(coverageDeficit(half) > coverageDeficit(planned));
  assert.equal(coverageDeficit(planned), 0);
});

test('tier classification: never-run, exploring, reprobe, mature branches', () => {
  assert.equal(classifyLifecycleTier({ state: 'NEVER_RUN', timesExecuted: 0, arms: [], decayedFreshPerRun: 0 }), 'NEVER_RUN');
  assert.equal(classifyLifecycleTier({ state: 'EXPLORING', timesExecuted: 0, arms: [], decayedFreshPerRun: 0 }), 'NEVER_RUN');
  assert.equal(classifyLifecycleTier({ state: 'EXPLORING', timesExecuted: 3, arms: [], decayedFreshPerRun: 0 }), 'EXPLORING');
  assert.equal(classifyLifecycleTier({
    state: 'DORMANT', timesExecuted: 9, arms: planned, decayedFreshPerRun: 0.1, dormancyExpired: true,
  }), 'REPROBE');
  assert.equal(classifyLifecycleTier({
    state: 'DORMANT', timesExecuted: 9, arms: planned, decayedFreshPerRun: 0.1, dormancyExpired: false,
  }), 'MATURE_WEAK');
  assert.equal(classifyLifecycleTier({
    state: 'EXPLORING', timesExecuted: 9, arms: planned, decayedFreshPerRun: 0.8,
  }), 'MATURE_PRODUCTIVE');
  assert.equal(classifyLifecycleTier({
    state: 'EXPLORING', timesExecuted: 9, arms: planned, decayedFreshPerRun: 0.1,
  }), 'MATURE_WEAK');
});

test('executed queries are never tiered NEVER_RUN again regardless of stored state', () => {
  assert.equal(classifyLifecycleTier({ state: 'NEVER_RUN', timesExecuted: 9, arms: planned, decayedFreshPerRun: 2.0 }), 'MATURE_PRODUCTIVE');
  assert.equal(classifyLifecycleTier({ state: 'NEVER_RUN', timesExecuted: 9, arms: [], decayedFreshPerRun: 0 }), 'EXPLORING');
});

test('reprobe outcomes: reactivate on any brand-new, double dormancy, retire at third failure', () => {
  assert.deepEqual(reprobeOutcome({ brandNewCreators: 1, reprobeCount: 0, dormancyCycles: 0 }), { action: 'REACTIVATE' });
  assert.deepEqual(reprobeOutcome({ brandNewCreators: 0, reprobeCount: 0, dormancyCycles: 0 }), { action: 'EXTEND_DORMANCY', nextDormancyDays: 28 }, 'cycles clamp to ≥1: first extension is 28d');
  assert.deepEqual(reprobeOutcome({ brandNewCreators: 0, reprobeCount: 0, dormancyCycles: 1 }), { action: 'EXTEND_DORMANCY', nextDormancyDays: 28 });
  assert.deepEqual(reprobeOutcome({ brandNewCreators: 0, reprobeCount: 1, dormancyCycles: 1 }), { action: 'EXTEND_DORMANCY', nextDormancyDays: 28 });
  assert.deepEqual(reprobeOutcome({ brandNewCreators: 0, reprobeCount: 2, dormancyCycles: 2 }), { action: 'RETIRE' });
  assert.equal(dormancyDaysForCycle(0), 14);
  assert.equal(dormancyDaysForCycle(1), 28);
  assert.equal(dormancyDaysForCycle(2), 56);
});
