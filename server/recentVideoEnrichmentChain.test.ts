import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRssVideoIds,
  assessRecentDescriptionsCoverage,
  VIDEO_SNIPPETS_MAX_IDS,
  officialHundredUnitFallbackDailyMax,
  reserveOfficialHundredUnitFallbackCall,
  releaseOfficialHundredUnitFallbackCall,
  officialHundredUnitFallbackUsedToday,
  OfficialHundredUnitFallbackCapError,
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

test('official 100-unit fallback budgets are configurable and durably capped per Pacific quota day', async () => {
  const saved = process.env.RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX;
  const settings = new Map<string, string>();
  const statements: string[] = [];
  const db = {
    query: async (text: string, values?: unknown[]) => {
      statements.push(text);
      if (text.includes('INSERT INTO app_settings')) {
        const [key, max] = values as [string, number];
        const current = settings.get(key);
        if (current === undefined) {
          settings.set(key, '1');
          return { rows: [{ setting_value: '1' }] };
        }
        const used = Number(current);
        if (/^[0-9]+$/.test(current) && used < max) {
          settings.set(key, String(used + 1));
          return { rows: [{ setting_value: String(used + 1) }] };
        }
        return { rows: [] };
      }
      if (text.includes('SELECT setting_value FROM app_settings')) {
        const value = settings.get(String(values?.[0]));
        return { rows: value === undefined ? [] : [{ setting_value: value }] };
      }
      if (text.includes('UPDATE app_settings') && text.includes('::bigint - 1')) {
        const key = String(values?.[0]);
        const current = settings.get(key);
        if (current !== undefined && /^[0-9]+$/.test(current) && Number(current) > 0) {
          settings.set(key, String(Number(current) - 1));
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      return { rows: [] };
    },
  };
  try {
    assert.equal(officialHundredUnitFallbackDailyMax('recent-videos-search', {}), 50);
    assert.equal(officialHundredUnitFallbackDailyMax('recent-videos-search', { RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX: '0' }), 0);
    assert.equal(officialHundredUnitFallbackDailyMax('enrichment-playlists', { PLAYLIST_SEARCH_FALLBACK_DAILY_MAX: '3' }), 3);
    assert.equal(officialHundredUnitFallbackDailyMax('enrichment-playlists', { PLAYLIST_SEARCH_FALLBACK_DAILY_MAX: 'nonsense' }), 10);
    // A disabled cap must not reserve or touch shared state.
    const disabled = await reserveOfficialHundredUnitFallbackCall('recent-videos-search', {
      dailyMax: 0, nowMs: Date.parse('2026-12-22T10:00:00Z'), db,
    });
    assert.equal(disabled.allowed, false);
    assert.equal(statements.length, 0);
    process.env.RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX = '2';
    const now = Date.parse('2026-12-22T10:00:00Z'); // 02:00 Pacific on Dec 22
    assert.equal((await reserveOfficialHundredUnitFallbackCall('recent-videos-search', { nowMs: now, db })).allowed, true);
    assert.equal((await reserveOfficialHundredUnitFallbackCall('recent-videos-search', { nowMs: now, db })).allowed, true);
    assert.equal((await reserveOfficialHundredUnitFallbackCall('recent-videos-search', { nowMs: now, db })).allowed, false);
    assert.equal(await officialHundredUnitFallbackUsedToday('recent-videos-search', { nowMs: now, db }), 2);
    // UTC midnight is still the same Pacific quota day (16:00 Dec 22): no reset.
    const utcMidnight = Date.parse('2026-12-23T00:00:01Z');
    assert.equal((await reserveOfficialHundredUnitFallbackCall('recent-videos-search', { nowMs: utcMidnight, db })).allowed, false);
    assert.equal(await officialHundredUnitFallbackUsedToday('recent-videos-search', { nowMs: utcMidnight, db }), 2);
    // Pacific midnight (08:00 UTC on Dec 23) starts a fresh quota day.
    const pacificMidnight = Date.parse('2026-12-23T08:00:01Z');
    assert.equal((await reserveOfficialHundredUnitFallbackCall('recent-videos-search', { nowMs: pacificMidnight, db })).allowed, true);
    assert.equal(await officialHundredUnitFallbackUsedToday('recent-videos-search', { nowMs: pacificMidnight, db }), 1);
    // The conditional UPSERT is one atomic statement, not a read-then-write,
    // so replicas serialize on the app_settings row.
    const write = statements.find(statement => statement.includes('INSERT INTO app_settings')) || '';
    assert.match(write, /ON CONFLICT\(setting_key\) DO UPDATE/);
    assert.match(write, /app_settings\.setting_value\)::bigint < \$2/);
    assert.match(write, /RETURNING setting_value/);
    // A corrupt stored counter fails closed.
    settings.set('youtube_official_100_unit_fallback:recent-videos-search:2026-12-22', 'corrupt');
    assert.equal((await reserveOfficialHundredUnitFallbackCall('recent-videos-search', {
      dailyMax: 2, nowMs: now, db,
    })).allowed, false);
    // Capped error is retryable and carries the next Pacific reset.
    const capped = new OfficialHundredUnitFallbackCapError('recent-videos-search', '2026-12-22', 2, now);
    assert.equal(capped.retryable, true);
    assert.equal(capped.code, 'OFFICIAL_HUNDRED_UNIT_FALLBACK_CAPPED');
    assert.equal(capped.retryAt, Date.parse('2026-12-23T08:00:00Z'));
    // A slot released before dispatch (for example, an aborted call) returns
    // to the same quota day and can be reserved again.
    settings.set('youtube_official_100_unit_fallback:recent-videos-search:2026-12-22', '2');
    await releaseOfficialHundredUnitFallbackCall('recent-videos-search', { quotaDay: '2026-12-22', db });
    assert.equal(await officialHundredUnitFallbackUsedToday('recent-videos-search', { nowMs: now, db }), 1);
    assert.equal((await reserveOfficialHundredUnitFallbackCall('recent-videos-search', { nowMs: now, db })).allowed, true);
  } finally {
    if (saved === undefined) delete process.env.RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX;
    else process.env.RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX = saved;
  }
});

test('chain: failed fallback search does not start the channel cooldown', async () => {
  let searchCalls = 0;
  let nowMs = Date.parse('2026-12-22T10:00:00Z');
  const cooldownState = new Map<string, number>();
  const partialCoverage = () => ({ withDescription: 1, metadataAcquired: 1, coverageOk: false });
  const run = () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchaincap', {
      quarantineCheck: noQuarantine,
      // Force a partial best sample so the cooldown gate is actually reachable
      // if a failed/capped fallback mistakenly records a cooldown.
      rssEntries: async () => [{ videoId: 'cap-v1', description: 'x'.repeat(30) }],
      uploadsEntries: async () => [],
      innertubeEntries: async () => [],
      cachedDescriptions: async () => new Map(),
      assessCoverage: partialCoverage,
      recentSearchFallbackState: cooldownState,
      nowMs: () => nowMs,
      searchFallback: async () => {
        searchCalls++;
        throw new OfficialHundredUnitFallbackCapError('recent-videos-search', '2026-12-22', 50, nowMs);
      },
    }));
  await assert.rejects(run(), error => error instanceof OfficialHundredUnitFallbackCapError);
  assert.equal(cooldownState.has('UCtestchaincap'), false,
    'a capped dispatch must not record a channel cooldown');
  await assert.rejects(run(), error => error instanceof OfficialHundredUnitFallbackCapError);
  assert.equal(searchCalls, 2,
    'a capped dispatch must not suppress the next fallback as a cooldown hit');
});

