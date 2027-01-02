import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS,
  isFreshAuthoritativeAboutEvidence,
} from './communityRetryPolicy';
import { runChannelInspection } from './inspector';
import { persistCommunityRetryAboutCache } from './queueManager';
import {
  fetchPublicAboutEvidence,
  fetchPublicYouTubePageDetailed,
  publicAboutPacerTelemetrySnapshot,
  resetPublicAboutPacingForTests,
} from './youtubePublicAbout';
import {
  abandonBrowserRender,
  crawlBrowserTelemetrySnapshot,
  recordBrowserRenderFinish,
  resetCrawlBrowserTelemetryForTests,
  startBrowserRender,
} from './crawlBrowserTelemetry';

test('ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS is 30 days (29d accepted, 31d rejected)', () => {
  assert.equal(ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS, 30 * 24 * 60 * 60 * 1000);
  const nowMs = Date.parse('2027-01-02T00:00:00.000Z');
  const twentyNineDaysAgo = new Date(nowMs - 29 * 24 * 60 * 60 * 1000).toISOString();
  const thirtyOneDaysAgo = new Date(nowMs - 31 * 24 * 60 * 60 * 1000).toISOString();
  assert.equal(
    isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: twentyNineDaysAgo, nowMs }),
    true,
  );
  assert.equal(
    isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: thirtyOneDaysAgo, nowMs }),
    false,
  );
});

test('runChannelInspection exposes authoritative About bio/links only on complete live fetch and does not duplicate preloaded bio', async () => {
  const ytUrl = 'https://www.youtube.com/channel/UCprbabout0000000000001';
  const complete = await runChannelInspection({
    channelId: 'UCprbabout0000000000001',
    channelName: 'Alpha Tape',
    channelBio: 'Alpha Tape',
    channelLinks: [],
    videoDescriptions: ['Daily NQ futures chart review and risk plan.'],
    youtubeUrl: ytUrl,
    creatorLikelyTrading: true,
    forceLiveFetch: true,
    liveChannelDataLoader: async () => ({
      bio: 'Institutional orderflow education.',
      channelLinks: ['https://example.com/hub', 'https://example.com/hub'],
    }),
    recentVideoDescriptionsLoader: async () => [],
  });
  assert.equal(complete.observedAboutEvidenceAuthoritative, true);
  assert.ok(complete.observedAboutEvidenceObservedAt);
  assert.equal(complete.observedAboutBioAuthoritative, 'Institutional orderflow education.');
  assert.deepEqual(complete.observedAboutLinksAuthoritative, ['https://example.com/hub']);
  assert.equal(complete.observedAboutBio, 'Alpha Tape Institutional orderflow education.');

  const incompleteCases: Array<{ name: string; loader: () => Promise<any> }> = [
    { name: 'truncated', loader: async () => ({ bio: 'Partial', channelLinks: ['https://example.com/a'], truncated: true }) },
    { name: 'externalLinksIncomplete', loader: async () => ({ bio: 'Partial', channelLinks: ['https://example.com/a'], externalLinksIncomplete: true }) },
    { name: 'rootSkippedByDeadline', loader: async () => ({ bio: 'Partial', channelLinks: ['https://example.com/a'], rootSkippedByDeadline: true }) },
    { name: 'aboutDefinitiveNotFound', loader: async () => ({ aboutDefinitiveNotFound: true }) },
    { name: 'null failure', loader: async () => null },
  ];
  for (const tc of incompleteCases) {
    const res = await runChannelInspection({
      channelId: 'UCprbabout0000000000002',
      channelName: 'Beta Tape',
      channelBio: 'Beta Tape',
      channelLinks: [],
      videoDescriptions: ['ES futures setup walkthrough.'],
      youtubeUrl: 'https://www.youtube.com/channel/UCprbabout0000000000002',
      creatorLikelyTrading: true,
      forceLiveFetch: true,
      liveChannelDataLoader: tc.loader,
      recentVideoDescriptionsLoader: async () => [],
    });
    assert.equal(res.observedAboutEvidenceAuthoritative, undefined, `${tc.name} must not mark authoritative`);
    assert.equal(res.observedAboutEvidenceObservedAt, undefined, `${tc.name} must not emit observedAt`);
    assert.equal(res.observedAboutBioAuthoritative, undefined, `${tc.name} must not emit authoritative bio`);
    assert.equal(res.observedAboutLinksAuthoritative, undefined, `${tc.name} must not emit authoritative links`);
  }
});

