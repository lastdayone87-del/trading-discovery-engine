import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDeterministicLineageFailure,
  parseLineageFailureState,
  nextLineageFailureState,
  clearedLineageFailureState,
  lineageExclusionKey,
  LINEAGE_DORMANCY_FAILURE_THRESHOLD,
  LINEAGE_DORMANCY_HOURS,
} from './schedulingLineageGuard';

test('deterministic lineage failure detection covers frontier and Phase9 mismatches', () => {
  assert.equal(isDeterministicLineageFailure('FRONTIER_ALLOCATION_NEIGHBORHOOD_LINEAGE_MISMATCH'), true);
  assert.equal(isDeterministicLineageFailure('PHASE9_TREATMENT_CHANGED_PHASE8_NEIGHBORHOOD'), true);
  assert.equal(isDeterministicLineageFailure('some LINEAGE_MISMATCH detail'), true);
  assert.equal(isDeterministicLineageFailure('SCHEDULING_SQL_FAILURE timeout'), false);
  assert.equal(isDeterministicLineageFailure(''), false);
});

test('distinct-cycle counting: same cycle does not inflate, new cycles increment', () => {
  const t0 = new Date('2026-12-13T00:00:00.000Z');
  const first = nextLineageFailureState(undefined, 'cycle-1', t0, 'LINEAGE_FAILURE');
  assert.equal(first.state.distinctCycles, 1);
  assert.equal(first.applyDormancy, false);
  const repeatSameCycle = nextLineageFailureState(first.state, 'cycle-1', t0, 'LINEAGE_FAILURE');
  assert.equal(repeatSameCycle.state.distinctCycles, 1);
  const secondCycle = nextLineageFailureState(repeatSameCycle.state, 'cycle-2', t0, 'LINEAGE_FAILURE');
  assert.equal(secondCycle.state.distinctCycles, 2);
  assert.equal(secondCycle.applyDormancy, false);
});

test('third distinct cycle applies reversible 6h dormancy and resets the counter', () => {
  const t0 = new Date('2026-12-13T00:00:00.000Z');
  let state = nextLineageFailureState(undefined, 'cycle-1', t0).state;
  state = nextLineageFailureState(state, 'cycle-2', t0).state;
  const third = nextLineageFailureState(state, 'cycle-3', t0);
  assert.equal(third.applyDormancy, true);
  assert.equal(third.state.distinctCycles, 0);
  assert.equal(third.dormancyUntilIso, new Date(t0.getTime() + LINEAGE_DORMANCY_HOURS * 3600_000).toISOString());
  assert.equal(LINEAGE_DORMANCY_FAILURE_THRESHOLD, 3);
  // After dormancy resets the counter, a fresh failure starts a new window.
  const after = nextLineageFailureState(third.state, 'cycle-4', t0);
  assert.equal(after.state.distinctCycles, 1);
  assert.equal(after.applyDormancy, false);
});

test('cleared state resets the counter after a successful schedule', () => {
  const cleared = clearedLineageFailureState('cycle-9', new Date('2026-12-13T01:00:00.000Z'));
  assert.equal(cleared.distinctCycles, 0);
  assert.equal(cleared.lastCycleId, 'cycle-9');
});

test('parseLineageFailureState validates persisted metadata shape', () => {
  assert.equal(parseLineageFailureState(null), undefined);
  assert.equal(parseLineageFailureState({}), undefined);
  assert.equal(parseLineageFailureState({ lineageFailure: { distinctCycles: 'x' } }), undefined);
  assert.deepEqual(
    parseLineageFailureState({ lineageFailure: { distinctCycles: 2, lastCycleId: 'c1', lastAt: '2026-12-13T00:00:00.000Z', errorCode: 'LINEAGE_FAILURE' } }),
    { distinctCycles: 2, lastCycleId: 'c1', lastAt: '2026-12-13T00:00:00.000Z', errorCode: 'LINEAGE_FAILURE' },
  );
});

test('zero-count state from a same-cycle clear starts a new failure window', () => {
  const t0 = new Date('2026-12-13T00:00:00.000Z');
  const cleared = clearedLineageFailureState('cycle-1', t0);
  const after = nextLineageFailureState(cleared, 'cycle-1', t0, 'LINEAGE_FAILURE');
  assert.equal(after.state.distinctCycles, 1);
  assert.equal(after.applyDormancy, false);
});

test('lineage exclusion keys are route-scoped', () => {
  const frontier = lineageExclusionKey(2527, { allocationOrigin: 'FRONTIER_CANARY', lane: 'CHANNEL', ordering: 'RELEVANCE' });
  const legacy = lineageExclusionKey(2527, { allocationOrigin: 'LEGACY', lane: 'CHANNEL', ordering: 'RELEVANCE' });
  const otherLane = lineageExclusionKey(2527, { allocationOrigin: 'FRONTIER_CANARY', lane: 'VIDEO', ordering: 'RELEVANCE' });
  const otherOrdering = lineageExclusionKey(2527, { allocationOrigin: 'FRONTIER_CANARY', lane: 'CHANNEL', ordering: 'DATE' });
  assert.notEqual(frontier, legacy);
  assert.notEqual(frontier, otherLane);
  assert.notEqual(frontier, otherOrdering);
  assert.equal(lineageExclusionKey(2527, { allocationOrigin: 'FRONTIER_CANARY', lane: 'CHANNEL', ordering: 'RELEVANCE' }), frontier);
  assert.equal(lineageExclusionKey(2527, {}), '2527|LEGACY||');
});