test('chain: successful fallback search cooldown suppresses repeat fallback until the window expires', async () => {
  let searchCalls = 0;
  let nowMs = Date.parse('2026-12-22T10:00:00Z');
  const cooldownState = new Map<string, number>();
  const run = () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchaincooldown', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [{ videoId: 'cool-v1', description: 'd'.repeat(30) }],
      uploadsEntries: async () => [],
      innertubeEntries: async () => [],
      cachedDescriptions: async () => new Map(),
      assessCoverage: () => ({ withDescription: 1, metadataAcquired: 1, coverageOk: false }),
      recentSearchFallbackState: cooldownState,
      nowMs: () => nowMs,
      searchFallback: async () => {
        searchCalls++;
        return [];
      },
    }));
  const first = await run();
  assert.equal(first.method, 'rss');
  assert.equal(searchCalls, 1);
  assert.equal(cooldownState.get('UCtestchaincooldown'), nowMs,
    'a completed search acquisition starts the cooldown');
  const duringCooldown = await run();
  assert.equal(duringCooldown.method, 'rss');
  assert.equal(searchCalls, 1,
    'an active cooldown returns the partial sample without another 100-unit dispatch');
  nowMs += 10 * 60_000;
  const afterCooldown = await run();
  assert.equal(afterCooldown.method, 'rss');
  assert.equal(searchCalls, 2, 'the cooldown expires after ten minutes');
});