test('runChannelInspection reuses 29-day-old authoritative About without live fetch and keeps original timestamp', async () => {
  const twentyNineDaysAgo = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString();
  let liveCalls = 0;
  const res = await runChannelInspection({
    channelId: 'UCprbabout0000000000003',
    channelName: 'Gamma Tape',
    channelBio: 'Gamma Tape bio',
    channelLinks: [],
    videoDescriptions: ['Swing trade journal.'],
    youtubeUrl: 'https://www.youtube.com/channel/UCprbabout0000000000003',
    creatorLikelyTrading: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: twentyNineDaysAgo,
    liveChannelDataLoader: async () => {
      liveCalls += 1;
      return { bio: 'Should not fetch', channelLinks: [] };
    },
    recentVideoDescriptionsLoader: async () => [],
  });
  assert.equal(liveCalls, 0);
  assert.equal(res.observedAboutEvidenceAuthoritative, true);
  assert.equal(res.observedAboutEvidenceObservedAt, twentyNineDaysAgo);
  assert.equal(res.observedAboutBioAuthoritative, undefined);
});

test('persistCommunityRetryAboutCache merges atomically with claim fencing and refuses truncated/invalid evidence', async () => {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const db = {
    async query(sql: string, params?: unknown[]) {
      queries.push({ sql, params });
      return { rows: [], rowCount: 1 };
    },
  };
  const observedAt = '2027-01-01T12:00:00.000Z';

  await persistCommunityRetryAboutCache(
    'job-1',
    {
      description: 'Valid trading bio',
      channelLinks: ['https://example.com/discord'],
      aboutEvidenceAuthoritative: true,
      aboutEvidenceObservedAt: observedAt,
      channelThumbnailUrl: 'https://yt3.ggpht.com/thumb.jpg',
    },
    db,
    { workerId: 'worker-a', attemptNumber: 3, generation: 2 },
  );
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /payload - 'cachedMetadata'/);
  assert.match(queries[0].sql, /status='PROCESSING'/);
  assert.match(queries[0].sql, /locked_by=\$3/);
  assert.match(queries[0].sql, /attempts=\$4/);
  assert.match(queries[0].sql, /COALESCE\(reopen_generation,0\)=\$5/);
  assert.equal(queries[0].params?.[0], 'job-1');
  const patch = JSON.parse(String(queries[0].params?.[1]));
  assert.equal(patch.aboutEvidenceAuthoritative, true);
  assert.equal(patch.aboutEvidenceObservedAt, observedAt);
  assert.equal(patch.description, 'Valid trading bio');
  assert.deepEqual(patch.channelLinks, ['https://example.com/discord']);
  assert.equal(patch.channelThumbnailUrl, 'https://yt3.ggpht.com/thumb.jpg');
  assert.deepEqual(queries[0].params?.slice(2), ['worker-a', 3, 2]);

  queries.length = 0;
  // Truncated bio must be rejected
  await persistCommunityRetryAboutCache(
    'job-1',
    { description: 'x'.repeat(4_001), aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: observedAt },
    db,
  );
  // Truncated link list must be rejected
  await persistCommunityRetryAboutCache(
    'job-1',
    { channelLinks: Array.from({ length: 31 }, (_, i) => `https://example.com/${i}`), aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: observedAt },
    db,
  );
  // Invalid timestamp must be rejected
  await persistCommunityRetryAboutCache(
    'job-1',
    { description: 'Valid', aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: 'not-a-timestamp' },
    db,
  );
  // Non-authoritative must be rejected
  await persistCommunityRetryAboutCache(
    'job-1',
    { description: 'Valid', aboutEvidenceAuthoritative: false, aboutEvidenceObservedAt: observedAt },
    db,
  );
  assert.equal(queries.length, 0);
});

