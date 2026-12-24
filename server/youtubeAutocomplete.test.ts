import assert from 'node:assert/strict';
import test from 'node:test';
import { autocompletePrefixCursorKey, autocompletePrefixWindow, fetchYouTubeAutocomplete, generateAutocompleteQueries } from './youtubeAutocomplete';
import { generateAutocompleteProposals } from './discoveryProposalGenerators';

test('YouTube autocomplete sends language and region and parses suggestions', async () => {
  let called = '';
  const suggestions = await fetchYouTubeAutocomplete('dax', {
    language: 'de',
    regionCode: 'DE',
    fetchImpl: (async (url: string) => {
      called = String(url);
      return new Response(JSON.stringify(['dax', ['dax trading', 'dax analyse heute', 'DAX live']]), { status: 200 });
    }) as typeof fetch,
  });
  assert.deepEqual(suggestions, ['dax trading', 'dax analyse heute', 'DAX live']);
  assert.match(called, /ie=utf-8/);
  assert.match(called, /oe=utf-8/);
  assert.match(called, /hl=de/);
  assert.match(called, /gl=DE/);
  assert.match(called, /ds=yt/);
});

test('autocomplete honors a non-UTF-8 response charset', async () => {
  const payload = '["dax",["dax grüße"]]';
  const latin1 = Uint8Array.from(payload, character => character.charCodeAt(0) & 0xff);
  const suggestions = await fetchYouTubeAutocomplete('dax', {
    language: 'de',
    regionCode: 'DE',
    fetchImpl: (async () => new Response(latin1, {
      status: 200,
      headers: { 'content-type': 'application/json; charset="iso-8859-1"' },
    })) as typeof fetch,
  });
  assert.deepEqual(suggestions, ['dax grüße']);
});

test('autocomplete failure is a cache miss, not discovery failure', async () => {
  const suggestions = await fetchYouTubeAutocomplete('forex', {
    language: 'fr',
    regionCode: 'FR',
    fetchImpl: (async () => { throw new Error('network'); }) as typeof fetch,
  });
  assert.deepEqual(suggestions, []);
});


test('a negative proposal limit returns no proposals before any provider or DB work', async () => {
  let providerCalls = 0;
  const result = await generateAutocompleteProposals('France', -1, {
    generateAutocomplete: (async () => {
      providerCalls += 1;
      throw new Error('provider must not run for a negative limit');
    }) as typeof import('./youtubeAutocomplete').generateAutocompleteQueries,
  });
  assert.deepEqual(result, { proposals: [], nextSelectionCursor: null });
  assert.equal(providerCalls, 0);
});


test('autocomplete prefix rotation is tracked per language', () => {
  assert.notEqual(
    autocompletePrefixCursorKey('Canada', 'en'),
    autocompletePrefixCursorKey('Canada', 'fr'),
  );
  assert.match(autocompletePrefixCursorKey('Canada', 'fr'), /Canada:fr$/);
});


test('prefix rotation keeps independent offsets per language across turns', () => {
  const prefixes = Array.from({ length: 40 }, (_, index) => `prefix-${index}`);
  const cursors = new Map<string, number>();
  const turn = (language: string) => {
    const key = autocompletePrefixCursorKey('Canada', language);
    const cursor = cursors.get(key) ?? 0;
    const window = autocompletePrefixWindow({ country: 'Canada', language, prefixes, cursor, limit: 20 });
    cursors.set(window.key, cursor + window.prefixes.length);
    return window.prefixes;
  };
  const englishFirst = turn('en');
  const frenchFirst = turn('fr');
  const englishSecond = turn('en');
  assert.deepEqual(englishFirst, prefixes.slice(0, 20));
  assert.deepEqual(frenchFirst, prefixes.slice(0, 20));
  assert.deepEqual(englishSecond, prefixes.slice(20, 40));
});

