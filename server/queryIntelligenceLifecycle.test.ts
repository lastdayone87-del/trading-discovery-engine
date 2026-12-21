import test from 'node:test';
import assert from 'node:assert/strict';
import { pickLifecycleCandidate } from './queryIntelligence';

function record(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    query: `query ${id}`,
    primary_term: '',
    intent: '',
    country: 'Canada',
    lifecycle_state: 'EXPLORING',
    times_executed: 5,
    generation_metadata: {},
    next_eligible_at: null,
    reprobe_count: 0,
    last_executed: '2026-11-20T00:00:00.000Z',
    state_changed_at: '2026-11-20T00:00:00.000Z',
    ...overrides,
  } as any;
}

function candidate(queryId: number, family: string, source: string) {
  return {
    queryId,
    query: `query ${queryId}`,
    country: 'Canada',
    compositionFamily: family,
    admission: { source, eligible: true },
    counts: { confirmed: 0, quality: 0, quotaUnits: 0, runs: 1 },
  } as any;
}

function pool(candidates: any[], records: any[], shares: {
  familyShare: Record<string, number>;
  sourceShare: Record<string, number>;
}) {
  return {
    candidates,
    queriesById: new Map(records.map((r: any) => [r.id, r])),
    armCoverage: new Map(),
    context: {
      familyShare: shares.familyShare,
      sourceShare: shares.sourceShare,
      countryShare: {},
      familyCap: 0.4,
      sourceCap: 0.4,
      countryCap: 1,
    },
  } as any;
}

test('tier pick stage 1: floored caps admit the uncapped candidate', () => {
  const p = pool(
    [candidate(1, 'F1', 'S1'), candidate(2, 'F2', 'S2')],
    [record(1), record(2)],
    { familyShare: { F1: 0.6, F2: 0.4 }, sourceShare: { S1: 0.6, S2: 0.4 } },
  );
  const picked = pickLifecycleCandidate(p, 0.25);
  assert.equal(picked?.candidate.queryId, 2, 'only F2/S2 passes floored caps (0.5/0.5)');
  assert.equal(picked?.tier, 'EXPLORING');
});

test('tier pick stage 2: family-only relaxation admits before source-only stage', () => {
  // Stage 1 empty (A family-capped, B source-capped). Stage 2 (family
  // relaxed) admits A (EXPLORING); B is NEVER_RUN and would win tier
  // priority if the source-only stage were reached first.
  const p = pool(
    [candidate(1, 'F1', 'S2'), candidate(2, 'F2', 'S1')],
    [record(1), record(2, { times_executed: 0 })],
    { familyShare: { F1: 0.6, F2: 0.4 }, sourceShare: { S1: 0.6, S2: 0.4 } },
  );
  const picked = pickLifecycleCandidate(p, 0.25);
  assert.equal(picked?.candidate.queryId, 1, 'family-relaxed stage admits A before NEVER_RUN B is reachable');
  assert.equal(picked?.tier, 'EXPLORING');
});

test('tier pick stage 3: source-only relaxation admits the family-ok candidate', () => {
  // All candidates source-capped (stage 2 empty); A is family-ok.
  const p = pool(
    [candidate(1, 'F1', 'S1'), candidate(2, 'F2', 'S2')],
    [record(1), record(2)],
    { familyShare: { F1: 0.4, F2: 0.6 }, sourceShare: { S1: 0.6, S2: 0.55 } },
  );
  const picked = pickLifecycleCandidate(p, 0.25);
  assert.equal(picked?.candidate.queryId, 1);
  assert.equal(picked?.tier, 'EXPLORING');
});

test('tier pick stage 4: both caps relaxed when every earlier stage empties', () => {
  const p = pool(
    [candidate(1, 'F1', 'S1'), candidate(2, 'F2', 'S2')],
    [record(1, { last_executed: '2026-11-10T00:00:00.000Z' }), record(2)],
    { familyShare: { F1: 0.6, F2: 0.6 }, sourceShare: { S1: 0.6, S2: 0.6 } },
  );
  const picked = pickLifecycleCandidate(p, 0.25);
  assert.equal(picked?.candidate.queryId, 1, 'both-relaxed stage admits both; equal deficit breaks to least-recently-executed');
  assert.equal(picked?.tier, 'EXPLORING');
});