test('pacer priority lanes preempt backlog while keeping >=1s spacing and anti-starvation cap of 4', async () => {
  resetPublicAboutPacingForTests();
  try {
    const order: string[] = [];
    const timestamps: number[] = [];
    const makeFetch = (label: string): typeof fetch => async () => {
      order.push(label);
      timestamps.push(Date.now());
      return new Response('<html><body>ok</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    // Consume the immediate first slot so subsequent callers queue up.
    const first = await fetchPublicYouTubePageDetailed(
      'https://www.youtube.com/channel/UCseed/about',
      0,
      makeFetch('seed'),
      5_000,
      undefined,
      { callerClass: 'retry' },
    );
    assert.equal(first.status, 'AVAILABLE');

    // Enqueue 1 normal (retry) then 5 high (admission/search).
    // Expect: high1, high2, high3, high4 (anti-starvation cap = 4), normal1, high5.
    const pending = [
      fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCn1/about', 0, makeFetch('normal1'), 5_000, undefined, { callerClass: 'retry' }),
      fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCh1/about', 0, makeFetch('high1'), 5_000, undefined, { callerClass: 'admission' }),
      fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCh2/about', 0, makeFetch('high2'), 5_000, undefined, { callerClass: 'search' }),
      fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCh3/about', 0, makeFetch('high3'), 5_000, undefined, { callerClass: 'admission' }),
      fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCh4/about', 0, makeFetch('high4'), 5_000, undefined, { callerClass: 'search' }),
      fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCh5/about', 0, makeFetch('high5'), 5_000, undefined, { callerClass: 'admission' }),
    ];
    const results = await Promise.all(pending);
    assert.ok(results.every(r => r.status === 'AVAILABLE'));
    assert.deepEqual(order, ['seed', 'high1', 'high2', 'high3', 'high4', 'normal1', 'high5']);
    for (let i = 1; i < timestamps.length; i += 1) {
      assert.ok(timestamps[i] - timestamps[i - 1] >= 950, `expected >=1s spacing between ${i - 1} and ${i}, got ${timestamps[i] - timestamps[i - 1]}ms`);
    }
  } finally {
    resetPublicAboutPacingForTests();
  }
});

test('pacer fail-fast rejects deadlines that cannot start and evicts expired waiters as TEMPORARY_FAILURE', async () => {
  resetPublicAboutPacingForTests();
  try {
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response('<html><body>ok</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    // Consume immediate slot so nextPublicAboutRequestAtMs is ~1s in the future.
    await fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCslot/about', 0, fakeFetch, 5_000, undefined, { callerClass: 'retry' });
    assert.equal(fetchCalls, 1);

    // Request whose deadline is only 200ms away cannot start before ~1000ms.
    const startedAt = Date.now();
    const rejected = await fetchPublicYouTubePageDetailed(
      'https://www.youtube.com/channel/UCtight/about',
      0,
      fakeFetch,
      5_000,
      Date.now() + 200,
      { callerClass: 'retry' },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.equal(rejected.status, 'TEMPORARY_FAILURE');
    assert.equal(rejected.reason, 'DEADLINE_EXCEEDED');
    assert.ok(elapsedMs < 200, `expected immediate fail-fast rejection, took ${elapsedMs}ms`);
    assert.equal(fetchCalls, 1);

    // Already-expired fetchPublicAboutEvidence returns TEMPORARY_FAILURE / DEADLINE_EXCEEDED.
    const evidenceRejected = await fetchPublicAboutEvidence(
      'https://www.youtube.com/channel/UCexpired',
      fakeFetch,
      { callerClass: 'retry', deadlineAt: Date.now() - 10 },
    );
    assert.equal(evidenceRejected.status, 'TEMPORARY_FAILURE');
    assert.equal(evidenceRejected.reason, 'DEADLINE_EXCEEDED');

    const snap = publicAboutPacerTelemetrySnapshot();
    assert.ok(snap.byCallerClass.retry.requestsDeadlineRejected >= 2);
  } finally {
    resetPublicAboutPacingForTests();
  }
});

test('fetchPublicAboutEvidence returns TEMPORARY_FAILURE instead of AUTHORITATIVE_EMPTY when root is skipped by deadline', async () => {
  resetPublicAboutPacingForTests();
  try {
    let calls = 0;
    const deadlineAt = Date.now() + 250;
    const slowEmptyFetch: typeof fetch = async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 300));
      return new Response('<html><body></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    const res = await fetchPublicAboutEvidence(
      'https://www.youtube.com/channel/UCemptyroot',
      slowEmptyFetch,
      { callerClass: 'admission', deadlineAt },
    );
    assert.equal(calls, 1);
    assert.equal(res.status, 'TEMPORARY_FAILURE');
    assert.equal(res.reason, 'DEADLINE_EXCEEDED');
  } finally {
    resetPublicAboutPacingForTests();
  }
});

test('fetchPublicAboutEvidence sets externalLinksIncomplete when root is skipped by deadline and About has bio without links', async () => {
  resetPublicAboutPacingForTests();
  try {
    let calls = 0;
    const deadlineAt = Date.now() + 250;
    const slowBioOnlyFetch: typeof fetch = async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 300));
      const html = '<html><head><meta name="description" content="Futures trading education channel."></head><body></body></html>';
      return new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    const res = await fetchPublicAboutEvidence(
      'https://www.youtube.com/channel/UCbioonly',
      slowBioOnlyFetch,
      { callerClass: 'admission', deadlineAt },
    );
    assert.equal(calls, 1);
    assert.equal(res.status, 'AVAILABLE');
    assert.equal(res.about?.externalLinksIncomplete, true);
    assert.equal(res.about?.rootSkippedByDeadline, true);
  } finally {
    resetPublicAboutPacingForTests();
  }
});

