import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  adaptInnertubeVideosToRecentItems,
  shouldAttemptAdmissionPublicAbout,
  youtubeFetch,
  fetchRecentViaSearchListWithIds,
  OfficialHundredUnitFallbackCapError,
  OfficialHundredUnitFallbackDayRolloverError,
  isOfficialHundredUnitFallbackCapError,
  type OfficialHundredUnitFallbackOperation,
} from './youtube';
import { runWithOfficialYouTubeQuotaOrigin } from './officialYouTubeQuotaFence';
import { getYouTubeQuotaDay } from './youtubeQuotaDay';

test('InnerTube channel videos are adapted into the official playlist-item shape', () => {
  const adapted = adaptInnertubeVideosToRecentItems([
    { videoId: 'v1', title: 'NQ futures recap', description: 'Execution and risk.', publishedAt: '2026-11-20' },
    { videoId: 'v2', description: 'Title omitted by provider' },
    { videoId: '', title: 'No id' },
  ]);
  assert.equal(adapted.items.length, 2);
  assert.deepEqual(adapted.items[0], {
    id: { videoId: 'v1' },
    snippet: {
      title: 'NQ futures recap',
      description: 'Execution and risk.',
      publishedAt: '2026-11-20',
    },
  });
  // A provider response may omit the title but still carry a creator-authored
  // description; do not discard that evidence.
  assert.deepEqual(adapted.items[1], {
    id: { videoId: 'v2' },
    snippet: { title: '', description: 'Title omitted by provider' },
  });
});

test('public About is attempted only when bio or links are insufficient', () => {
  assert.equal(shouldAttemptAdmissionPublicAbout({ description: '', links: [] }), true);
  assert.equal(
    shouldAttemptAdmissionPublicAbout({ description: 'Share your videos with friends, family, and the world', links: ['https://a.example'] }),
    true,
  );
  assert.equal(shouldAttemptAdmissionPublicAbout({ description: 'Short bio', links: ['https://a.example'] }), false);
  assert.equal(
    shouldAttemptAdmissionPublicAbout({ description: 'A sufficiently descriptive creator bio.', links: ['https://a.example'] }),
    false,
  );
  assert.equal(
    shouldAttemptAdmissionPublicAbout({ description: 'A sufficiently descriptive creator bio.', links: [], hasVideoSample: true }),
    false,
  );
  assert.equal(
    shouldAttemptAdmissionPublicAbout({ description: 'A sufficiently descriptive creator bio.', links: [], hasVideoSample: false }),
    true,
  );
});