test('autocomplete proposals surface the full requested slice from the generator pool without a stale cross-window cursor', async () => {
  const candidates = Array.from({ length: 30 }, (_, index) => ({
    query: `forex strategy ${index}`,
    language: 'en',
    intent: 'strategy',
    confidence: 0.7,
    source: 'AUTOCOMPLETE' as const,
    mode: 'REAL_SIGNAL' as const,
    provider: 'youtube-autocomplete',
    model: null,
    promptVersion: 'youtube-autocomplete-v1',
    batchId: `batch-${index}`,
    persona: null,
    scenario: 'autocomplete prefix: forex',
    provenance: {
      source: 'AUTOCOMPLETE' as const,
      mode: 'REAL_SIGNAL' as const,
      provider: 'youtube-autocomplete',
      model: null,
      promptVersion: 'youtube-autocomplete-v1',
      batchId: `batch-${index}`,
      country: 'Australia',
      language: 'en',
      persona: null,
      scenario: 'autocomplete prefix: forex',
      prefix: 'forex',
      generatedAt: '2026-12-01T00:00:00.000Z',
    },
  }));
  let requestedLimit = 0;
  const result = await generateAutocompleteProposals('Australia', 20, {
    generateAutocomplete: (async (input: { limit?: number }) => {
      requestedLimit = input.limit ?? 0;
      return { candidates, prefixesAttempted: 2, cacheHits: 0 };
    }) as typeof import('./youtubeAutocomplete').generateAutocompleteQueries,
  });
  assert.equal(requestedLimit, 20, 'generator must be asked for exactly the proposal consumption limit');
  assert.equal(result.proposals.length, 20);
  assert.deepEqual(result.proposals.map(proposal => proposal.concept), candidates.slice(0, 20).map(candidate => candidate.query));
  assert.equal(result.nextSelectionCursor, null);
});


test('autocomplete non-positive limits return before database, cache, cursor, or provider side effects', async () => {
  let sideEffects = 0;
  const fail = (name: string) => async () => {
    sideEffects += 1;
    throw new Error(`${name} must not run for a non-positive autocomplete limit`);
  };
  const deps = {
    assertCountryAllowed: fail('assertCountryAllowed'),
    getAppSetting: fail('getAppSetting'),
    setAppSetting: fail('setAppSetting'),
    getQueriesByCountry: fail('getQueriesByCountry'),
    getCandidateMemory: fail('getCandidateMemory'),
    getCountryVocabularies: fail('getCountryVocabularies'),
    getGenerationBatch: fail('getGenerationBatch'),
    upsertGenerationBatch: fail('upsertGenerationBatch'),
    rememberQueryCandidates: fail('rememberQueryCandidates'),
  } as unknown as Parameters<typeof generateAutocompleteQueries>[1];
  let providerCalls = 0;
  for (const limit of [0, -1, -100, 0.9]) {
    const result = await generateAutocompleteQueries({
      country: 'Australia',
      limit,
      fetchAutocomplete: (async () => {
        providerCalls += 1;
        return [];
      }) as typeof fetchYouTubeAutocomplete,
    }, deps);
    assert.deepEqual(result, { candidates: [], prefixesAttempted: 0, cacheHits: 0 });
  }
  assert.equal(providerCalls, 0);
  assert.equal(sideEffects, 0);
});