test('chain: concurrent fallback requests for one channel share a single in-flight search dispatch', async () => {
  let searchCalls = 0;
  let releaseSearch!: () => void;
  const searchGate = new Promise<void>(resolve => { releaseSearch = resolve; });
  const cooldownState = new Map<string, number>();
  const inFlightState = new Map<string, Promise<Array<{ videoId: string; description: string }>>>();
  const nowMs = Date.parse('2026-12-22T10:00:00Z');
  const run = () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchaininflight', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [],
      uploadsEntries: async () => [],
      innertubeEntries: async () => [],
      cachedDescriptions: async () => new Map(),
      assessCoverage: () => ({ withDescription: 0, metadataAcquired: 0, coverageOk: false }),
      recentSearchFallbackState: cooldownState,
      recentSearchFallbackInFlightState: inFlightState,
      nowMs: () => nowMs,
      searchFallback: async () => {
        searchCalls++;
        await searchGate;
        return [{ videoId: 's1', description: desc('search') }];
      },
    }));
  const first = run();
  while (searchCalls === 0) await new Promise(resolve => setImmediate(resolve));
  const second = run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(searchCalls, 1, 'the second request must join the in-flight fallback instead of dispatching again');
  releaseSearch();
  const results = await Promise.all([first, second]);
  assert.equal(searchCalls, 1);
  assert.equal(results[0].method, 'search');
  assert.equal(results[1].method, 'search');
  assert.equal(results[1].items.length, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inFlightState.size, 0);
  assert.equal(cooldownState.get('UCtestchaininflight'), nowMs);
});

test('chain: concurrent caller with a partial best sample awaits the shared fallback result', async () => {
  let searchCalls = 0;
  let innertubeCalls = 0;
  let releaseSearch!: () => void;
  const searchGate = new Promise<void>(resolve => { releaseSearch = resolve; });
  const cooldownState = new Map<string, number>();
  const inFlightState = new Map<string, Promise<Array<{ videoId: string; description: string }>>>();
  const nowMs = Date.parse('2026-12-22T10:00:00Z');
  const run = () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchainpartialinflight', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [{ videoId: 'p1', description: desc('partial') }],
      uploadsEntries: async () => [],
      innertubeEntries: async () => { innertubeCalls++; return []; },
      cachedDescriptions: async () => new Map(),
      assessCoverage: () => ({ withDescription: 1, metadataAcquired: 1, coverageOk: false }),
      recentSearchFallbackState: cooldownState,
      recentSearchFallbackInFlightState: inFlightState,
      nowMs: () => nowMs,
      searchFallback: async () => {
        searchCalls++;
        await searchGate;
        return [{ videoId: 's1', description: desc('search') }];
      },
    }));
  const first = run();
  while (searchCalls === 0) await new Promise(resolve => setImmediate(resolve));
  const second = run();
  let secondSettled = false;
  void second.then(() => { secondSettled = true; }, () => { secondSettled = true; });
  while (innertubeCalls < 2) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(searchCalls, 1, 'the second partial-best caller must join the in-flight fallback');
  assert.equal(secondSettled, false,
    'a partial best sample must not short-circuit the in-flight fallback success result');
  releaseSearch();
  const results = await Promise.all([first, second]);
  assert.equal(searchCalls, 1);
  assert.equal(results[0].method, 'search');
  assert.equal(results[1].method, 'search');
  assert.equal(results[1].items.length, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inFlightState.size, 0);
  assert.equal(cooldownState.get('UCtestchainpartialinflight'), nowMs);
});

