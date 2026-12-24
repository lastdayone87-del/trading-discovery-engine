import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFrontierProposal,
  createProposalDedupKey,
  generateCountryNativeProposals,
  generateCreatorDerivedProposals,
  materializeGeneratedQueryProposalsForCountry,
  generateFrontierProposalsForCountry,
  cachedSelectionStart,
  generateLlmNativeProposals,
  generationBatchIdentity,
  generationSelectionKey,
  rotateCachedSelection
} from './discoveryProposalGenerators';

test('Phase 6: Proposal dedup key is deterministic and unique across dimensions', () => {
  const key1 = createProposalDedupKey('COUNTRY_NATIVE', 'JP', '日経平均', 'JP|ja|GENERAL|日経平均|ORGANIC|RELEVANCE|none|frontier_proposal');
  const key2 = createProposalDedupKey('COUNTRY_NATIVE', 'JP', '日経平均', 'JP|ja|GENERAL|日経平均|ORGANIC|RELEVANCE|none|frontier_proposal');
  const key3 = createProposalDedupKey('COUNTRY_NATIVE', 'JP', '日経平均 ', 'JP|ja|GENERAL|日経平均|ORGANIC|RELEVANCE|none|frontier_proposal');
  const keyDifferent = createProposalDedupKey('COUNTRY_NATIVE', 'US', '日経平均', 'US|ja|GENERAL|日経平均|ORGANIC|RELEVANCE|none|frontier_proposal');

  assert.equal(key1, key2, 'Identical proposals must yield exact same dedup key');
  assert.equal(key1, key3, 'Whitespace differences in concept must normalize to same dedup key');
  assert.notEqual(key1, keyDifferent, 'Different country must produce different dedup key');
});

test('Phase 6: Common proposal contract contains required fields and valid TTL', () => {
  const proposal = buildFrontierProposal({
    proposalFamily: 'COVERAGE_GAP',
    country: 'DE',
    concept: 'DAX hebelprodukte',
    sourceProvenance: 'health_diagnostic:INSTRUMENT:DAX',
    supportingEvidence: { underexploredQuotaPercent: 10 },
    confidence: 0.8,
    noveltyRationale: 'Identified coverage gap in DAX derivatives.'
  });

  assert.equal(proposal.proposalFamily, 'COVERAGE_GAP');
  assert.equal(proposal.country, 'DE');
  assert.equal(proposal.concept, 'DAX hebelprodukte');
  assert.equal(proposal.trialStatus, 'PENDING');
  assert.equal(proposal.confidence, 0.8);
  assert.ok(proposal.expiresAt, 'Proposal must have expiry timestamp');
  assert.ok(new Date(proposal.expiresAt!).getTime() > Date.now(), 'Expiry must be in the future');
  assert.ok(proposal.targetNeighborhoodKey?.includes('de'), 'Target neighborhood key must include lowercased country');
});

test('Phase 6: Country-native proposal generator uses native market terms without English translation', async () => {
  const proposalsJP = await generateCountryNativeProposals('JP', 5);
  assert.ok(proposalsJP.length > 0);
  assert.equal(proposalsJP[0].proposalFamily, 'COUNTRY_NATIVE');
  assert.equal(proposalsJP[0].country, 'Japan');
  assert.ok(proposalsJP.some(p => p.concept.includes('日経平均') || p.concept.includes('FX')), 'Japanese native terms must be present');

  const proposalsBR = await generateCountryNativeProposals('BR', 5);
  assert.ok(proposalsBR.length > 0);
  assert.equal(proposalsBR[0].country, 'Brazil');
  assert.ok(proposalsBR.some(p => p.concept.includes('B3') || p.concept.includes('mini indice')), 'Brazilian native terms must be present');
});

test('creator-derived proposals bind actual channel columns and a checksummed follow-up concept', () => {
  const proposal = buildFrontierProposal({
    proposalFamily: 'CREATOR_DERIVED',
    country: 'United States',
    concept: 'price action',
    sourceProvenance: 'creator_metadata:creator-1:price action',
    supportingEvidence: {
      channelId: 'creator-1',
      nativeTerm: 'price action',
      sourceProvenanceFamily: 'CREATOR_DERIVED'
    },
    noveltyRationale: 'Verified-creator follow-up.'
  });
  assert.equal(proposal.proposalFamily, 'CREATOR_DERIVED');
  assert.equal(proposal.supportingEvidence.nativeTerm, 'price action');
  assert.match(String(proposal.supportingEvidence.evidenceChecksum), /^[a-f0-9]{16,64}$/);
  assert.match(String(proposal.supportingEvidence.evidenceVersion), /^1970-01-01T00:00:00.000Z\|/);
});

