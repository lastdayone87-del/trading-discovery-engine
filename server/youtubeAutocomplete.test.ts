import assert from 'node:assert/strict';
import test from 'node:test';
import { autocompletePrefixCursorKey, autocompletePrefixWindow, fetchYouTubeAutocomplete } from './youtubeAutocomplete';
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
  assert.ok(requestedLimit >= 20, `generator must be asked for at least the proposal slice, got ${requestedLimit}`);
  assert.equal(result.proposals.length, 20);
  assert.deepEqual(result.proposals.map(proposal => proposal.concept), candidates.slice(0, 20).map(candidate => candidate.query));
  assert.equal(result.nextSelectionCursor, null);
});
