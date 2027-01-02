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
  fetchLiveYouTubeChannelData,
  fetchPublicAboutEvidence,
  fetchPublicYouTubePageDetailed,
  hasActivePacerSlotTimerForTests,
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
  const eightDescriptions = Array.from({ length: 8 }, (_, i) => ({
    videoId: `vid-prb-${i + 1}`,
    description: `Daily NQ futures chart walkthrough #${i + 1}.`,
  }));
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
      aboutSurfaceComplete: true,
    }),
    recentVideoDescriptionsLoader: async () => eightDescriptions,
  });
  assert.equal(complete.observedAboutEvidenceAuthoritative, true);
  assert.ok(complete.observedAboutEvidenceObservedAt);
  assert.equal(complete.observedAboutBioAuthoritative, 'Institutional orderflow education.');
  assert.deepEqual(complete.observedAboutLinksAuthoritative, ['https://example.com/hub']);
  assert.equal(complete.observedAboutBio, 'Alpha Tape Institutional orderflow education.');

  const incompleteCases: Array<{ name: string; loader: () => Promise<any> }> = [
    { name: 'missing aboutSurfaceComplete', loader: async () => ({ bio: 'Partial', channelLinks: ['https://example.com/a'] }) },
    { name: 'truncated', loader: async () => ({ bio: 'Partial', channelLinks: ['https://example.com/a'], truncated: true, aboutSurfaceComplete: true }) },
    { name: 'externalLinksIncomplete', loader: async () => ({ bio: 'Partial', channelLinks: ['https://example.com/a'], externalLinksIncomplete: true, aboutSurfaceComplete: true }) },
    { name: 'rootSkippedByDeadline', loader: async () => ({ bio: 'Partial', channelLinks: ['https://example.com/a'], rootSkippedByDeadline: true, aboutSurfaceComplete: true }) },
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
      recentVideoDescriptionsLoader: async () => eightDescriptions,
    });
    assert.equal(res.observedAboutEvidenceAuthoritative, undefined, `${tc.name} must not mark authoritative`);
    assert.equal(res.observedAboutEvidenceObservedAt, undefined, `${tc.name} must not emit observedAt`);
    assert.equal(res.observedAboutBioAuthoritative, undefined, `${tc.name} must not emit authoritative bio`);
    assert.equal(res.observedAboutLinksAuthoritative, undefined, `${tc.name} must not emit authoritative links`);
  }
});