test('autocomplete returns and persists only accepted candidates up to the requested limit across prefixes', async () => {
  const settings = new Map<string, string>([
    ['youtube_autocomplete_enabled', 'true'],
    ['youtube_autocomplete_cursor:Australia', '0'],
    ['youtube_autocomplete_last_attempt:Australia', ''],
    ['youtube_autocomplete_interval_minutes', ''],
    ['youtube_autocomplete_prefix_cursor:Australia:en', '0'],
  ]);
  const writes: Array<[string, string]> = [];
  const persistedRows: Array<Record<string, any>> = [];
  const fetched: string[] = [];
  const deps = {
    assertCountryAllowed: async () => undefined,
    getAppSetting: async (key: string, fallback: string) => settings.get(key) ?? fallback,
    setAppSetting: async (key: string, value: string) => {
      settings.set(key, value);
      writes.push([key, value]);
    },
    getQueriesByCountry: async () => [],
    getCandidateMemory: async () => [],
    getCountryVocabularies: async () => [{
      country: 'Australia',
      native_trading_terminology: ['sydney session', 'melbourne shares'],
      popular_instruments: [],
      local_market_phrases: [],
      common_content_format_names: [],
    }],
    getGenerationBatch: async () => null,
    upsertGenerationBatch: async () => undefined,
    rememberQueryCandidates: async (rows: Array<Record<string, any>>) => {
      persistedRows.push(...rows);
      return rows.length;
    },
  } as unknown as Parameters<typeof generateAutocompleteQueries>[1];

  const result = await generateAutocompleteQueries({
    country: 'Australia',
    limit: 2,
    fetchAutocomplete: (async (prefix: string) => {
      fetched.push(prefix);
      if (prefix === 'sydney session') return ['sydney forex breakout'];
      if (prefix === 'melbourne shares') {
        return ['melbourne shares trading', 'melbourne shares crypto', 'melbourne shares options'];
      }
      return [];
    }) as typeof fetchYouTubeAutocomplete,
  }, deps);

  assert.deepEqual(fetched, ['sydney session', 'melbourne shares']);
  assert.equal(result.prefixesAttempted, 2);
  assert.equal(result.candidates.length, 2);
  assert.deepEqual(result.candidates.map(candidate => candidate.query), [
    'sydney forex breakout',
    'melbourne shares trading',
  ]);
  const proposedRows = persistedRows.filter(row => row.status === 'PROPOSED');
  assert.equal(proposedRows.length, 2, 'persisted PROPOSED rows must not exceed the requested consumption limit');
  assert.deepEqual(proposedRows.map(row => row.query), [
    'sydney forex breakout',
    'melbourne shares trading',
  ]);
  assert.equal(persistedRows.some(row => row.query === 'melbourne shares crypto'), false);
  assert.equal(persistedRows.some(row => row.query === 'melbourne shares options'), false);
  assert.ok(writes.some(([key, value]) => key === 'youtube_autocomplete_prefix_cursor:Australia:en' && value === '2'),
    'prefix cursor advances past the processed prefix window');
});