test('chain: concurrent caller with a partial best sample observes shared fallback failures', async () => {
  let searchCalls = 0;
  let innertubeCalls = 0;
  let rejectSearch!: (error: Error) => void;
  const cooldownState = new Map<string, number>();
  const inFlightState = new Map<string, Promise<Array<{ videoId: string; description: string }>>>();
  const nowMs = Date.parse('2026-12-22T10:00:00Z');
  const run = () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchainpartialinflightfail', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [{ videoId: 'p1', description: desc('partial') }],
      uploadsEntries: async () => [],
      innertubeEntries: async () => { innertubeCalls++; return []; },
      cachedDescriptions: async () => new Map(),
      assessCoverage: () => ({ withDescription: 1, metadataAcquired: 1, coverageOk: false }),
      recentSearchFallbackState: cooldownState,
      recentSearchFallbackInFlightState: inFlightState,
      nowMs: () => nowMs,
      searchFallback: async () => {
        searchCalls++;
        await new Promise<void>((_resolve, reject) => { rejectSearch = reject; });
        return [];
      },
    }));
  const first = run();
  while (searchCalls === 0) await new Promise(resolve => setImmediate(resolve));
  const second = run();
  while (innertubeCalls < 2) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(searchCalls, 1);
  rejectSearch(new OfficialHundredUnitFallbackCapError('recent-videos-search', '2026-12-22', 50, nowMs));
  await assert.rejects(first, error => error instanceof OfficialHundredUnitFallbackCapError);
  await assert.rejects(second, error => error instanceof OfficialHundredUnitFallbackCapError);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inFlightState.size, 0);
  assert.equal(cooldownState.has('UCtestchainpartialinflightfail'), false,
    'a capped failed dispatch must not start a cooldown');
});

test('chain: a rejected in-flight fallback clears the reservation without starting cooldown', async () => {
  let searchCalls = 0;
  let rejectSearch!: (error: Error) => void;
  const searchFailure = new Error('search provider down');
  const cooldownState = new Map<string, number>();
  const inFlightState = new Map<string, Promise<Array<{ videoId: string; description: string }>>>();
  const nowMs = Date.parse('2026-12-22T10:00:00Z');
  const run = () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'chain-test', () =>
    fetchRecentVideoDescriptionsDetailed('UCtestchaininflightfail', {
      quarantineCheck: noQuarantine,
      rssEntries: async () => [],
      uploadsEntries: async () => [],
      innertubeEntries: async () => [],
      cachedDescriptions: async () => new Map(),
      assessCoverage: () => ({ withDescription: 0, metadataAcquired: 0, coverageOk: false }),
      recentSearchFallbackState: cooldownState,
      recentSearchFallbackInFlightState: inFlightState,
      nowMs: () => nowMs,
      searchFallback: async () => {
        searchCalls++;
        if (searchCalls === 1) {
          await new Promise<void>((_resolve, reject) => { rejectSearch = reject; });
        }
        return [{ videoId: 's2', description: desc('search') }];
      },
    }));
  const first = run();
  while (searchCalls === 0) await new Promise(resolve => setImmediate(resolve));
  const second = run();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(searchCalls, 1);
  rejectSearch(searchFailure);
  await assert.rejects(first, /search provider down/);
  await assert.rejects(second, /search provider down/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inFlightState.size, 0, 'a failed dispatch must clear the in-flight reservation');
  assert.equal(cooldownState.has('UCtestchaininflightfail'), false);
  const retry = await run();
  assert.equal(retry.method, 'search');
  assert.equal(searchCalls, 2, 'a failure without cooldown must allow the next retry to dispatch');
  assert.equal(cooldownState.get('UCtestchaininflightfail'), nowMs);
});
