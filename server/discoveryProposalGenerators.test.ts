import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFrontierProposal,
  createProposalDedupKey,
  generateCountryNativeProposals,
  generateCreatorDerivedProposals,
  materializeGeneratedQueryProposalsForCountry,
  generateFrontierProposalsForCountry,
  persistFrontierProposals,
  persistFrontierProposalsAccounted,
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
  assert.match(source, /configuredGeminiRoutes\(\)\.length > 0/);
  assert.doesNotMatch(source, /process\.env\.GEMINI_API_KEY\b/);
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
  let settingsOnFailure = 0;
  await assert.rejects(
    materializeGeneratedQueryProposalsForCountry('Australia', {
      ...baseDeps,
      persistFrontierProposals: async () => { throw new Error('frontier persistence failed'); },
      markCandidatesFrontierPersisted: async () => { markedOnFailure += 1; return 1; },
      setAppSetting: async () => {
        settingsOnFailure += 1;
        throw new Error('cursor must not advance after failure');
      },
    }),
    /frontier persistence failed/,
  );
  assert.equal(markedOnFailure, 0, 'a failed frontier write must not mark candidate memory as persisted');
  assert.equal(settingsOnFailure, 0, 'a failed frontier write must not call the settings writer');
});

function proposalFor(country: string, concept: string, sourceProvenance = 'youtube_autocomplete:test:batch') {
  return buildFrontierProposal({
    proposalFamily: 'COUNTRY_NATIVE',
    country,
    preserveCountryIdentity: true,
    language: 'en',
    concept,
    sourceProvenance,
    supportingEvidence: {
      nativeTerm: concept,
      sourceProvenanceFamily: 'YOUTUBE_AUTOCOMPLETE',
    },
    confidence: 0.7,
    noveltyRationale: 'Autocomplete candidate.',
  });
}

test('materializeGeneratedQueryProposalsForCountry marks every accounted confirmed proposal, including unchanged conflicts', async () => {
  const inserted = proposalFor('Australia', 'sydney session forex');
  const unchanged = proposalFor('Australia', 'gold breakout london');
  const skipped = proposalFor('Australia', 'nikkei open range');
  const marked: Array<Record<string, unknown>> = [];
  const settings: unknown[][] = [];
  let onConfirmedCalls = 0;
  const result = await materializeGeneratedQueryProposalsForCountry('Australia', {
    generateLlmNative: async () => ({ proposals: [inserted, unchanged, skipped], nextSelectionCursors: null }),
    generateAutocomplete: async () => ({ proposals: [], nextSelectionCursor: null }),
    loadGeneratedSurfaceHistory: async () => [],
    persistFrontierProposals: async (proposals, _db, options) => {
      assert.equal(proposals.length, 3);
      options?.onConfirmed?.(proposals[0], 0);
      options?.onConfirmed?.(proposals[1], 1);
      onConfirmedCalls += 2;
      return {
        inserted: [proposals[0].dedupKey],
        confirmed: [proposals[0].dedupKey, proposals[1].dedupKey],
        skipped: [proposals[2].dedupKey],
        failed: [],
      };
    },
    markCandidatesFrontierPersisted: async (entries: Array<Record<string, unknown>>) => {
      marked.push(...entries);
      return entries.length;
    },
    setAppSetting: async (...args: unknown[]) => { settings.push(args); },
  });
  assert.equal(onConfirmedCalls, 2);
  assert.equal(result.generated, 3);
  assert.equal(result.persisted, 2);
  assert.deepEqual(marked.map(entry => entry.query), ['sydney session forex', 'gold breakout london']);
  assert.equal(settings.length, 0, 'no cursors were returned by this seam');
});

test('materializeGeneratedQueryProposalsForCountry on partial persistence failure marks only confirmed proposals and leaves cursors unwritten', async () => {
  const first = proposalFor('Australia', 'sydney session forex');
  const second = proposalFor('Australia', 'gold breakout london');
  const marked: Array<Record<string, unknown>> = [];
  let settingsCalls = 0;
  await assert.rejects(
    materializeGeneratedQueryProposalsForCountry('Australia', {
      generateLlmNative: async () => ({ proposals: [first, second], nextSelectionCursors: null }),
      generateAutocomplete: async () => ({
        proposals: [],
        nextSelectionCursor: { key: 'youtube_autocomplete_prefix_cursor:Australia:en', cursor: 4 },
      }),
      loadGeneratedSurfaceHistory: async () => [],
      persistFrontierProposals: async (proposals, _db, options) => {
        options?.onConfirmed?.(proposals[0], 0);
        throw new Error('second proposal failed');
      },
      markCandidatesFrontierPersisted: async (entries: Array<Record<string, unknown>>) => {
        marked.push(...entries);
        return entries.length;
      },
      setAppSetting: async () => { settingsCalls += 1; },
    }),
    /second proposal failed/,
  );
  assert.deepEqual(marked.map(entry => entry.query), ['sydney session forex']);
  assert.equal(settingsCalls, 0, 'a partially failed frontier write must not advance selection cursors');
});

