import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRssVideoIds,
  assessRecentDescriptionsCoverage,
  VIDEO_SNIPPETS_MAX_IDS,
  officialHundredUnitFallbackDailyMax,
  consumeOfficialHundredUnitFallbackCall,
  officialHundredUnitFallbackUsedToday,
  resetOfficialHundredUnitFallbackBudgetsForTests,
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

test('chain: RSS media:description wins at zero quota cost', async () => {
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain1', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [
        { videoId: 'v1', description: desc('one') },
        { videoId: 'v2', description: desc('two') },
        { videoId: 'v3', description: desc('three') },
      ],
    }));
  assert.equal(detailed.method, 'rss');
  assert.equal(detailed.items.length, 3);
  assert.equal(detailed.fetchedVideoIds, 0);
});

test('chain: RSS cache hits fill empty feed descriptions at zero quota cost', async () => {
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain1b', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [
        { videoId: 'v1', description: '' },
        { videoId: 'v2', description: '' },
        { videoId: 'v3', description: '' },
      ],
      cachedDescriptions: async () => new Map([['v1', desc('one')], ['v2', desc('two')], ['v3', desc('three')]]),
    }));
  assert.equal(detailed.method, 'rss');
  assert.equal(detailed.cacheHits, 3);
  assert.equal(detailed.fetchedVideoIds, 0);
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
      searchFallback: async () => { searchCalls++; return [{ videoId: 'x', description: desc('search') }]; },
    }));
  assert.equal(detailed.method, 'rss');
  assert.equal(detailed.items.length, 2);
  assert.equal(searchCalls, 0, 'metadata-acquired short descriptions are authoritative; no 100-unit fallback');
});

test('chain: quota-accounting failure from uploads propagates and blocks fallback', async () => {
  const { YouTubeQuotaAccountingError } = await import('./youtubeKeyHealth');
  let searchCalls = 0;
  await assert.rejects(
    runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
      fetchRecentVideoDescriptionsDetailed('UCtestchainacct', {
        quarantineCheck: noQuarantine,
        rssEntries: async () => [],
        uploadsEntries: async () => { throw new YouTubeQuotaAccountingError(1, 'test-key', { cause: new Error('ledger down') }); },
        searchFallback: async () => { searchCalls++; return []; },
      })),
    /quota/i,
  );
  assert.equal(searchCalls, 0);
});

test('chain: RSS failure falls through to uploads and records the winning method', async () => {
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain2', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => { throw new Error('rss unavailable'); },
      uploadsEntries: async () => [
        { videoId: 'v9', description: desc('nine') },
        { videoId: 'v10', description: desc('ten') },
      ],
      cachedDescriptions: async () => new Map(),
    }));
  assert.equal(detailed.method, 'uploads');
  assert.equal(detailed.items.length, 2);
});

test('chain: cache fills empty uploads-entry descriptions at zero cost', async () => {
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain3', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => { throw new Error('rss down'); },
      uploadsEntries: async () => [
        { videoId: 'a', description: '' },
        { videoId: 'e', description: desc('live e') },
        { videoId: 'f', description: desc('live f') },
        { videoId: 'g', description: desc('live g') },
      ],
      cachedDescriptions: async (_cid, ids) => new Map(ids.filter(id => id === 'a').map(id => [id, desc('cached a')])),
    }));
  assert.equal(detailed.method, 'uploads');
  assert.equal(detailed.cacheHits, 1);
  assert.equal(detailed.items.length, 4);
  assert.equal(detailed.fetchedVideoIds, 0, 'entry IDs are authoritative records; no videos.list detail fetch');
});

test('chain: failed final search propagates instead of returning a partial sample as success', async () => {
  await assert.rejects(
    runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
      fetchRecentVideoDescriptionsDetailed('UCtestchain4', {
        quarantineCheck: noQuarantine,
        rssEntries: async () => { throw new Error('rss down'); },
        uploadsEntries: async () => [],
        innertubeEntries: async () => [],
        cachedDescriptions: async () => new Map(),
        searchFallback: async () => { throw new Error('search provider down'); },
      })),
    /search provider down/,
  );
});

test('chain: keyless InnerTube descriptions avoid the 100-unit official fallback', async () => {
  let searchCalls = 0;
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain5', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => { throw new Error('rss down'); },
      uploadsEntries: async () => [],
      innertubeEntries: async () => [
        { videoId: 'it1', description: desc('inner one') },
        { videoId: 'it2', description: desc('inner two') },
      ],
      cachedDescriptions: async () => new Map(),
      searchFallback: async () => { searchCalls++; return [{ videoId: 'x', description: desc('search') }]; },
    }));
  assert.equal(detailed.method, 'innertube');
  assert.equal(detailed.items.length, 2);
  assert.equal(searchCalls, 0);
});

test('chain: failed InnerTube attempt falls through to the official fallback', async () => {
  let searchCalls = 0;
  const detailed = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchain6', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [],
      uploadsEntries: async () => [],
      innertubeEntries: async () => { throw new Error('innertube throttled'); },
      cachedDescriptions: async () => new Map(),
      searchFallback: async () => { searchCalls++; return [{ videoId: 's1', description: desc('official') }]; },
    }));
  assert.equal(detailed.method, 'search');
  assert.equal(detailed.items.length, 1);
  assert.equal(searchCalls, 1);
});

test('official 100-unit fallback budgets are configurable and capped per UTC day', () => {
  const saved = process.env.RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX;
  try {
    assert.equal(officialHundredUnitFallbackDailyMax('recent-videos-search', {}), 50);
    assert.equal(officialHundredUnitFallbackDailyMax('recent-videos-search', { RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX: '0' }), 0);
    assert.equal(officialHundredUnitFallbackDailyMax('enrichment-playlists', { PLAYLIST_SEARCH_FALLBACK_DAILY_MAX: '3' }), 3);
    assert.equal(officialHundredUnitFallbackDailyMax('enrichment-playlists', { PLAYLIST_SEARCH_FALLBACK_DAILY_MAX: 'nonsense' }), 10);
    process.env.RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX = '2';
    resetOfficialHundredUnitFallbackBudgetsForTests();
    const now = Date.parse('2026-12-22T10:00:00Z');
    assert.equal(consumeOfficialHundredUnitFallbackCall('recent-videos-search', now), true);
    assert.equal(consumeOfficialHundredUnitFallbackCall('recent-videos-search', now), true);
    assert.equal(consumeOfficialHundredUnitFallbackCall('recent-videos-search', now), false);
    assert.equal(officialHundredUnitFallbackUsedToday('recent-videos-search', now), 2);
    const nextDay = Date.parse('2026-12-23T00:00:01Z');
    assert.equal(consumeOfficialHundredUnitFallbackCall('recent-videos-search', nextDay), true);
    assert.equal(officialHundredUnitFallbackUsedToday('recent-videos-search', nextDay), 1);
  } finally {
    if (saved === undefined) delete process.env.RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX;
    else process.env.RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX = saved;
    resetOfficialHundredUnitFallbackBudgetsForTests();
  }
});