test('autocomplete advances through cached prefix suggestions across turns and skips rejected or already-proposed rows', async () => {
  const words = ['breakout', 'reversal', 'trend', 'momentum', 'scalping', 'swing', 'intraday', 'overnight', 'london', 'newyork', 'tokyo', 'sydney', 'fibonacci', 'support', 'resistance', 'range', 'channel', 'volume', 'volatility', 'correlation', 'hedging', 'leverage', 'carry', 'news', 'session'];
  const suggestions = ['forex rejected strategy', ...words.map(word => `forex ${word} strategy`)];
  const settings = new Map<string, string>([
    ['youtube_autocomplete_enabled', 'true'],
    ['youtube_autocomplete_cursor:Australia', '0'],
    ['youtube_autocomplete_last_attempt:Australia', ''],
    ['youtube_autocomplete_interval_minutes', ''],
    ['youtube_autocomplete_prefix_cursor:Australia:en', '0'],
  ]);
  const memory = new Map<string, Record<string, any>>([[
    'forex rejected strategy',
    {
      country: 'Australia',
      language: 'en',
      source: 'AUTOCOMPLETE',
      mode: 'REAL_SIGNAL',
      normalizedQuery: 'forex rejected strategy',
      semanticKey: 'forex rejected strategy',
      status: 'REJECTED',
      reasonCodes: ['GATE_NO_TRADING_SEMANTICS'],
      batchKey: 'prior-batch',
      metadata: { prefix: 'forex' },
      firstSeenAt: '2026-12-01T00:00:00.000Z',
      lastSeenAt: '2026-12-01T00:00:00.000Z',
    },
  ]]);
  const rank: Record<string, number> = { GENERATED: 0, DUPLICATE: 1, REJECTED: 2, PROPOSED: 3, ADMITTED: 4 };
  let providerCalls = 0;
  const deps = {
    assertCountryAllowed: async () => undefined,
    getAppSetting: async (key: string, fallback: string) => settings.get(key) ?? fallback,
    setAppSetting: async (key: string, value: string) => { settings.set(key, value); },
    getQueriesByCountry: async () => [],
    getCandidateMemory: async () => [...memory.values()],
    getCountryVocabularies: async () => [{
      country: 'Australia',
      native_trading_terminology: ['forex'],
      popular_instruments: [],
      local_market_phrases: [],
      common_content_format_names: [],
    }],
    getGenerationBatch: async () => ({
      suggestions,
      prefix: 'forex',
      regionCode: 'AU',
      generatedAt: '2026-12-01T00:00:00.000Z',
    }),
    upsertGenerationBatch: async () => { throw new Error('cached batch must not be rewritten'); },
    rememberQueryCandidates: async (rows: Array<Record<string, any>>) => {
      for (const row of rows) {
        const normalized = String(row.query).normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');
        const previous = memory.get(normalized);
        const status = previous && rank[previous.status] > rank[row.status] ? previous.status : row.status;
        const metadata = { ...(previous?.metadata || {}), ...(row.metadata || {}) };
        // Simulate the production materializer marking a successful frontier
        // persistence after the generator turn completes. Duplicate-rejection
        // rows below merge metadata and must not clear that marker.
        if (status === 'PROPOSED') metadata.frontierPersistedAt ??= '2026-12-01T00:00:00.000Z';
        memory.set(normalized, {
          country: row.country,
          language: row.language,
          source: row.source,
          mode: row.mode,
          normalizedQuery: normalized,
          semanticKey: normalized,
          status,
          reasonCodes: status === row.status ? (row.reasonCodes || []) : (previous?.reasonCodes || []),
          batchKey: row.batchKey,
          metadata,
          firstSeenAt: previous?.firstSeenAt || '2026-12-01T00:00:00.000Z',
          lastSeenAt: '2026-12-01T00:00:00.000Z',
        });
      }
      return rows.length;
    },
  } as unknown as Parameters<typeof generateAutocompleteQueries>[1];
  const runTurn = async () => {
    settings.set('youtube_autocomplete_last_attempt:Australia', '');
    return generateAutocompleteQueries({
      country: 'Australia',
      limit: 20,
      fetchAutocomplete: (async () => {
        providerCalls += 1;
        return [];
      }) as typeof fetchYouTubeAutocomplete,
    }, deps);
  };

  const first = await runTurn();
  assert.equal(first.cacheHits, 1);
  assert.equal(first.candidates.length, 20);
  assert.deepEqual(first.candidates.map(candidate => candidate.query), words.slice(0, 20).map(word => `forex ${word} strategy`));

  const second = await runTurn();
  assert.equal(second.cacheHits, 1, 'turn two must reuse the cached prefix batch');
  assert.equal(second.candidates.length, 5);
  assert.deepEqual(second.candidates.map(candidate => candidate.query), words.slice(20).map(word => `forex ${word} strategy`));
  assert.equal(memory.get('forex breakout strategy')?.status, 'PROPOSED', 'accepted proposal status must not be downgraded by duplicate rejections');
  assert.equal(memory.get('forex rejected strategy')?.status, 'REJECTED');

  const third = await runTurn();
  assert.equal(third.candidates.length, 0, 'exhausted prefix memory must not re-propose already returned suggestions');
  assert.equal(providerCalls, 0, 'cached prefix batches must not hit the provider');

  assert.equal(memory.size, 26);
  assert.equal([...memory.values()].filter(row => row.status === 'PROPOSED').length, 25);
  assert.ok([...memory.values()].filter(row => row.status === 'PROPOSED').every(row => row.batchKey), 'proposed rows keep their batch key');
});