test('enrichment wires topicDetails, Innertube uploads fallback, and public About fallback', () => {
  const source = readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  assert.match(source, /part:'snippet,brandingSettings,statistics,contentDetails,topicDetails'/);
  assert.match(source, /parseChannelTopicDetails\(channel\)/);
  assert.match(source, /fetchChannelVideoDescriptionsViaInnertube\(channelId/);
  assert.match(source, /fetchChannelPlaylistsViaInnertube\(channelId/);
  assert.match(source, /event: 'youtube_innertube_sample_unavailable'/);
  assert.match(source, /fetchPublicAboutEvidence\(\s*`https:\/\/www\.youtube\.com\/channel\/\$\{channelId\}`,\s*fetch,\s*\{\s*callerClass:\s*aboutCallerClass\s*\}/);
  assert.match(source, /fetchChannelAboutViaInnertube\(channelId\)/);
  assert.match(source, /channelTopics: parseChannelTopicDetails\(channel\)/);
  assert.match(source, /publicAboutCheckpoint !== undefined/);
  assert.match(source, /shouldAttemptAdmissionPublicAbout\(\{ description, links: extractedLinks, hasVideoSample: hasUsableRecentVideo \}\)/);
  assert.match(source, /hasMeaningfulCreatorText\(description\)/);
  assert.match(source, /evidenceAcquisitionFailure: evidenceAcquisitionFailure \|\| videoSampleFailure/);
  assert.match(source, /playlistDiscoveryJustified/);
  assert.match(source, /videos\.length === 0/);
  assert.match(source, /PLAYLIST_DISCOVERY_SIGNAL/);
  assert.match(source, /videoSampleFailure/);
  // Playlist discovery must try keyless InnerTube before the capped 100-unit fallback.
  assert.match(source, /const failed = \['NOT_FOUND', 'TEMPORARY_FAILURE', 'RATE_LIMITED', 'CONSENT_BLOCKED', 'INCOMPLETE_RESPONSE'\]/);
  assert.match(source, /const enrichmentRequestUnits = 2;/);
  const playlistBlock = source.slice(
    source.indexOf('const playlistDiscoveryJustified'),
    source.indexOf('// The 1-unit videos.list follow-up'),
  );
  assert.ok(playlistBlock.length > 0, 'playlist discovery block remains discoverable');
  assert.ok(playlistBlock.indexOf('loadInnertubePlaylists()') >= 0);
  assert.doesNotMatch(playlistBlock, /reserveOfficialHundredUnitFallbackCall/);
  assert.match(playlistBlock, /availableKeyIndexes\(keyPool, 100\)/);
  const topUpIdx = playlistBlock.indexOf('if(attempt>0)await topUp(100)');
  const playlistFetchIdx = playlistBlock.indexOf("'enrichment-playlists'");
  assert.ok(topUpIdx > 0 && playlistFetchIdx > topUpIdx, 'quota admission must precede the optional playlist fetch');
  // The optional official playlist fallback is attempted at most once per
  // enrichment invocation even if the outer key-attempt loop retries; the
  // shared daily budget itself is reserved per actual HTTP dispatch inside
  // youtubeFetch, so a rejected topUp(100) consumes no slot.
  const enrichment = source.slice(
    source.indexOf('export async function fetchYouTubeChannelEnrichment'),
    source.indexOf('/** One-unit basic metadata hydration'),
  );
  assert.equal((enrichment.match(/reserveOfficialHundredUnitFallbackCall\(/g) || []).length, 0);
  assert.equal((enrichment.match(/playlistOfficialFallbackAttempted=true/g) || []).length, 1);
  assert.ok(enrichment.indexOf('let playlistOfficialFallbackAttempted = false;')
    < enrichment.indexOf('for (let attempt = 0; attempt < providerIndexes.length; attempt++)'));
  assert.match(playlistBlock, /if\(fallbackEligible&&!playlistOfficialFallbackAttempted\)/);
  assert.match(playlistBlock, /const fallbackCapError=officialHundredUnitFallbackCapError\(error\)/);
  assert.match(playlistBlock, /INNERTUBE_PLAYLISTS_OFFICIAL_CAPPED:\$\{fallbackCapError\.quotaDay\}/);
  // The optional 100-unit playlist search must dispatch and attribute
  // failures to the key that passed its 100-unit preflight, retaining the
  // current key whenever it qualifies.
  assert.match(playlistBlock, /let fallbackKeyIndex=currentIndex;/);
  assert.match(playlistBlock, /const selectedIndex=officialIndexes\.includes\(currentIndex\)\s*\?\s*currentIndex\s*:\s*officialIndexes\.find\(index=>Number\.isInteger\(index\)&&index>=0&&index<keyPool\.length\);/);
  assert.match(playlistBlock, /if\(selectedIndex!==undefined\)\{fallbackEligible=true;fallbackKeyIndex=selectedIndex;\}/);
  assert.match(playlistBlock, /const fallbackApiKey=keyPool\[fallbackKeyIndex\];/);
  assert.match(playlistBlock, /youtubeFetch\(buildYouTubeApiUrl\('search',fallbackApiKey,\{part:'snippet',channelId,type:'playlist',maxResults:10\}\),'enrichment-playlists',100,attempt\+1,acquisition,priority,fallbackApiKey\)/);
  assert.match(playlistBlock, /recordProviderFailure\(fallbackApiKey,error\)/);
  // Recent search reserves the durable cap per actual HTTP dispatch inside
  // youtubeFetch; a cap refusal propagates as a typed retryable error instead
  // of returning an authoritative-looking empty sample.
  const recent = source.slice(
    source.indexOf('async function fetchRecentViaSearchListWithIds'),
    source.indexOf('/** Maximum video IDs per videos.list request'),
  );
  assert.doesNotMatch(recent, /reserveOfficialHundredUnitFallbackCall/);
  assert.match(recent, /const fallbackCapError=officialHundredUnitFallbackCapError\(e\);\s*if\(fallbackCapError\)throw fallbackCapError;/);
  const acquiredIdx = recent.indexOf('acquiredResponse = true;');
  const finalEmptyReturnIdx = recent.lastIndexOf('return [];');
  assert.ok(acquiredIdx > 0 && finalEmptyReturnIdx > acquiredIdx, 'empty recent sample is returned only after an acquired provider response');
  // Dispatch-boundary accounting: the reservation sits after key selection,
  // probe/cap admission, day-current checks, abort check and shadow start, and
  // immediately before fetch().
  const youtubeFetchStart = source.indexOf('export async function youtubeFetch(');
  const youtubeFetch = source.slice(youtubeFetchStart, source.indexOf('export type YouTubeAdditionalQuotaCallback', youtubeFetchStart));
  const reserveDispatchIdx = youtubeFetch.indexOf('await reserveFallback(officialFallbackOperation)');
  const fetchIdx = youtubeFetch.indexOf('response=await fetch(dispatchedUrl,{signal})');
  assert.ok(reserveDispatchIdx > 0 && fetchIdx > reserveDispatchIdx, 'fallback budget must be reserved after admission and before fetch');
  for (const marker of [
    'if(dispatchedProviderKey && isProbeOfficialYouTubeQuotaOrigin())',
    'if(await resolveKeyCapEnforcement(readSetting))',
    'assertKeyCapReservationDayCurrent(capReservation, new Date())',
    'if(signal.aborted)',
    'recordShadowDispatchSafe(',
  ]) {
    const markerIdx = youtubeFetch.indexOf(marker);
    assert.ok(markerIdx >= 0 && markerIdx < reserveDispatchIdx, `${marker} must precede dispatch-boundary budget reservation`);
  }
  assert.match(youtubeFetch, /const officialFallbackOperation=actualCost===100&&isOfficialHundredUnitFallbackOperation\(operation\)\?operation:null/);
  // Refusal/error cleanup releases admission state and aborts shadow work,
  // and the typed cap error is unwrapped so the scheduler never retries it.
  const cleanupHelperIdx = youtubeFetch.indexOf('const releaseAdmissionLeases=async()=>{');
  assert.ok(cleanupHelperIdx > 0 && cleanupHelperIdx < reserveDispatchIdx, 'pre-dispatch cleanup helper must precede reservation');
  const cleanupHelper = youtubeFetch.slice(cleanupHelperIdx, reserveDispatchIdx);
  assert.match(cleanupHelper, /shadowAbort\?\.abort\(\)/);
  assert.match(cleanupHelper, /settleKeyCapReservation\(pool,\s*capReservation\)/);
  assert.match(cleanupHelper, /releaseProbeReservationSafe\(\)/);
  const refusalBlock = youtubeFetch.slice(reserveDispatchIdx, fetchIdx);
  assert.match(refusalBlock, /await releaseAdmissionLeases\(\)/);
  assert.match(refusalBlock, /throw new OfficialHundredUnitFallbackCapError/);
  assert.match(refusalBlock, /const capError = officialHundredUnitFallbackCapError\(error\);\s*throw capError \?\? error;/);
  assert.match(refusalBlock, /await releaseFallback\(reservation\.operation, \{ quotaDay: reservation\.quotaDay \}\)/);
  assert.match(youtubeFetch, /\.catch\(error => \{[\s\S]*const capError = officialHundredUnitFallbackCapError\(error\);\s*if \(capError\) throw capError;/);
  const fetchCatch = youtubeFetch.slice(youtubeFetch.indexOf('} catch(error) {', fetchIdx));
  assert.match(fetchCatch, /const fallbackCapError = officialHundredUnitFallbackCapError\(error\);/);
  assert.match(source, /function officialHundredUnitFallbackCapError\(error: unknown\): OfficialHundredUnitFallbackCapError \| null \{[\s\S]*isOfficialHundredUnitFallbackCapError/);
});


const withStubFetch = async <T>(
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> => {
  const saved = globalThis.fetch;
  globalThis.fetch = fetchImpl as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved;
  }
};

const fallbackFetchDeps = (
  reserve: (operation: OfficialHundredUnitFallbackOperation) => Promise<{ allowed: boolean; operation: OfficialHundredUnitFallbackOperation; quotaDay: string; used: number; dailyMax: number }>,
  overrides: {
    readAppSetting?: (key: string, defaultValue: string) => Promise<string>;
    releaseOfficialHundredUnitFallback?: (
      operation: OfficialHundredUnitFallbackOperation,
      opts?: { quotaDay?: string },
    ) => Promise<void>;
  } = {},
) => ({
  readAppSetting: overrides.readAppSetting ?? (async (_key: string, defaultValue: string) => defaultValue),
  reserveOfficialHundredUnitFallback: reserve,
  releaseOfficialHundredUnitFallback: overrides.releaseOfficialHundredUnitFallback,
  emitProviderCallEvent: async () => undefined,
  getDb: async () => { throw new Error('unexpected database access'); },
});

test('youtubeFetch reserves a 100-unit fallback slot per actual dispatch, including scheduler retries', async () => {
  let reserved = 0;
  let reservationCalls = 0;
  let fetchCalls = 0;
  const reservation = async (operation: OfficialHundredUnitFallbackOperation) => {
    reservationCalls += 1;
    const quotaDay = getYouTubeQuotaDay(new Date());
    if (reserved >= 1) {
      return { allowed: false, operation, quotaDay, used: 1, dailyMax: 1 };
    }
    reserved += 1;
    return { allowed: true, operation, quotaDay, used: 1, dailyMax: 1 };
  };
  const fetchImpl = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', errors: [{ reason: 'rateLimitExceeded' }] } }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    });
  };
  await assert.rejects(
    withStubFetch(fetchImpl, () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'dispatch-budget-test', () =>
      youtubeFetch(
        'https://youtube.googleapis.com/youtube/v3/search?part=snippet&channelId=UCtest&key=test-key',
        'recent-videos-search',
        100,
        1,
        undefined,
        'enrichment',
        undefined,
        undefined,
        fallbackFetchDeps(reservation),
      ))),
    (error: unknown) => isOfficialHundredUnitFallbackCapError(error)
      && error instanceof OfficialHundredUnitFallbackCapError
      && error.operation === 'recent-videos-search'
      && error.dailyMax === 1,
  );
  assert.equal(reservationCalls, 2, 'scheduler retry attempts a second real dispatch and checks the shared budget again');
  assert.equal(fetchCalls, 1, 'the refused retry never reaches fetch()');
});

test('youtubeFetch cap refusal consumes no fetch and surfaces the typed cap error', async () => {
  let reservationCalls = 0;
  let fetchCalls = 0;
  const reservation = async (operation: OfficialHundredUnitFallbackOperation) => {
    reservationCalls += 1;
    const quotaDay = getYouTubeQuotaDay(new Date());
    return { allowed: false, operation, quotaDay, used: 10, dailyMax: 10 };
  };
  const fetchImpl = async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  await assert.rejects(
    withStubFetch(fetchImpl, () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'dispatch-budget-test', () =>
      youtubeFetch(
        'https://youtube.googleapis.com/youtube/v3/search?part=snippet&channelId=UCtest&key=test-key',
        'enrichment-playlists',
        100,
        1,
        undefined,
        'enrichment',
        undefined,
        undefined,
        fallbackFetchDeps(reservation),
      ))),
    (error: unknown) => error instanceof OfficialHundredUnitFallbackCapError
      && error.operation === 'enrichment-playlists'
      && error.retryable === true,
  );
  assert.equal(reservationCalls, 1);
  assert.equal(fetchCalls, 0, 'a capped fallback must not dispatch an official HTTP request');
});

test('youtubeFetch does not reserve budget before admission checks or for one-unit metadata', async () => {
  let reservationCalls = 0;
  let fetchCalls = 0;
  const reservation = async (operation: OfficialHundredUnitFallbackOperation) => {
    reservationCalls += 1;
    const quotaDay = getYouTubeQuotaDay(new Date());
    return { allowed: true, operation, quotaDay, used: 1, dailyMax: 10 };
  };
  const fetchImpl = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  // A failure before dispatch (here the timeout-setting read) must not spend
  // a 100-unit fallback slot.
  await assert.rejects(
    withStubFetch(fetchImpl, () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'dispatch-budget-test', () =>
      youtubeFetch(
        'https://youtube.googleapis.com/youtube/v3/search?part=snippet&channelId=UCtest&key=test-key',
        'recent-videos-search',
        100,
        1,
        undefined,
        'enrichment',
        undefined,
        undefined,
        fallbackFetchDeps(reservation, {
          readAppSetting: async () => { throw new Error('settings unavailable'); },
        }),
      ))),
    /settings unavailable/,
  );
  assert.equal(reservationCalls, 0);
  assert.equal(fetchCalls, 0);
  // One-unit metadata requests never consume the 100-unit fallback budget,
  // and an actually acquired empty sample is allowed to complete normally.
  const metadataResponse = await withStubFetch(fetchImpl, () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'dispatch-budget-test', () =>
    youtubeFetch(
      'https://youtube.googleapis.com/youtube/v3/videos?part=snippet&id=vid1&key=test-key',
      'video-details',
      1,
      1,
      undefined,
      'enrichment',
      undefined,
      undefined,
      fallbackFetchDeps(reservation),
    )));
  assert.equal(metadataResponse.status, 200);
  assert.equal(reservationCalls, 0);
  const emptySearchResponse = await withStubFetch(fetchImpl, () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'dispatch-budget-test', () =>
    youtubeFetch(
      'https://youtube.googleapis.com/youtube/v3/search?part=snippet&channelId=UCtest&key=test-key',
      'recent-videos-search',
      100,
      1,
      undefined,
      'enrichment',
      undefined,
      undefined,
      fallbackFetchDeps(reservation),
    )));
  assert.equal(emptySearchResponse.status, 200);
  assert.equal(reservationCalls, 1, 'only the actual 100-unit dispatch consumes a slot');
  assert.equal(fetchCalls, 2);
});

test('youtubeFetch releases an aborted pending fallback reservation through the injected pool', async () => {
  let fetchCalls = 0;
  let releaseInsert!: () => void;
  const insertGate = new Promise<void>(resolve => { releaseInsert = resolve; });
  let insertStarted!: () => void;
  const insertStartedPromise = new Promise<void>(resolve => { insertStarted = resolve; });
  let releaseDone!: () => void;
  const released = new Promise<void>(resolve => { releaseDone = resolve; });
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const fakeDb = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('INSERT INTO app_settings')) {
        insertStarted();
        await insertGate;
        return { rows: [{ setting_value: '1' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE app_settings')) {
        releaseDone();
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
  await assert.rejects(
    withStubFetch(async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }, () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'dispatch-budget-abort-test', () =>
      youtubeFetch(
        'https://youtube.googleapis.com/youtube/v3/search?part=snippet&channelId=UCtest&key=test-key',
        'recent-videos-search',
        100,
        1,
        undefined,
        'enrichment',
        undefined,
        undefined,
        {
          readAppSetting: async (key, defaultValue) => key === 'youtube_provider_timeout_ms' ? '10' : defaultValue,
          emitProviderCallEvent: async () => undefined,
          getDb: async () => fakeDb,
        },
      ))),
    (error: unknown) => error instanceof Error && /deadline|cancelled|timeout/i.test(error.message),
  );
  await insertStartedPromise;
  releaseInsert();
  await released;
  assert.equal(fetchCalls, 0, 'an aborted reservation must not dispatch');
  const insert = queries.find(entry => entry.sql.includes('INSERT INTO app_settings'));
  const update = queries.find(entry => entry.sql.includes('UPDATE app_settings'));
  assert.ok(insert && update, 'both reservation and release must use the injected pool');
  assert.match(String(update!.sql), /::bigint - 1/);
  assert.equal(insert!.params[0], update!.params[0]);
  assert.match(String(insert!.params[0]), /^youtube_official_100_unit_fallback:recent-videos-search:\d{4}-\d{2}-\d{2}$/);
});

test('youtubeFetch preserves transient fallback reservation failures instead of reporting a daily cap', async () => {
  let fetchCalls = 0;
  const reservation = async () => {
    throw new Error('settings database unavailable');
  };
  await assert.rejects(
    withStubFetch(async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }, () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'dispatch-budget-error-test', () =>
      youtubeFetch(
        'https://youtube.googleapis.com/youtube/v3/search?part=snippet&channelId=UCtest&key=test-key',
        'recent-videos-search',
        100,
        1,
        undefined,
        'enrichment',
        undefined,
        undefined,
        fallbackFetchDeps(reservation),
      ))),
    (error: unknown) => !isOfficialHundredUnitFallbackCapError(error)
      && /settings database unavailable/.test(String((error as any)?.cause?.message ?? (error as Error)?.message ?? error)),
  );
  assert.equal(fetchCalls, 0);
});


