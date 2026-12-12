import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRssVideoIds,
  assessRecentDescriptionsCoverage,
  VIDEO_SNIPPETS_MAX_IDS,
} from './youtube';

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
  <entry><yt:videoId>vid001</yt:videoId><title>First</title></entry>
  <entry><yt:videoId>vid002</yt:videoId><title>Second</title></entry>
  <entry><yt:videoId>vid001</yt:videoId><title>Duplicate</title></entry>
  <entry><yt:videoId>vid003</yt:videoId><title>Third</title></entry>
</feed>`;

test('parseRssVideoIds extracts unique IDs in feed order with a limit', () => {
  assert.deepEqual(parseRssVideoIds(RSS), ['vid001', 'vid002', 'vid003']);
  assert.deepEqual(parseRssVideoIds(RSS, 2), ['vid001', 'vid002']);
  assert.deepEqual(parseRssVideoIds('<feed></feed>'), []);
  assert.deepEqual(parseRssVideoIds(''), []);
});

test('coverage gate passes on metadata acquired (authoritative short descriptions count)', () => {
  const items = (descs: string[]) => descs.map(description => ({ videoId: 'x', description }));
  assert.equal(assessRecentDescriptionsCoverage(items(['a'.repeat(30), 'b'.repeat(30)]), 4).coverageOk, true);
  assert.equal(assessRecentDescriptionsCoverage(items(['a'.repeat(30)]), 4).coverageOk, false);
  // Short/empty descriptions are authoritative when metadata was acquired
  // for >=50% of IDs (Shorts/sparse creators must not burn fallbacks).
  assert.equal(assessRecentDescriptionsCoverage(items(['short', 'also short']), 4).coverageOk, true);
  assert.equal(assessRecentDescriptionsCoverage(items(['short', 'also short']), 4).withDescription, 0);
  assert.equal(assessRecentDescriptionsCoverage([], 0).coverageOk, false);
  assert.equal(assessRecentDescriptionsCoverage(items(['a'.repeat(21)]), 1).coverageOk, true);
  // Explicit metadata count overrides item count when callers track it.
  assert.equal(assessRecentDescriptionsCoverage([], 4, 3).coverageOk, true);
});

test('videos.list per-request ID cap matches the API maximum of 50', () => {
  assert.equal(VIDEO_SNIPPETS_MAX_IDS, 50);
});

import { fetchRecentVideoDescriptionsDetailed } from './youtube';
import { runWithOfficialYouTubeQuotaOrigin } from './officialYouTubeQuotaFence';

const desc = (text: string) => text.repeat(8);
const noQuarantine = async () => {};

test('chain: RSS media:description wins at zero quota cost without videos.list', async () => {
  let snippetCalls = 0;
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain1', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [
        { videoId: 'v1', description: desc('one') },
        { videoId: 'v2', description: desc('two') },
        { videoId: 'v3', description: desc('three') },
      ],
      fetchSnippets: async () => { snippetCalls++; return []; },
    }));
  assert.equal(detailed.method, 'rss');
  assert.equal(detailed.items.length, 3);
  assert.equal(snippetCalls, 0, 'RSS descriptions must not trigger videos.list');
});

test('chain: RSS cache hits win at zero fetch cost', async () => {
  let snippetCalls = 0;
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain1b', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [
        { videoId: 'v1', description: '' },
        { videoId: 'v2', description: '' },
        { videoId: 'v3', description: '' },
      ],
      cachedDescriptions: async () => new Map([['v1', desc('one')], ['v2', desc('two')], ['v3', desc('three')]]),
      fetchSnippets: async () => { snippetCalls++; return []; },
    }));
  assert.equal(detailed.method, 'rss');
  assert.equal(detailed.cacheHits, 3);
  assert.equal(snippetCalls, 0);
});

test('chain: authoritative short descriptions pass coverage without fallback burn', async () => {
  let searchCalls = 0;
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchainshorts', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [
        { videoId: 's1', description: 'short one' },
        { videoId: 's2', description: '' },
        { videoId: 's3', description: 'tiny' },
        { videoId: 's4', description: '' },
      ],
      uploadsEntries: async () => { throw new Error('uploads must not be reached'); },
      cachedDescriptions: async () => new Map(),
      fetchSnippets: async (ids) => ids.map(id => ({ videoId: id, description: '' })),
      searchFallback: async () => { searchCalls++; return [{ videoId: 'x', description: desc('search') }]; },
    }));
  assert.equal(detailed.method, 'rss');
  assert.equal(searchCalls, 0, 'metadata-acquired short descriptions are authoritative; no 100-unit fallback');
});

test('chain: quota-accounting failure from videos.list propagates and blocks fallback', async () => {
  const { YouTubeQuotaAccountingError } = await import('./youtubeKeyHealth');
  let searchCalls = 0;
  await assert.rejects(
    runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
      fetchRecentVideoDescriptionsDetailed('UCtestchainacct', {
        quarantineCheck: noQuarantine,
        rssEntries: async () => [{ videoId: 'v1', description: '' }],
        uploadsEntries: async () => [],
        fetchSnippets: async () => { throw new YouTubeQuotaAccountingError(1, 'test-key', { cause: new Error('ledger down') }); },
        searchFallback: async () => { searchCalls++; return []; },
      })),
    /quota/i,
  );
  assert.equal(searchCalls, 0);
});

test('chain: RSS coverage failure falls through to uploads and records the winning method', async () => {
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain2', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => { throw new Error('rss unavailable'); },
      uploadsEntries: async () => [
        { videoId: 'v9', description: desc('nine') },
        { videoId: 'v10', description: desc('ten') },
      ],
      cachedDescriptions: async () => new Map(),
      // videos.list fails for the RSS-missing IDs; uploads entries carry descriptions directly.
      fetchSnippets: async () => [],
    }));
  assert.equal(detailed.method, 'uploads');
  assert.equal(detailed.items.length, 2);
});

test('chain: snippets fetched under RSS are reused for overlapping uploads IDs', async () => {
  const fetchArgs: string[][] = [];
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain3', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [
        { videoId: 'a', description: desc('only a') },
        { videoId: 'b', description: '' },
        { videoId: 'c', description: '' },
        { videoId: 'd', description: '' },
      ],
      uploadsEntries: async () => [
        { videoId: 'a', description: '' },
        { videoId: 'e', description: '' },
        { videoId: 'f', description: '' },
        { videoId: 'g', description: '' },
      ],
      cachedDescriptions: async () => new Map(),
      fetchSnippets: async (ids) => {
        fetchArgs.push([...ids]);
        if (ids.includes('b')) return [{ videoId: 'a', description: desc('only a') }];
        return ids.map(id => ({ videoId: id, description: desc('live ' + id) }));
      },
    }));
  // RSS: entry 'a' resolved from the feed; b/c/d fetch returns no records
  // for them, so they are NOT acquired and coverage fails -> uploads.
  // Snippet for 'a' fetched during the RSS attempt lands in the shared map;
  // the uploads attempt must not refetch it (only e/f/g are requested).
  assert.equal(detailed.method, 'uploads');
  assert.deepEqual(fetchArgs[0], ['b', 'c', 'd']);
  assert.deepEqual(fetchArgs[1], ['e', 'f', 'g']);
});

test('chain: failed final search propagates instead of returning a partial sample as success', async () => {
  await assert.rejects(
    runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
      fetchRecentVideoDescriptionsDetailed('UCtestchain4', {
        quarantineCheck: noQuarantine,
        rssEntries: async () => { throw new Error('rss down'); },
        uploadsEntries: async () => [],
        cachedDescriptions: async () => new Map(),
        fetchSnippets: async () => [],
        searchFallback: async () => { throw new Error('search provider down'); },
      })),
    /search provider down/,
  );
});