test('unpersisted PROPOSED autocomplete memory does not suppress retries until frontier persistence is marked', async () => {
  const settings = new Map<string, string>([
    ['youtube_autocomplete_enabled', 'true'],
    ['youtube_autocomplete_cursor:Australia', '0'],
    ['youtube_autocomplete_last_attempt:Australia', ''],
    ['youtube_autocomplete_interval_minutes', ''],
    ['youtube_autocomplete_prefix_cursor:Australia:en', '0'],
  ]);
  const memory = new Map<string, Record<string, any>>();
  const persisted: Array<Record<string, any>> = [];
  const deps = {
    assertCountryAllowed: async () => undefined,
    getAppSetting: async (key: string, fallback: string) => settings.get(key) ?? fallback,
    setAppSetting: async (key: string, value: string) => { settings.set(key, value); },
    getQueriesByCountry: async () => [],
    getCandidateMemory: async () => [...memory.values()],
    getCountryVocabularies: async () => [{
      country: 'Australia',
      native_trading_terminology: ['forex'],
      popular_instruments: [],
      local_market_phrases: [],
      common_content_format_names: [],
    }],
    getGenerationBatch: async () => ({
      suggestions: ['forex breakout strategy'],
      prefix: 'forex',
      regionCode: 'AU',
      generatedAt: '2026-12-01T00:00:00.000Z',
    }),
    upsertGenerationBatch: async () => undefined,
    rememberQueryCandidates: async (rows: Array<Record<string, any>>) => {
      for (const row of rows) {
        if (row.status !== 'PROPOSED') continue;
        persisted.push(row);
        const normalized = String(row.query).normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');
        const previous = memory.get(normalized);
        memory.set(normalized, {
          country: row.country,
          language: row.language,
          source: row.source,
          mode: row.mode,
          normalizedQuery: normalized,
          semanticKey: normalized,
          status: 'PROPOSED',
          reasonCodes: [],
          batchKey: row.batchKey,
          metadata: { ...(previous?.metadata || {}), ...(row.metadata || {}) },
          firstSeenAt: previous?.firstSeenAt || '2026-12-01T00:00:00.000Z',
          lastSeenAt: '2026-12-01T00:00:00.000Z',
        });
      }
      return rows.length;
    },
  } as unknown as Parameters<typeof generateAutocompleteQueries>[1];
  const runTurn = async () => {
    settings.set('youtube_autocomplete_last_attempt:Australia', '');
    return generateAutocompleteQueries({
      country: 'Australia',
      limit: 20,
      fetchAutocomplete: (async () => { throw new Error('cached batch must be used'); }) as typeof fetchYouTubeAutocomplete,
    }, deps);
  };

  const first = await runTurn();
  assert.equal(first.candidates.length, 1, 'first turn proposes the candidate before frontier persistence');
  assert.equal(persisted.length, 1);
  // Frontier persistence failed/interrupted: no marker was written, so the
  // PROPOSED memory row must not suppress its own retry on the next turn.
  const retry = await runTurn();
  assert.deepEqual(retry.candidates.map(candidate => candidate.query), ['forex breakout strategy'],
    'an unmarked PROPOSED row must be retried');
  assert.equal(persisted.length, 2);

  // A row promoted from stranded memory by an older worker carries the
  // transaction-confirmed strandedPromotion marker without frontierPersistedAt.
  const stored = memory.get('forex breakout strategy')!;
  stored.metadata = {
    ...(stored.metadata || {}),
    strandedPromotion: {
      cohort: 'stranded_candidate_memory_stage0',
      batchId: 'legacy-batch',
      promotedAt: '2026-12-01T01:00:00.000Z',
      dedupKey: 'legacy-dedup-key',
    },
  };
  const legacyPromoted = await runTurn();
  assert.equal(legacyPromoted.candidates.length, 0,
    'confirmed legacy strandedPromotion PROPOSED memory must suppress duplicates');

  // Removing the confirmation fields (including an empty/malformed marker)
  // makes the row retryable again.
  stored.metadata.strandedPromotion = {};
  const emptyMarker = await runTurn();
  assert.equal(emptyMarker.candidates.length, 1,
    'an empty strandedPromotion marker is not confirmation and must remain retryable');
  assert.equal(persisted.length, 3);
  const refreshedAfterRetry = memory.get('forex breakout strategy')!;
  delete refreshedAfterRetry.metadata.strandedPromotion;
  const retriedAgain = await runTurn();
  assert.equal(retriedAgain.candidates.length, 1,
    'only confirmed PROPOSED rows suppress retries');
  assert.equal(persisted.length, 4);

  // Once frontier persistence succeeds and marks the memory row, the same
  // candidate is suppressed as already materialized.
  const refreshed = memory.get('forex breakout strategy')!;
  refreshed.metadata = {
    ...(refreshed.metadata || {}),
    frontierPersistedAt: '2026-12-01T01:00:00.000Z',
  };
  const third = await runTurn();
  assert.equal(third.candidates.length, 0, 'frontier-persisted PROPOSED memory must suppress duplicates');
});