test('youtubeFetch releases a fallback reservation whose quota day rolls over before dispatch', async () => {
  let fetchCalls = 0;
  const released: Array<{ operation: string; quotaDay?: string }> = [];
  const staleDay = '2000-01-01';
  const reservation = async (operation: OfficialHundredUnitFallbackOperation) => ({
    allowed: true, operation, quotaDay: staleDay, used: 1, dailyMax: 10,
  });
  await assert.rejects(
    withStubFetch(async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }, () => runWithOfficialYouTubeQuotaOrigin('NORMAL', 'dispatch-rollover-test', () =>
      youtubeFetch(
        'https://youtube.googleapis.com/youtube/v3/search?part=snippet&channelId=UCtest&key=test-key',
        'recent-videos-search',
        100,
        1,
        undefined,
        'enrichment',
        undefined,
        undefined,
        fallbackFetchDeps(reservation, {
          releaseOfficialHundredUnitFallback: async (operation, opts) => {
            released.push({ operation, quotaDay: opts?.quotaDay });
          },
        }),
      ))),
    (error: unknown) => error instanceof OfficialHundredUnitFallbackDayRolloverError
      && error.code === 'OFFICIAL_HUNDRED_UNIT_FALLBACK_DAY_ROLLOVER'
      && error.operation === 'recent-videos-search'
      && error.quotaDay === staleDay
      && error.retryable === true
      && error.providerFailureRecorded === true
      && error.markSuspension === false,
  );
  assert.equal(fetchCalls, 0, 'a reservation from a previous quota day must not dispatch');
  assert.deepEqual(released, [{ operation: 'recent-videos-search', quotaDay: staleDay }]);
});

test('fetchRecentViaSearchListWithIds returns a validated empty first-key sample without touching later keys', async () => {
  const fetchedUrls: string[] = [];
  let accounted = 0;
  let reads = 0;
  const result = await runWithOfficialYouTubeQuotaOrigin('NORMAL', 'recent-search-empty-test', () =>
    fetchRecentViaSearchListWithIds('UCtest', {
      keyPool: ['key-one', 'key-two'],
      quarantineCheck: async () => undefined,
      availableIndexes: async () => [0, 1],
      fetchImpl: async (url: string) => {
        fetchedUrls.push(String(url));
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      accountResponse: async () => {
        accounted += 1;
        return 'key-one';
      },
      readJson: async () => {
        reads += 1;
        return { items: [] };
      },
    }));
  assert.deepEqual(result, []);
  assert.equal(fetchedUrls.length, 1, 'an acquired empty sample completes on the first key');
  assert.match(fetchedUrls[0], /key=key-one/);
  assert.doesNotMatch(fetchedUrls[0], /key=key-two/);
  assert.equal(accounted, 1);
  assert.equal(reads, 1);
});