test('creator-derived proposals for consecutive treatment days produce distinct dedup keys', () => {
  const neighborhood = 'US|en|GENERAL|price action|VIDEO|RELEVANCE|none|creator_derived';
  const stable = createProposalDedupKey('CREATOR_DERIVED', 'US', 'price action', neighborhood);
  const empty = createProposalDedupKey('CREATOR_DERIVED', 'US', 'price action', neighborhood, '');
  const dayOne = createProposalDedupKey('CREATOR_DERIVED', 'US', 'price action', neighborhood, 'assignment-day-one');
  const dayTwo = createProposalDedupKey('CREATOR_DERIVED', 'US', 'price action', neighborhood, 'assignment-day-two');

  assert.equal(stable, empty, 'An absent discriminator must preserve the historical key');
  assert.notEqual(dayOne, dayTwo, 'A recurring creator concept must get a new key on the next pilot day');
  assert.equal(dayOne, createProposalDedupKey('CREATOR_DERIVED', 'US', 'price action', neighborhood, 'assignment-day-one'));

  const first = buildFrontierProposal({
    proposalFamily: 'CREATOR_DERIVED',
    country: 'United States',
    concept: 'price action',
    retrievalLane: 'VIDEO',
    sourceFamily: 'creator_derived',
    sourceProvenance: 'creator_metadata:creator-1:price action',
    dedupDiscriminator: 'assignment-day-one',
    expiresAt: '2026-10-24T07:00:00.000Z',
    supportingEvidence: { nativeTerm: 'price action' },
    noveltyRationale: 'Verified-creator follow-up.'
  });
  const second = buildFrontierProposal({
    proposalFamily: 'CREATOR_DERIVED',
    country: 'United States',
    concept: 'price action',
    retrievalLane: 'VIDEO',
    sourceFamily: 'creator_derived',
    sourceProvenance: 'creator_metadata:creator-1:price action',
    dedupDiscriminator: 'assignment-day-two',
    expiresAt: '2026-10-25T07:00:00.000Z',
    supportingEvidence: { nativeTerm: 'price action' },
    noveltyRationale: 'Verified-creator follow-up.'
  });

  assert.notEqual(first.dedupKey, second.dedupKey);
  assert.equal(first.targetNeighborhoodKey, second.targetNeighborhoodKey, 'Both day-specific rows must point at the same governed neighborhood');
});

test('a zero family or global cap generates nothing before querying', async () => {
  assert.deepEqual(await generateCreatorDerivedProposals('US', 0), [],
    'a zero family cap must not fall through to a LIMIT 1 query');
  assert.deepEqual(
    await generateFrontierProposalsForCountry('US', { perFamilyCap: 0, globalCap: 25 }),
    { generated: 0, persisted: 0, proposals: [] },
    'perFamilyCap=0 must not persist one proposal per family'
  );
  assert.deepEqual(
    await generateFrontierProposalsForCountry('US', { perFamilyCap: 5, globalCap: 0 }),
    { generated: 0, persisted: 0, proposals: [] },
    'globalCap=0 must not persist the first proposal'
  );
});

test('creator-derived generator uses the channels schema and governed vocabulary evidence', async () => {
  const source = await import('node:fs').then(fs => fs.readFileSync(
    new URL('./discoveryProposalGenerators.ts', import.meta.url),
    'utf8'
  ));
  assert.match(source, /c\.channel_name/);
  assert.match(source, /extracted_trading_vocabulary/);
  assert.match(source, /extracted_vocabulary_sources/);
  assert.match(source, /v\.id = s\.term_id/);
  assert.match(source, /retrievalLane: 'VIDEO'/);
  assert.match(source, /expiresAt: options\.expiresAt/);
  assert.match(source, /pilotQuotaDay: options\.pilotQuotaDay/);
  assert.match(source, /pilotAssignmentKey: options\.pilotAssignmentKey/);
  assert.match(source, /pilotPolicyVersion: options\.pilotPolicyVersion/);
  assert.match(source, /dedupDiscriminator: options\.pilotAssignmentKey \|\| options\.pilotQuotaDay/);
  assert.doesNotMatch(source, /c\.title/);
});