test('suggestions after the request limit fills are not persisted as duplicate rejections', async () => {
  const suggestions = ['forex breakout strategy', 'forex swing strategy', 'swing forex strategy'];
  const settings = new Map<string, string>([
    ['youtube_autocomplete_enabled', 'true'],
    ['youtube_autocomplete_cursor:Australia', '0'],
    ['youtube_autocomplete_last_attempt:Australia', ''],
    ['youtube_autocomplete_interval_minutes', ''],
    ['youtube_autocomplete_prefix_cursor:Australia:en', '0'],
  ]);
  const memory = new Map<string, Record<string, any>>();
  const rank: Record<string, number> = { GENERATED: 0, DUPLICATE: 1, REJECTED: 2, PROPOSED: 3, ADMITTED: 4 };
  const persistedRows: Array<Record<string, any>> = [];
  const deps = {
    assertCountryAllowed: async () => undefined,
    getAppSetting: async (key: string, fallback: string) => settings.get(key) ?? fallback,
    setAppSetting: async (key: string, value: string) => { settings.set(key, value); },
    getQueriesByCountry: async () => [],
    getCandidateMemory: async () => [...memory.values()],
    getCountryVocabularies: async () => [{
      country: 'Australia',
      native_trading_terminology: ['forex'],
      popular_instruments: [],
      local_market_phrases: [],
      common_content_format_names: [],
    }],
    getGenerationBatch: async () => ({
      suggestions,
      prefix: 'forex',
      regionCode: 'AU',
      generatedAt: '2026-12-01T00:00:00.000Z',
    }),
    upsertGenerationBatch: async () => undefined,
    rememberQueryCandidates: async (rows: Array<Record<string, any>>) => {
      persistedRows.push(...rows);
      for (const row of rows) {
        const normalized = String(row.query).normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');
        const previous = memory.get(normalized);
        const status = previous && rank[previous.status] > rank[row.status] ? previous.status : row.status;
        const metadata = { ...(previous?.metadata || {}), ...(row.metadata || {}) };
        if (status === 'PROPOSED') metadata.frontierPersistedAt ??= '2026-12-01T00:00:00.000Z';
        memory.set(normalized, {
          country: row.country,
          language: row.language,
          source: row.source,
          mode: row.mode,
          normalizedQuery: normalized,
          semanticKey: normalized,
          status,
          reasonCodes: status === row.status ? (row.reasonCodes || []) : (previous?.reasonCodes || []),
          batchKey: row.batchKey,
          metadata,
          firstSeenAt: previous?.firstSeenAt || '2026-12-01T00:00:00.000Z',
          lastSeenAt: '2026-12-01T00:00:00.000Z',
        });
      }
      return rows.length;
    },
  } as unknown as Parameters<typeof generateAutocompleteQueries>[1];
  const runTurn = async () => {
    settings.set('youtube_autocomplete_last_attempt:Australia', '');
    return generateAutocompleteQueries({
      country: 'Australia',
      limit: 1,
      fetchAutocomplete: (async () => { throw new Error('cached batch must be used'); }) as typeof fetchYouTubeAutocomplete,
    }, deps);
  };

  const first = await runTurn();
  assert.deepEqual(first.candidates.map(candidate => candidate.query), ['forex breakout strategy']);
  assert.equal(persistedRows.some(row => row.status === 'REJECTED'), false,
    'rejections after the single available slot must not be persisted');
  assert.deepEqual([...memory.values()].map(row => row.status), ['PROPOSED']);

  const second = await runTurn();
  assert.deepEqual(second.candidates.map(candidate => candidate.query), ['forex swing strategy'],
    'the unconsumed representative must remain available on the next turn');
  assert.equal(persistedRows.some(row => row.status === 'REJECTED' && row.query === 'swing forex strategy'), false,
    'the duplicate of the newly consumed representative must not suppress it either');
});