test('materializeGeneratedQueryProposalsForCountry keeps a failed batch cursor while advancing past permanently skipped projection rows', async () => {
  const llmConfirmed = proposalFor('Australia', 'sydney session forex', 'llm_native_query:test:batch');
  const llmUnconfirmed = proposalFor('Australia', 'gold breakout london', 'llm_native_query:test:batch');
  const autoConfirmed = proposalFor('Australia', 'melbourne shares trading', 'youtube_autocomplete:melbourne:batch');
  const llmCursors = { 'OPEN_WORLD:en': { batch: 'llm-batch', cursor: 2 } };
  for (const bucket of ['failed', 'skipped'] as const) {
    const settings: unknown[][] = [];
    const result = await materializeGeneratedQueryProposalsForCountry('Australia', {
      generateLlmNative: async () => ({ proposals: [llmConfirmed, llmUnconfirmed], nextSelectionCursors: llmCursors }),
      generateAutocomplete: async () => ({
        proposals: [autoConfirmed],
        nextSelectionCursor: { key: 'youtube_autocomplete_prefix_cursor:Australia:en', cursor: 4 },
      }),
      loadGeneratedSurfaceHistory: async () => [],
      persistFrontierProposals: async (proposals, _db, options) => {
        assert.equal(proposals.length, 3);
        options?.onConfirmed?.(proposals[0], 0);
        options?.onConfirmed?.(proposals[2], 2);
        return {
          inserted: [proposals[0].dedupKey, proposals[2].dedupKey],
          confirmed: [proposals[0].dedupKey, proposals[2].dedupKey],
          skipped: bucket === 'skipped' ? [proposals[1].dedupKey] : [],
          failed: bucket === 'failed' ? [proposals[1].dedupKey] : [],
        };
      },
      markCandidatesFrontierPersisted: async entries => entries.length,
      setAppSetting: async (...args: unknown[]) => { settings.push(args); },
    });
    assert.equal(result.persisted, 2);
    if (bucket === 'failed') {
      assert.deepEqual(settings, [
        ['youtube_autocomplete_prefix_cursor:Australia:en', '4'],
      ], 'failed LLM rows must keep the cached-batch cursor while the fully confirmed autocomplete batch advances');
    } else {
      assert.deepEqual(settings, [
        ['native_query_generation_selection_cursor:Australia', JSON.stringify(llmCursors)],
        ['youtube_autocomplete_prefix_cursor:Australia:en', '4'],
      ], 'permanently skipped projection rows are accounted for so both cursors advance instead of retrying the identical batch forever');
    }
  }

  const partialSettings: unknown[][] = [];
  await materializeGeneratedQueryProposalsForCountry('Australia', {
    generateLlmNative: async () => ({ proposals: [llmConfirmed, llmUnconfirmed], nextSelectionCursors: llmCursors }),
    generateAutocomplete: async () => ({
      proposals: [autoConfirmed],
      nextSelectionCursor: { key: 'youtube_autocomplete_prefix_cursor:Australia:en', cursor: 4 },
    }),
    loadGeneratedSurfaceHistory: async () => [],
    persistFrontierProposals: async () => 1,
    markCandidatesFrontierPersisted: async entries => entries.length,
    setAppSetting: async (...args: unknown[]) => { partialSettings.push(args); },
  });
  assert.equal(partialSettings.length, 0, 'a legacy partial numeric persistence result has no per-key ownership and must not advance cursors');
});

test('persistFrontierProposalsAccounted reports per-key confirmation, skips invalid projection rows, and leaves missing rows failed', async () => {
  const inserted = proposalFor('Australia', 'sydney session forex');
  const existingConflict = proposalFor('Australia', 'gold breakout london');
  const missing = proposalFor('Australia', 'nikkei open range');
  const skipped = buildFrontierProposal({
    proposalFamily: 'COUNTRY_NATIVE',
    country: 'Japan',
    preserveCountryIdentity: true,
    concept: '日経平均',
    sourceProvenance: 'country_native:projection',
    supportingEvidence: {
      nativeTerm: '日経平均',
      canonicalTermId: 77,
      projectionRevision: '2026-12-01T00:00:00.000Z',
      evidenceRevision: '1',
      nativeEvidenceStatus: 'NATIVE_OBSERVED',
      sourceProvenanceFamily: 'COUNTRY_VOCABULARY',
    },
    noveltyRationale: 'Projection-backed candidate.',
  });
  const insertedKeys = new Set([inserted.dedupKey]);
  const existingKeys = new Set([existingConflict.dedupKey]);
  const client = {
    async query(sql: string) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('FROM country_native_evidence_projections')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM canonical_trading_terms')) return { rows: [{ id: 77 }], rowCount: 1 };
      throw new Error(`unexpected client query: ${sql}`);
    },
    release() {},
  };
  const db = {
    async connect() { return client; },
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('INSERT INTO discovery_neighborhoods')) return { rows: [], rowCount: 1 };
      if (sql.includes('INSERT INTO frontier_discovery_proposals')) {
        const key = String((params as unknown[])[0]);
        return { rows: [], rowCount: insertedKeys.has(key) ? 1 : 0 };
      }
      if (sql.includes('SELECT dedup_key FROM frontier_discovery_proposals')) {
        const keys = (params as unknown[])[0] as string[];
        return {
          rows: keys.filter(key => existingKeys.has(key)).map(dedup_key => ({ dedup_key })),
          rowCount: 1,
        };
      }
      throw new Error(`unexpected db query: ${sql}`);
    },
  };
  const notified: string[] = [];
  const accounted = await persistFrontierProposalsAccounted(
    [inserted, existingConflict, missing, skipped],
    db,
    { onConfirmed: proposal => notified.push(proposal.dedupKey) },
  );
  assert.deepEqual(accounted, {
    inserted: [inserted.dedupKey],
    confirmed: [inserted.dedupKey, existingConflict.dedupKey],
    skipped: [skipped.dedupKey],
    failed: [missing.dedupKey],
  });
  assert.deepEqual(notified, [inserted.dedupKey, existingConflict.dedupKey]);

  // Legacy numeric wrapper counts only rows actually inserted/updated.
  insertedKeys.clear();
  existingKeys.add(inserted.dedupKey);
  assert.equal(await persistFrontierProposals([inserted], db), 0);
});