test('cached generation selection rotates through the batch instead of repeating the first slots', () => {
  const items = ['a', 'b', 'c', 'd'];
  assert.deepEqual(rotateCachedSelection(items, 0, 2), { selected: ['a', 'b'], nextCursor: 2 });
  assert.deepEqual(rotateCachedSelection(items, 2, 2), { selected: ['c', 'd'], nextCursor: 4 });
  assert.deepEqual(rotateCachedSelection(items, 4, 2), { selected: ['a', 'b'], nextCursor: 6 });
  assert.deepEqual(rotateCachedSelection(items, 3, 2), { selected: ['d', 'a'], nextCursor: 5 });
  assert.deepEqual(rotateCachedSelection([], 5, 2), { selected: [], nextCursor: 5 });
  assert.deepEqual(rotateCachedSelection(items, -2, 2), { selected: ['a', 'b'], nextCursor: 2 });
});

test('cached selection is keyed by stable batch identity, not by country alone', () => {
  assert.equal(generationBatchIdentity([]), 'nocache');
  assert.equal(generationBatchIdentity(['b', 'a']), generationBatchIdentity(['a', 'b']));
  assert.notEqual(generationBatchIdentity(['a']), generationBatchIdentity(['b']));
  assert.equal(generationBatchIdentity(['a', 'a']), generationBatchIdentity(['a']));
});

test('selection state is bounded by mode and language signature and resets per batch', () => {
  assert.notEqual(
    generationSelectionKey('OPEN_WORLD', ['en']),
    generationSelectionKey('OPEN_WORLD', ['fr']),
  );
  assert.equal(
    generationSelectionKey('OPEN_WORLD', ['fr', 'en']),
    generationSelectionKey('OPEN_WORLD', ['en', 'fr']),
  );
  assert.equal(cachedSelectionStart({ batch: 'a', cursor: 7 }, 'a'), 7);
  assert.equal(cachedSelectionStart({ batch: 'a', cursor: 7 }, 'b'), 0);
  assert.equal(cachedSelectionStart(undefined, 'a'), 0);
});


test('a negative LLM proposal limit returns no proposals', async () => {
  assert.deepEqual(await generateLlmNativeProposals('France', -1), {
    proposals: [],
    nextSelectionCursors: null,
  });
});


test('materializeGeneratedQueryProposalsForCountry marks candidate memory only after frontier persistence succeeds', async () => {
  const proposal = buildFrontierProposal({
    proposalFamily: 'COUNTRY_NATIVE',
    country: 'Australia',
    preserveCountryIdentity: true,
    language: 'en',
    concept: 'sydney session forex',
    sourceProvenance: 'youtube_autocomplete:sydney session:autocomplete-batch',
    supportingEvidence: {
      nativeTerm: 'sydney session forex',
      sourceProvenanceFamily: 'YOUTUBE_AUTOCOMPLETE',
    },
    confidence: 0.7,
    noveltyRationale: 'Autocomplete candidate.',
  });
  const marked: Array<Record<string, unknown>> = [];
  const settings: unknown[][] = [];
  const baseDeps = {
    generateLlmNative: async () => ({ proposals: [], nextSelectionCursors: null }),
    generateAutocomplete: async () => ({
      proposals: [proposal],
      nextSelectionCursor: { key: 'youtube_autocomplete_prefix_cursor:Australia:en', cursor: 4 },
    }),
    loadGeneratedSurfaceHistory: async () => [],
    markCandidatesFrontierPersisted: async (entries: Array<Record<string, unknown>>) => {
      marked.push(...entries);
      return entries.length;
    },
    setAppSetting: async (...args: unknown[]) => { settings.push(args); },
  };
  const result = await materializeGeneratedQueryProposalsForCountry('Australia', {
    ...baseDeps,
    persistFrontierProposals: async (proposals: unknown[]) => proposals.length,
  });
  assert.equal(result.generated, 1);
  assert.equal(result.persisted, 1);
  assert.deepEqual(marked, [{
    country: 'Australia',
    language: 'en',
    query: 'sydney session forex',
  }]);
  assert.equal(settings.length, 1);

  let markedOnFailure = 0;
  await assert.rejects(
    materializeGeneratedQueryProposalsForCountry('Australia', {
      ...baseDeps,
      persistFrontierProposals: async () => { throw new Error('frontier persistence failed'); },
      markCandidatesFrontierPersisted: async () => { markedOnFailure += 1; return 1; },
      setAppSetting: async () => { throw new Error('cursor must not advance after failure'); },
    }),
    /frontier persistence failed/,
  );
  assert.equal(markedOnFailure, 0, 'a failed frontier write must not mark candidate memory as persisted');
});