test('browserCommunityFallback excludes pre-render not-started outcomes from failed/entered counts', () => {
  const src = fs.readFileSync(new URL('./browserCommunityFallback.ts', import.meta.url), 'utf8');
  assert.match(src, /const NOT_STARTED_TIER_REASONS = new Set\(\['disabled', 'semaphore-timeout', 'egress-proxy-unavailable', 'budget-exhausted'\]\)/);
  assert.match(src, /oc\.kind === 'transient-failure' && reason === 'cooldown'/);
  assert.match(src, /if \(isDeferred \|\| isNotStartedTierOutcome\(result\)\) \{\s*abandonBrowserRender\(\{ windowId: renderStart\.windowId, deferred: isDeferred \}\);/);

  resetCrawlBrowserTelemetryForTests();
  try {
    const s1 = startBrowserRender();
    abandonBrowserRender({ windowId: s1.windowId, deferred: false });
    const s2 = startBrowserRender();
    abandonBrowserRender({ windowId: s2.windowId, deferred: true });
    const s3 = startBrowserRender();
    recordBrowserRenderFinish({ startedAtMs: s3.startedAtMs, ok: true });
    const snap = crawlBrowserTelemetrySnapshot();
    assert.equal(snap.pagesEntered, 1);
    assert.equal(snap.pagesCompleted, 1);
    assert.equal(snap.pagesFailed, 0);
    assert.equal(snap.pagesDeferred, 1);
  } finally {
    resetCrawlBrowserTelemetryForTests();
  }
});
