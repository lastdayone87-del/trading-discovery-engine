import assert from 'node:assert/strict';
import test from 'node:test';
import {
  STRANDED_PROMOTION_COHORT,
  addToDuplicateIndex,
  buildDuplicateIndex,
  classifyAgainstDuplicateIndex,
  evaluateStrandedCandidate,
  type StrandedMemoryRow,
} from './strandedQueryPromotion';
import { classifyCandidateDuplicate } from './queryDuplicateGuard';
import { queryGenerationIntervalDue, resolveQueryGenerationIntervalMs } from './queryGenerationPacing';
import { generatedProposalsDue, generatedProposalsDueForAllCountries } from './autonomousDiscovery';

function baseRow(overrides: Partial<StrandedMemoryRow> = {}): StrandedMemoryRow {
  return {
    id: 101,
    country: 'Australia',
    language: 'en',
    source: 'AUTOCOMPLETE',
    mode: 'REAL_SIGNAL',
    normalized_query: 'sydney session forex',
    metadata: { prefix: 'sydney session', regionCode: 'AU' },
    batch_key: 'ac-batch-1',
    first_seen_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

test('stranded promotion builds a cohort-tagged country-native proposal for a valid autocomplete row', () => {
  const result = evaluateStrandedCandidate(baseRow(), { duplicateIndex: buildDuplicateIndex([]) });
  assert.equal(result.status, 'ELIGIBLE', JSON.stringify(result.reasons));
  const proposal = result.proposal!;
  assert.equal(proposal.proposalFamily, 'COUNTRY_NATIVE');
  assert.equal(proposal.country, 'Australia');
  assert.equal(proposal.targetDimensions.retrievalLane, 'VIDEO');
  assert.match(proposal.sourceProvenance, /^youtube_autocomplete:/);
  const evidence = proposal.supportingEvidence as Record<string, any>;
  assert.equal(evidence.nativeTerm, 'sydney session forex');
  assert.equal(evidence.sourceProvenanceFamily, 'YOUTUBE_AUTOCOMPLETE');
  assert.equal(evidence.promotionCohort, STRANDED_PROMOTION_COHORT);
  assert.equal(evidence.recoveredFromCandidateMemory, true);
  assert.equal(evidence.generationProvenance.promotionCohort, STRANDED_PROMOTION_COHORT);
  assert.equal(evidence.generationProvenance.recoveredFromCandidateMemory, true);
  assert.equal(evidence.generationProvenance.source, 'AUTOCOMPLETE');
  assert.equal(evidence.autocompletePrefix, 'sydney session');
});

test('stranded promotion accepts a confident LLM row and keeps its generation provenance', () => {
  const result = evaluateStrandedCandidate(baseRow({
    id: 202,
    source: 'LLM',
    mode: 'OPEN_WORLD',
    normalized_query: 'smsf day trading rules ato',
    metadata: { intent: 'strategy', confidence: 0.91 },
    batch_key: 'llm-batch-1',
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
  }), { duplicateIndex: buildDuplicateIndex([]) });
  assert.equal(result.status, 'ELIGIBLE', JSON.stringify(result.reasons));
  const evidence = result.proposal!.supportingEvidence as Record<string, any>;
  assert.match(result.proposal!.sourceProvenance, /^llm_native_query:/);
  assert.equal(evidence.sourceProvenanceFamily, 'LLM_NATIVE_QUERY');
  assert.equal(evidence.generationProvenance.source, 'LLM');
  assert.equal(evidence.generationProvenance.promotionCohort, STRANDED_PROMOTION_COHORT);
});

test('stranded promotion rejects low-confidence LLM rows and duplicate/zero-yield surfaces', () => {
  const low = evaluateStrandedCandidate(baseRow({
    source: 'LLM',
    mode: 'OPEN_WORLD',
    normalized_query: 'smsf day trading rules ato',
    metadata: { intent: 'strategy', confidence: 0.74 },
  }), { duplicateIndex: buildDuplicateIndex([]) });
  assert.equal(low.status, 'REJECTED');
  assert.deepEqual(low.reasons, ['LOW_CONFIDENCE']);

  const duplicateIndex = buildDuplicateIndex([
    { query: 'Sydney Session Forex', intent: 'strategy' },
  ]);
  const duplicate = evaluateStrandedCandidate(baseRow(), { duplicateIndex });
  assert.equal(duplicate.status, 'REJECTED');
  assert.deepEqual(duplicate.reasons, ['DUPLICATE_EXACT']);

  const zeroYield = evaluateStrandedCandidate(baseRow(), {
    duplicateIndex: buildDuplicateIndex([]),
    surfaceHistory: [{
      queryId: 1,
      query: 'sydney session forex trading',
      primaryTerm: 'sydney session forex',
      timesExecuted: 2,
      distinctResults: 10,
      newChannels: 0,
    }],
  });
  assert.equal(zeroYield.status, 'REJECTED');
  assert.deepEqual(zeroYield.reasons, ['SURFACE_NEAR_DUPLICATE_ZERO_YIELD']);
});

test('batch duplicate index matches the live duplicate guard and catches in-batch duplicates', () => {
  const history = [
    { query: 'sydney session forex', intent: 'strategy' },
    { query: 'london session forex strategy', intent: 'live_trading' },
  ];
  const index = buildDuplicateIndex(history);
  for (const candidate of [
    { query: 'SYDNEY session   forex', intent: 'strategy' },
    { query: 'forex sydney session', intent: 'live_trading' },
    { query: 'london session forex strategy', intent: 'live_trading' },
    { query: 'london session forex strategy', intent: 'strategy' },
    { query: 'tokyo session crypto breakout', intent: 'strategy' },
  ]) {
    const expected = classifyCandidateDuplicate(candidate, history).duplicate;
    assert.equal(classifyAgainstDuplicateIndex(index, candidate.query, candidate.intent).duplicate, expected,
      `mismatch for ${candidate.query} / ${candidate.intent}`);
  }
  addToDuplicateIndex(index, 'tokyo session crypto breakout', 'strategy');
  assert.equal(
    classifyAgainstDuplicateIndex(index, 'breakout crypto session tokyo', 'strategy').duplicate,
    true,
  );
});

test('query generation pacing reads configurable minute intervals with bounded defaults', () => {
  assert.equal(resolveQueryGenerationIntervalMs('', 240), 240 * 60_000);
  assert.equal(resolveQueryGenerationIntervalMs('30'), 30 * 60_000);
  assert.equal(resolveQueryGenerationIntervalMs('0'), 240 * 60_000);
  assert.equal(resolveQueryGenerationIntervalMs('99999'), 1440 * 60_000);
  const now = Date.parse('2026-12-22T12:00:00.000Z');
  assert.equal(queryGenerationIntervalDue('', now, 60 * 60_000), true);
  assert.equal(queryGenerationIntervalDue('2026-12-22T11:30:00.000Z', now, 60 * 60_000), false);
  assert.equal(queryGenerationIntervalDue('2026-12-22T10:30:00.000Z', now, 60 * 60_000), true);
  assert.equal(queryGenerationIntervalDue('not-a-date', now, 60 * 60_000), true);
});

test('all-country scheduling keeps the old floor gate for callers but no longer excludes above-floor countries', () => {
  assert.equal(generatedProposalsDue(149), true);
  assert.equal(generatedProposalsDue(150), false);
  assert.equal(generatedProposalsDue(null), false);
  assert.equal(generatedProposalsDueForAllCountries(0), true);
  assert.equal(generatedProposalsDueForAllCountries(150), true);
  assert.equal(generatedProposalsDueForAllCountries(5000), true);
  assert.equal(generatedProposalsDueForAllCountries(null), false);
});