test('runChannelInspection reuses 29-day-old authoritative About without live fetch and keeps original timestamp', async () => {
  const twentyNineDaysAgo = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString();
  const eightDescriptions = Array.from({ length: 8 }, (_, i) => ({
    videoId: `vid-prb-reuse-${i + 1}`,
    description: `Swing trade journal #${i + 1}.`,
  }));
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
    recentVideoDescriptionsLoader: async () => eightDescriptions,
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
    const deadlineAt = Date.now() + 400;
    const fastEmptyFetch: typeof fetch = async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 50));
      return new Response('<html><body></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    const res = await fetchPublicAboutEvidence(
      'https://www.youtube.com/channel/UCemptyroot',
      fastEmptyFetch,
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
    const deadlineAt = Date.now() + 400;
    const fastBioOnlyFetch: typeof fetch = async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 50));
      const html = '<html><head><meta name="description" content="Futures trading education channel."></head><body></body></html>';
      return new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    const res = await fetchPublicAboutEvidence(
      'https://www.youtube.com/channel/UCbioonly',
      fastBioOnlyFetch,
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

test('browserCommunityFallback excludes pre-render not-started outcomes from failed/entered counts while keeping budget-exhausted timeouts', () => {
  const src = fs.readFileSync(new URL('./browserCommunityFallback.ts', import.meta.url), 'utf8');
  assert.match(src, /const PRE_RENDER_NOT_STARTED_REASONS = new Set\(\['disabled', 'semaphore-timeout', 'egress-proxy-unavailable'\]\)/);
  assert.match(src, /oc\.kind === 'transient-failure' && reason === 'cooldown'/);
  assert.match(src, /if \(isDeferred \|\| isPreRenderNotStartedOutcome\(result\)\) \{\s*abandonBrowserRender\(\{ windowId: renderStart\.windowId, deferred: isDeferred \}\);/);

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

test('fetchLiveYouTubeChannelData sets aboutSurfaceComplete only when both /about and root are conclusive and untruncated', async () => {
  resetPublicAboutPacingForTests();
  try {
    const htmlWithLink = '<html><head><meta name="description" content="Futures trading education."></head><body><script>var ytInitialData = {"metadata":{"channelMetadataRenderer":{"description":"Futures trading education."}},"contents":{"channelExternalLinkViewModel":{"link":{"content":"https://example.com/root-link"}}}};</script></body></html>';
    const htmlOk = '<html><head><meta name="description" content="Futures trading education."></head><body></body></html>';

    // /about returns 500 while root has a link -> partial, NOT aboutSurfaceComplete
    const about500RootOk: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/about')) return new Response('server error', { status: 500, headers: { 'content-type': 'text/plain' } });
      return new Response(htmlWithLink, { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const r1 = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCabout500', false, about500RootOk);
    assert.ok(r1);
    assert.deepEqual(r1.channelLinks, ['https://example.com/root-link']);
    assert.equal(r1.aboutSurfaceComplete, undefined);

    // /about OK while root returns 500 -> partial, NOT aboutSurfaceComplete
    const aboutOkRoot500: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/about')) return new Response(htmlWithLink, { status: 200, headers: { 'content-type': 'text/html' } });
      return new Response('server error', { status: 500, headers: { 'content-type': 'text/plain' } });
    };
    const r2 = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCroot500', false, aboutOkRoot500);
    assert.ok(r2);
    assert.equal(r2.aboutSurfaceComplete, undefined);

    // Both /about and root OK -> aboutSurfaceComplete = true
    const bothOk: typeof fetch = async () => new Response(htmlOk, { status: 200, headers: { 'content-type': 'text/html' } });
    const r3 = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCbothok', false, bothOk);
    assert.ok(r3);
    assert.equal(r3.aboutSurfaceComplete, true);

    // Definitive /about 404 + OK root (even with zero links) -> aboutSurfaceComplete = true
    const about404RootOk: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/about')) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
      return new Response(htmlOk, { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const r4 = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCabout404', false, about404RootOk);
    assert.ok(r4);
    assert.equal(r4.externalLinksIncomplete, undefined);
    assert.equal(r4.aboutSurfaceComplete, true);

    // Also verify fetchPublicAboutEvidence sets aboutSurfaceComplete on conclusive /about 404 + OK root
    const e4 = await fetchPublicAboutEvidence('https://www.youtube.com/channel/UCevabout404', about404RootOk, { callerClass: 'admission' });
    assert.equal(e4.status, 'AVAILABLE');
    assert.equal(e4.about?.externalLinksIncomplete, undefined);
    assert.equal(e4.about?.aboutSurfaceComplete, true);

    // And fetchPublicAboutEvidence does NOT set aboutSurfaceComplete when /about succeeds with link and root returns 500
    const ePartial = await fetchPublicAboutEvidence('https://www.youtube.com/channel/UCevpartial', aboutOkRoot500, { callerClass: 'admission' });
    assert.equal(ePartial.status, 'AVAILABLE');
    assert.equal(ePartial.about?.aboutSurfaceComplete, undefined);
  } finally {
    resetPublicAboutPacingForTests();
  }
});

test('fetchPublicAboutEvidence marks externalLinksIncomplete when root is skipped even if About supplied a link, and preserves DEADLINE_EXCEEDED on empty About', async () => {
  resetPublicAboutPacingForTests();
  try {
    // About returns before the deadline (50ms < 400ms), then root hits the pacer deadline (~1000ms > 400ms).
    const aboutWithLink = '<html><head><meta name="description" content="Trading setup."></head><body><script>var ytInitialData = {"metadata":{"channelMetadataRenderer":{"description":"Trading setup."}},"contents":{"channelExternalLinkViewModel":{"link":{"content":"https://example.com/about-link"}}}};</script></body></html>';
    const r1 = await fetchPublicAboutEvidence(
      'https://www.youtube.com/channel/UClinkrootdead',
      async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
        return new Response(aboutWithLink, { status: 200, headers: { 'content-type': 'text/html' } });
      },
      { callerClass: 'admission', deadlineAt: Date.now() + 400 },
    );
    assert.equal(r1.status, 'AVAILABLE');
    assert.equal(r1.about?.externalLinksIncomplete, true);
    assert.equal(r1.about?.rootSkippedByDeadline, true);
    assert.equal(r1.about?.aboutSurfaceComplete, undefined);

    resetPublicAboutPacingForTests();
    // Empty About returns quickly, but root pacer slot (~1000ms) misses deadline (400ms) -> DEADLINE_EXCEEDED
    const r2 = await fetchPublicAboutEvidence(
      'https://www.youtube.com/channel/UCemptypacerdead',
      async () => new Response('<html><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      { callerClass: 'retry', deadlineAt: Date.now() + 400 },
    );
    assert.equal(r2.status, 'TEMPORARY_FAILURE');
    assert.equal(r2.reason, 'DEADLINE_EXCEEDED');
  } finally {
    resetPublicAboutPacingForTests();
  }
});

test('persistCommunityRetryAboutCache writes explicit empty fields and enforces freshness guard against older overwrites', async () => {
  // Simulate the jobs table row to exercise both stale (updated) and newer (rejected) snapshots.
  const store = new Map<string, Record<string, any>>([
    ['job-empty', { description: 'Old bio', channelLinks: ['https://old.example'], videoDescriptions: ['keep me'], aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: '2027-01-01T00:00:00.000Z' }],
    ['job-newer', { description: 'Newer admission bio', channelLinks: ['https://new.example'], aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: '2027-01-03T00:00:00.000Z' }],
  ]);
  const db = {
    async query(sql: string, params?: unknown[]) {
      const id = String(params?.[0] || '');
      const patch = JSON.parse(String(params?.[1] || '{}'));
      const current = store.get(id);
      if (!current) return { rows: [], rowCount: 0 };
      const hasTsGuard = sql.includes("aboutEvidenceObservedAt')::timestamptz < ($2::jsonb->>'aboutEvidenceObservedAt')::timestamptz");
      assert.ok(hasTsGuard, 'UPDATE must include atomic timestamptz freshness guard');
      assert.match(sql, /CASE WHEN jsonb_typeof\(payload->'cachedMetadata'\)='object' THEN payload->'cachedMetadata' ELSE '\{\}'::jsonb END \|\| \$2::jsonb/);
      const curAuth = current.aboutEvidenceAuthoritative === true;
      const curMs = Date.parse(String(current.aboutEvidenceObservedAt || ''));
      const nextMs = Date.parse(String(patch.aboutEvidenceObservedAt || ''));
      if (curAuth && Number.isFinite(curMs) && !(curMs < nextMs)) {
        return { rows: [], rowCount: 0 };
      }
      store.set(id, { ...current, ...patch });
      return { rows: [], rowCount: 1 };
    },
  };

  // Newer authoritative empty refresh replaces stale values while preserving sibling metadata.
  await persistCommunityRetryAboutCache(
    'job-empty',
    {
      description: '',
      channelLinks: [],
      aboutEvidenceAuthoritative: true,
      aboutEvidenceObservedAt: '2027-01-02T00:00:00.000Z',
    },
    db,
  );
  assert.equal(store.get('job-empty')?.description, '');
  assert.deepEqual(store.get('job-empty')?.channelLinks, []);
  assert.deepEqual(store.get('job-empty')?.videoDescriptions, ['keep me']);
  assert.equal(store.get('job-empty')?.aboutEvidenceObservedAt, '2027-01-02T00:00:00.000Z');

  // Older retry refresh must NOT overwrite a newer admission snapshot.
  await persistCommunityRetryAboutCache(
    'job-newer',
    {
      description: 'Stale retry bio',
      channelLinks: ['https://stale.example'],
      aboutEvidenceAuthoritative: true,
      aboutEvidenceObservedAt: '2027-01-02T00:00:00.000Z',
    },
    db,
  );
  assert.equal(store.get('job-newer')?.description, 'Newer admission bio');
  assert.deepEqual(store.get('job-newer')?.channelLinks, ['https://new.example']);
  assert.equal(store.get('job-newer')?.aboutEvidenceObservedAt, '2027-01-03T00:00:00.000Z');
});

test('pacer normal lane fails fast behind queued high-priority waiters and purges expired waiters cleanly', async () => {
  resetPublicAboutPacingForTests();
  try {
    const fakeFetch: typeof fetch = async () => new Response('<html><body>ok</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });

    // Consume immediate slot (next slot at +1000ms).
    await fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCseed2/about', 0, fakeFetch, 5_000, undefined, { callerClass: 'retry' });

    // Queue 2 high-priority waiters with generous deadlines (take +1000ms and +2000ms).
    const h1 = fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UChigh1/about', 0, fakeFetch, 5_000, Date.now() + 5_000, { callerClass: 'admission' });
    const h2 = fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UChigh2/about', 0, fakeFetch, 5_000, Date.now() + 5_000, { callerClass: 'search' });

    // Normal request with deadline +1500ms would sit behind both high waiters (earliest start ~+3000ms) -> immediate fail-fast!
    const startedAt = Date.now();
    const normal = await fetchPublicYouTubePageDetailed(
      'https://www.youtube.com/channel/UCnormfast/about',
      0,
      fakeFetch,
      5_000,
      Date.now() + 1_500,
      { callerClass: 'retry' },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.equal(normal.status, 'TEMPORARY_FAILURE');
    assert.equal(normal.reason, 'DEADLINE_EXCEEDED');
    assert.ok(elapsedMs < 250, `expected normal lane fail-fast behind high queue, took ${elapsedMs}ms`);

    const [r1, r2] = await Promise.all([h1, h2]);
    assert.equal(r1.status, 'AVAILABLE');
    assert.equal(r2.status, 'AVAILABLE');

    // Also verify admission evidence source propagates deadlineAtMs and requires aboutSurfaceComplete
    const evidenceSrc = fs.readFileSync(new URL('./channelAdmission/evidence.ts', import.meta.url), 'utf8');
    assert.match(evidenceSrc, /'admission',\s*deadlineAtMs,/);
    assert.match(evidenceSrc, /\{ callerClass: 'admission', deadlineAt: deadlineAtMs \}/);
    assert.match(evidenceSrc, /res\.about\?\.aboutSurfaceComplete === true/);
    assert.match(evidenceSrc, /res\.about\?\.rootSkippedByDeadline !== true/);
  } finally {
    resetPublicAboutPacingForTests();
  }
});

test('pacer purges stale expired waiters before estimating start and clears idle slot timer when last waiter expires', async () => {
  resetPublicAboutPacingForTests();
  const realNow = Date.now;
  try {
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    const fakeFetch: typeof fetch = async () => new Response('<html><body>ok</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });

    // Consume slot 0 (next slot at fakeNow + 1000).
    await fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCp0/about', 0, fakeFetch, 5_000, undefined, { callerClass: 'retry' });
    // Queue a waiter whose deadline is fakeNow + 1_100 (AFTER slot +1_000 so it truly queues, BEFORE jump +1_200 so it expires).
    const expiring = fetchPublicYouTubePageDetailed(
      'https://www.youtube.com/channel/UCexp/about',
      0,
      fakeFetch,
      5_000,
      fakeNow + 1_100,
      { callerClass: 'retry' },
    );
    // Must genuinely queue (not fail fast) before clock advances.
    assert.equal(publicAboutPacerTelemetrySnapshot(fakeNow).byCallerClass.retry.requestsDeadlineRejected, 0);
    // Advance virtual clock past expiry and past slot before the callback fires.
    fakeNow += 1_200;
    const viable = await fetchPublicYouTubePageDetailed(
      'https://www.youtube.com/channel/UCviable/about',
      0,
      fakeFetch,
      5_000,
      fakeNow + 200,
      { callerClass: 'retry' },
    );
    assert.equal(viable.status, 'AVAILABLE');
    const expRes = await expiring;
    assert.equal(expRes.status, 'TEMPORARY_FAILURE');
    assert.equal(expRes.reason, 'DEADLINE_EXCEEDED');
    assert.equal(publicAboutPacerTelemetrySnapshot(fakeNow).byCallerClass.retry.requestsDeadlineRejected, 1);
  } finally {
    Date.now = realNow;
    resetPublicAboutPacingForTests();
  }
});

test('waiter deadlineTimer cancels idle pacerSlotTimer immediately when last queued waiter expires after high-priority grant', async () => {
  resetPublicAboutPacingForTests();
  try {
    const fakeFetch: typeof fetch = async () => new Response('<html><body>ok</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });

    // Consume slot 0 (next slot at +1000ms).
    await fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UCt0/about', 0, fakeFetch, 5_000, undefined, { callerClass: 'retry' });
    // Queue normal waiter with deadline +1400ms (viable before high-priority arrives).
    const normalP = fetchPublicYouTubePageDetailed(
      'https://www.youtube.com/channel/UCtnorm/about',
      0,
      fakeFetch,
      5_000,
      Date.now() + 1_400,
      { callerClass: 'retry' },
    );
    // Queue high-priority waiter that steals the +1000ms slot and pushes next slot to +2000ms (past normal's +1400ms deadline).
    const highP = fetchPublicYouTubePageDetailed(
      'https://www.youtube.com/channel/UCthigh/about',
      0,
      fakeFetch,
      5_000,
      Date.now() + 3_000,
      { callerClass: 'admission' },
    );

    const highRes = await highP;
    assert.equal(highRes.status, 'AVAILABLE');
    // Slot timer is active while normal waiter is still waiting.
    assert.equal(hasActivePacerSlotTimerForTests(), true);

    // Wait for normal waiter's own deadlineTimer to expire (NO follow-up request submitted!).
    const normalRes = await normalP;
    assert.equal(normalRes.status, 'TEMPORARY_FAILURE');
    assert.equal(normalRes.reason, 'DEADLINE_EXCEEDED');
    assert.equal(hasActivePacerSlotTimerForTests(), false);
  } finally {
    resetPublicAboutPacingForTests();
  }
});
