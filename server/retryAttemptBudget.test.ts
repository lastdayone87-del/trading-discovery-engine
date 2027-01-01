import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LEGACY_RETRY_MAX_PAGES,
  DEFAULT_LEGACY_RETRY_MAX_SLICES,
  DEFAULT_LEGACY_RETRY_MAX_URLS,
  DEFAULT_LEGACY_RETRY_WALL_CLOCK_MS,
  MAX_LEGACY_RETRY_TRACKED_URLS,
  createRetryStageTimer,
  emitRetryStageTiming,
  mergeLegacyRetryState,
  resolveLegacyRetryBudget,
  resolveLegacyRetryState,
  shouldDeferLegacyRetrySlice,
  type LegacyRetryProgress,
} from './retryAttemptBudget';
import { crawlExternalLinks, runChannelInspection } from './inspector';
import { persistLegacyRetryState } from './queueManager';

const PUBLIC_RESOLVER = async () => ['93.184.216.1'];

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function makeRichPage(title: string, childLinks: string[] = []): string {
  const nav = childLinks.map(href => `<a href="${href}">Link</a>`).join(' ');
  return `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><p>Welcome to our trading desk and market analysis resources.</p>${nav}</body></html>`;
}

test('resolveLegacyRetryBudget applies defaults and clamps env bounds', () => {
  const defaults = resolveLegacyRetryBudget({}, undefined, 1000);
  assert.equal(defaults.maxUrls, DEFAULT_LEGACY_RETRY_MAX_URLS);
  assert.equal(defaults.maxPages, DEFAULT_LEGACY_RETRY_MAX_PAGES);
  assert.equal(defaults.wallClockMs, DEFAULT_LEGACY_RETRY_WALL_CLOCK_MS);
  assert.equal(defaults.maxSlices, DEFAULT_LEGACY_RETRY_MAX_SLICES);
  assert.equal(defaults.deadlineAt, 1000 + DEFAULT_LEGACY_RETRY_WALL_CLOCK_MS);
  assert.deepEqual(defaults.state, { completedUrls: [], deferredUrls: [], sliceCount: 0 });

  const clampedHigh = resolveLegacyRetryBudget({
    LEGACY_RETRY_MAX_URLS_PER_ATTEMPT: '999',
    LEGACY_RETRY_MAX_PAGES_PER_ATTEMPT: '500',
    LEGACY_RETRY_WALL_CLOCK_BUDGET_MS: '999999',
    LEGACY_RETRY_MAX_SLICES: '999',
  }, undefined, 5000);
  assert.equal(clampedHigh.maxUrls, 20);
  assert.equal(clampedHigh.maxPages, 100);
  assert.equal(clampedHigh.wallClockMs, 180_000);
  assert.equal(clampedHigh.maxSlices, 100);

  const clampedLow = resolveLegacyRetryBudget({
    LEGACY_RETRY_MAX_URLS_PER_ATTEMPT: '0',
    LEGACY_RETRY_MAX_PAGES_PER_ATTEMPT: '-5',
    LEGACY_RETRY_WALL_CLOCK_BUDGET_MS: '10',
    LEGACY_RETRY_MAX_SLICES: '0',
  }, undefined, 5000);
  assert.equal(clampedLow.maxUrls, 1);
  assert.equal(clampedLow.maxPages, 1);
  assert.equal(clampedLow.wallClockMs, 10_000);
  assert.equal(clampedLow.maxSlices, 1);
});

test('resolveLegacyRetryState sanitizes malformed inputs and bounds array sizes', () => {
  assert.deepEqual(resolveLegacyRetryState(null), { completedUrls: [], deferredUrls: [], sliceCount: 0 });
  assert.deepEqual(resolveLegacyRetryState([]), { completedUrls: [], deferredUrls: [], sliceCount: 0 });

  const manyUrls = Array.from({ length: MAX_LEGACY_RETRY_TRACKED_URLS + 30 }, (_, i) => `https://site-${i}.example/`);
  const parsed = resolveLegacyRetryState({
    completedUrls: [...manyUrls, '   ', 42, manyUrls[0]],
    deferredUrls: [' https://pending.example/ ', 'https://pending.example/'],
    sliceCount: '7',
  });
  assert.equal(parsed.completedUrls.length, MAX_LEGACY_RETRY_TRACKED_URLS);
  assert.deepEqual(parsed.deferredUrls, ['https://pending.example/']);
  assert.equal(parsed.sliceCount, 7);
});

test('mergeLegacyRetryState advances monotonically and drops completed URLs from deferred', () => {
  const prev = {
    completedUrls: ['https://a.example/'],
    deferredUrls: ['https://b.example/', 'https://c.example/'],
    sliceCount: 1,
  };
  const midCheckpoint = mergeLegacyRetryState(prev, ['https://b.example/'], ['https://c.example/', 'https://d.example/'], false);
  assert.equal(midCheckpoint.sliceCount, 1);
  assert.deepEqual(midCheckpoint.completedUrls, ['https://a.example/', 'https://b.example/']);
  assert.deepEqual(midCheckpoint.deferredUrls, ['https://c.example/', 'https://d.example/']);

  const endOfSlice = mergeLegacyRetryState(prev, ['https://b.example/'], ['https://c.example/', 'https://b.example/'], true);
  assert.equal(endOfSlice.sliceCount, 2);
  assert.deepEqual(endOfSlice.completedUrls, ['https://a.example/', 'https://b.example/']);
  assert.deepEqual(endOfSlice.deferredUrls, ['https://c.example/']);
});

test('shouldDeferLegacyRetrySlice guards against zero-progress loops and maxSlices exhaustion', () => {
  const budget = resolveLegacyRetryBudget({ LEGACY_RETRY_MAX_SLICES: '3' });
  const baseProgress: LegacyRetryProgress = {
    completedUrls: ['https://a.example/'],
    deferredUrls: ['https://b.example/'],
    seedsAttempted: 1,
    pagesInspected: 2,
    budgetHit: true,
  };

  assert.equal(shouldDeferLegacyRetrySlice(budget, baseProgress, { completedUrls: ['https://a.example/'], deferredUrls: ['https://b.example/'], sliceCount: 1 }), true);
  assert.equal(shouldDeferLegacyRetrySlice(budget, { ...baseProgress, budgetHit: false }, { completedUrls: ['https://a.example/'], deferredUrls: ['https://b.example/'], sliceCount: 1 }), false);
  assert.equal(shouldDeferLegacyRetrySlice(budget, baseProgress, { completedUrls: ['https://a.example/'], deferredUrls: [], sliceCount: 1 }), false);
  assert.equal(shouldDeferLegacyRetrySlice(budget, { ...baseProgress, completedUrls: [] }, { completedUrls: [], deferredUrls: ['https://b.example/'], sliceCount: 1 }), false);
  assert.equal(shouldDeferLegacyRetrySlice(budget, baseProgress, { completedUrls: ['https://a.example/'], deferredUrls: ['https://b.example/'], sliceCount: 3 }), false);
});

test('createRetryStageTimer records mode, stage durations, counts, eventLoopLagMaxMs, and emits valid JSON', async () => {
  let tick = 1000;
  const timer = createRetryStageTimer('pending', { jobId: 'job-1', channelId: 'UCtest123' }, () => tick);
  timer.setMode('ledger');
  await timer.measure('ledgerPrepMs', async () => { tick += 45; });
  await timer.measure('youtubeAboutMs', async () => { tick += 120; });
  await timer.measure('youtubeApiDescsMs', async () => { tick += 200; });
  await timer.measure('innertubeMs', async () => { tick += 150; });
  await timer.measure('videosScrapeMs', async () => { tick += 80; });
  await timer.measure('staticWebsiteMs', async () => { tick += 300; });
  timer.recordCounts({ seedsAttempted: 4, seedsDeferred: 2, pagesInspected: 11, budgetHit: true });

  const timings = timer.finish();
  assert.equal(timings.event, 'community_retry_stage_timing');
  assert.equal(timings.jobId, 'job-1');
  assert.equal(timings.channelId, 'UCtest123');
  assert.equal(timings.mode, 'ledger');
  assert.equal(timings.ledgerPrepMs, 45);
  assert.equal(timings.youtubeAboutMs, 120);
  assert.equal(timings.youtubeApiDescsMs, 200);
  assert.equal(timings.innertubeMs, 150);
  assert.equal(timings.videosScrapeMs, 80);
  assert.equal(timings.staticWebsiteMs, 300);
  assert.equal(timings.totalMs, 895);
  assert.equal(timings.seedsAttempted, 4);
  assert.equal(timings.seedsDeferred, 2);
  assert.equal(timings.pagesInspected, 11);
  assert.equal(timings.budgetHit, true);
  assert.ok(Number.isFinite(timings.eventLoopLagMaxMs) && timings.eventLoopLagMaxMs >= 0);

  const logged: string[] = [];
  const origLog = console.log;
  console.log = (msg?: unknown) => { logged.push(String(msg)); };
  try {
    emitRetryStageTiming(timings);
  } finally {
    console.log = origLog;
  }
  assert.equal(logged.length, 1);
  assert.deepEqual(JSON.parse(logged[0]), timings);
});

test('crawlExternalLinks respects sliceBudget maxPages and deadlineAt without silent drops', async () => {
  const fetched: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    fetched.push(url);
    if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
    if (url === 'https://alpha.example/') {
      return htmlResponse(makeRichPage('Alpha Home', [
        'https://alpha.example/community',
        'https://alpha.example/about',
        'https://alpha.example/support',
        'https://alpha.example/contact',
      ]));
    }
    return htmlResponse(makeRichPage(`Child ${url}`));
  };

  // maxPages = 0 must skip root fetch and emit PARTIALLY_INSPECTED + budgetCut.
  const zeroRes = await crawlExternalLinks(
    ['https://alpha.example/'],
    [],
    undefined,
    fetchImpl,
    'CREATOR_WEBSITES',
    false,
    undefined,
    false,
    undefined,
    null,
    false,
    undefined,
    undefined,
    PUBLIC_RESOLVER,
    { maxPages: 0, deadlineAt: Date.now() + 30_000 },
  );
  assert.equal(fetched.length, 0);
  assert.equal(zeroRes.budgetCut, true);
  assert.equal(zeroRes.outcome, 'PARTIALLY_INSPECTED');
  assert.equal(zeroRes.observations[0]?.retryable, true);

  // maxPages = 2 fetches root + 1 child, then cuts child exploration cleanly.
  const boundedRes = await crawlExternalLinks(
    ['https://alpha.example/'],
    [],
    undefined,
    fetchImpl,
    'CREATOR_WEBSITES',
    false,
    undefined,
    false,
    undefined,
    null,
    false,
    undefined,
    undefined,
    PUBLIC_RESOLVER,
    { maxPages: 2, deadlineAt: Date.now() + 30_000 },
  );
  assert.equal(boundedRes.budgetCut, true);
  assert.equal(boundedRes.outcome, 'PARTIALLY_INSPECTED');
  const rootObs = boundedRes.observations.find(o => o.requestedUrl === 'https://alpha.example/' && o.httpStatus === 200);
  assert.ok(rootObs);
  assert.equal(rootObs.telemetry?.pagesInspected, 2);

  // Expired deadline stops before fetching root.
  const beforeExpiredCount = fetched.length;
  const expiredRes = await crawlExternalLinks(
    ['https://alpha.example/'],
    [],
    undefined,
    fetchImpl,
    'CREATOR_WEBSITES',
    false,
    undefined,
    false,
    undefined,
    null,
    false,
    undefined,
    undefined,
    PUBLIC_RESOLVER,
    { maxPages: 10, deadlineAt: Date.now() - 1 },
  );
  assert.equal(fetched.length, beforeExpiredCount);
  assert.equal(expiredRes.budgetCut, true);
  assert.equal(expiredRes.outcome, 'PARTIALLY_INSPECTED');
});

test('runChannelInspection slices legacy retries across attempts, checkpoints mid-slice, and resumes without dropping URLs', async () => {
  const urls = [
    'https://one.example/',
    'https://two.example/',
    'https://three.example/',
    'https://four.example/',
  ];
  const seenSlice1: string[] = [];
  const checkpointsSlice1: LegacyRetryProgress[] = [];
  const makeFetch = (sink: string[]): typeof fetch => async (input) => {
    const url = String(input);
    if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
    sink.push(url);
    return htmlResponse(makeRichPage(`Page ${url}`));
  };
  const baseChannel = {
    channelId: 'UClegacySliceTest',
    channelName: 'Legacy Slice Trader',
    channelBio: urls.join(' '),
    channelLinks: urls,
    videoDescriptions: Array.from({ length: 8 }, (_, i) => `Trading video ${i + 1} summary with market structure notes.`),
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: new Date().toISOString(),
    youtubeUrl: 'https://www.youtube.com/channel/UClegacySliceTest',
    creatorLikelyTrading: true,
    destinationResolver: PUBLIC_RESOLVER,
    renderedFallback: async (seedUrl: string) => ({
      foundInvite: null,
      foundLocation: seedUrl,
      candidates: [],
      inspectedPages: 1,
      scrolls: 0,
      clicks: 0,
      complete: true,
      retryable: false,
      timedOut: false,
      detail: 'rendered clean',
    }),
  };

  // Slice 1: maxUrls = 2, so 2 URLs execute and 2 are durably deferred.
  const timer1 = createRetryStageTimer('legacy', { jobId: 'job-s1', channelId: 'UClegacySliceTest' });
  const budget1 = {
    maxUrls: 2,
    maxPages: 18,
    wallClockMs: 60_000,
    deadlineAt: Date.now() + 60_000,
    maxSlices: 10,
    state: { completedUrls: [], deferredUrls: [], sliceCount: 0 },
  };
  const res1 = await runChannelInspection({
    ...baseChannel,
    externalFetchImpl: makeFetch(seenSlice1),
    legacyRetryBudget: budget1,
    stageTimer: timer1,
    onLegacySeedProgress: async (progress) => {
      checkpointsSlice1.push(progress);
    },
  });
  assert.ok(res1.legacyRetryProgress);
  assert.equal(res1.legacyRetryProgress.seedsAttempted, 2);
  assert.equal(res1.legacyRetryProgress.completedUrls.length, 2);
  assert.equal(res1.legacyRetryProgress.deferredUrls.length, 2);
  assert.equal(res1.legacyRetryProgress.budgetHit, true);
  assert.ok(res1.retryDirective, 'deferred legacy URLs must keep retryDirective active');
  assert.equal(checkpointsSlice1.length, 2, 'mid-slice checkpoint must fire after every completed seed');
  // Simulate worker interruption right after seed 1: remaining 3 URLs are already recorded.
  assert.equal(checkpointsSlice1[0].completedUrls.length, 1);
  assert.equal(checkpointsSlice1[0].deferredUrls.length, 3);
  const timings1 = timer1.finish();
  assert.equal(timings1.seedsAttempted, 2);
  assert.equal(timings1.seedsDeferred, 2);
  assert.equal(timings1.budgetHit, true);
  assert.ok(timings1.staticWebsiteMs >= 0);

  // Slice 2: resume from merged state — skips Slice 1 completed URLs, crawls remaining 2.
  const state2 = mergeLegacyRetryState(
    budget1.state,
    res1.legacyRetryProgress.completedUrls,
    res1.legacyRetryProgress.deferredUrls,
    true,
  );
  assert.equal(shouldDeferLegacyRetrySlice(budget1, res1.legacyRetryProgress, state2), true);

  const seenSlice2: string[] = [];
  const res2 = await runChannelInspection({
    ...baseChannel,
    externalFetchImpl: makeFetch(seenSlice2),
    legacyRetryBudget: {
      ...budget1,
      deadlineAt: Date.now() + 60_000,
      state: state2,
    },
  });
  assert.ok(res2.legacyRetryProgress);
  assert.equal(res2.legacyRetryProgress.seedsAttempted, 2);
  assert.equal(res2.legacyRetryProgress.completedUrls.length, 2);
  assert.equal(res2.legacyRetryProgress.deferredUrls.length, 0);
  assert.equal(res2.legacyRetryProgress.budgetHit, false);
  const overlap = seenSlice2.filter(u => seenSlice1.includes(u));
  assert.deepEqual(overlap, [], 'Slice 2 must not re-fetch URLs completed in Slice 1');
  const combined = new Set([...seenSlice1, ...seenSlice2]);
  for (const url of urls) {
    assert.ok(combined.has(url), `URL ${url} must be covered across slices without silent drop`);
  }
});

test('runChannelInspection leaves non-legacy callers unbounded when legacyRetryBudget is omitted', async () => {
  const urls = [
    'https://u1.example/',
    'https://u2.example/',
    'https://u3.example/',
    'https://u4.example/',
  ];
  const seen: string[] = [];
  const res = await runChannelInspection({
    channelId: 'UCnonLegacy',
    channelName: 'Non Legacy Trader',
    channelBio: urls.join(' '),
    channelLinks: urls,
    videoDescriptions: Array.from({ length: 8 }, (_, i) => `Video ${i + 1} description text.`),
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: new Date().toISOString(),
    youtubeUrl: 'https://www.youtube.com/channel/UCnonLegacy',
    creatorLikelyTrading: false,
    destinationResolver: PUBLIC_RESOLVER,
    externalFetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
      seen.push(url);
      return htmlResponse(makeRichPage(`Page ${url}`));
    },
  });
  assert.equal(res.legacyRetryProgress, undefined);
  assert.equal(seen.length, 4);
});

test('persistLegacyRetryState writes state and clears key when reset to empty', async () => {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const mockDb = {
    async query(sql: string, params?: unknown[]) {
      queries.push({ sql, params });
      return { rowCount: 1 };
    },
  };

  await persistLegacyRetryState(
    'job-123',
    { completedUrls: ['https://a.example/'], deferredUrls: ['https://b.example/'], sliceCount: 1 },
    mockDb,
  );
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /jsonb_set\(payload,'\{legacyRetryState\}'/);
  assert.deepEqual(JSON.parse(String(queries[0].params?.[1])), {
    completedUrls: ['https://a.example/'],
    deferredUrls: ['https://b.example/'],
    sliceCount: 1,
  });

  await persistLegacyRetryState(
    'job-123',
    { completedUrls: [], deferredUrls: [], sliceCount: 0 },
    mockDb,
    { workerId: 'worker-1', attemptNumber: 2, generation: 0 },
  );
  assert.equal(queries.length, 2);
  assert.match(queries[1].sql, /payload - 'legacyRetryState'/);
  assert.match(queries[1].sql, /locked_by=\$2/);
  assert.match(queries[1].sql, /attempts=\$3/);
  assert.match(queries[1].sql, /reopen_generation=\$4/);
  assert.deepEqual(queries[1].params?.slice(1), ['worker-1', 2, 0]);
});

test('mergeLegacyRetryState clears deferred URLs across normalized variants', () => {
  const prev = {
    completedUrls: [],
    deferredUrls: ['https://EXAMPLE.com/', 'https://other.example/page#top'],
    sliceCount: 1,
  };
  const merged = mergeLegacyRetryState(
    prev,
    ['https://example.com', 'https://other.example/page'],
    [],
    true,
  );
  assert.deepEqual(merged.deferredUrls, []);
  assert.equal(merged.completedUrls.length, 2);
  assert.equal(merged.sliceCount, 2);
});

test('persistLegacyRetryState includes claim-ownership guards on non-empty writes', async () => {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const mockDb = {
    async query(sql: string, params?: unknown[]) {
      queries.push({ sql, params });
      return { rowCount: 1 };
    },
  };
  await persistLegacyRetryState(
    'job-456',
    { completedUrls: ['https://a.example/'], deferredUrls: ['https://b.example/'], sliceCount: 1 },
    mockDb,
    { workerId: 'w-9', attemptNumber: 3, generation: 1 },
  );
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /locked_by=\$3/);
  assert.match(queries[0].sql, /attempts=\$4/);
  assert.match(queries[0].sql, /reopen_generation=\$5/);
  assert.deepEqual(queries[0].params?.slice(2), ['w-9', 3, 1]);
});

test('crawlExternalLinks stops failing child fetches once sliceFetchAttempts hits sliceBudget.maxPages', async () => {
  const fetched: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
    fetched.push(url);
    if (url === 'https://failkids.example/') {
      return htmlResponse(makeRichPage('Home', [
        'https://failkids.example/a',
        'https://failkids.example/b',
        'https://failkids.example/c',
        'https://failkids.example/d',
        'https://failkids.example/e',
      ]));
    }
    return htmlResponse('not found', 404);
  };
  const res = await crawlExternalLinks(
    ['https://failkids.example/'],
    [],
    undefined,
    fetchImpl,
    'CREATOR_WEBSITES',
    false,
    undefined,
    false,
    undefined,
    null,
    false,
    undefined,
    undefined,
    PUBLIC_RESOLVER,
    { maxPages: 3, deadlineAt: Date.now() + 30_000 },
  );
  assert.equal(fetched.length, 3, 'root + 2 failing child fetches must stop at maxPages=3');
  assert.equal(res.budgetCut, true);
  assert.equal(res.outcome, 'PARTIALLY_INSPECTED');
});

test('runChannelInspection blocks renderedFallback when legacyBudget.maxPages is already exhausted on website and social loops', async () => {
  let renderedCalls = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
    return htmlResponse(makeRichPage(`Page ${url}`));
  };
  const resWeb = await runChannelInspection({
    channelId: 'UCmaxPagesWeb',
    channelName: 'MaxPages Trader',
    channelBio: 'https://webcap.example/',
    channelLinks: ['https://webcap.example/'],
    videoDescriptions: Array.from({ length: 8 }, (_, i) => `Video ${i + 1} desc.`),
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: new Date().toISOString(),
    youtubeUrl: 'https://www.youtube.com/channel/UCmaxPagesWeb',
    creatorLikelyTrading: true,
    destinationResolver: PUBLIC_RESOLVER,
    externalFetchImpl: fetchImpl,
    renderedFallback: async (seedUrl: string) => {
      renderedCalls++;
      return { foundInvite: null, foundLocation: seedUrl, candidates: [], inspectedPages: 1, scrolls: 0, clicks: 0, complete: true, retryable: false, timedOut: false, detail: 'rendered' };
    },
    legacyRetryBudget: {
      maxUrls: 6,
      maxPages: 1,
      wallClockMs: 60_000,
      deadlineAt: Date.now() + 60_000,
      maxSlices: 10,
      state: { completedUrls: [], deferredUrls: [], sliceCount: 0 },
    },
  });
  assert.equal(renderedCalls, 0, 'website renderedFallback must not run when maxPages=1 is already spent');
  assert.ok(resWeb.legacyRetryProgress?.budgetHit);
  assert.deepEqual(resWeb.legacyRetryProgress?.deferredUrls, ['https://webcap.example/']);
  assert.deepEqual(resWeb.legacyRetryProgress?.completedUrls, []);
  assert.ok(resWeb.retryDirective, 'zero-progress deferral must keep retryDirective active');
  const nextState = mergeLegacyRetryState(
    { completedUrls: [], deferredUrls: [], sliceCount: 0 },
    resWeb.legacyRetryProgress!.completedUrls,
    resWeb.legacyRetryProgress!.deferredUrls,
    true,
  );
  assert.equal(
    shouldDeferLegacyRetrySlice(
      { maxUrls: 6, maxPages: 1, wallClockMs: 60_000, deadlineAt: Date.now() + 60_000, maxSlices: 10, state: { completedUrls: [], deferredUrls: [], sliceCount: 0 } },
      resWeb.legacyRetryProgress!,
      nextState,
    ),
    false,
    'zero-progress slice must NOT defer attempt-free',
  );

  // Also exercise the socialBioUrls loop directly so regressions in social
  // page-budget exhaustion or renderedFallback gating fail this test.
  let socialRenderedCalls = 0;
  const resSoc = await runChannelInspection({
    channelId: 'UCmaxPagesSoc',
    channelName: 'MaxPages Social Trader',
    channelBio: 'https://www.instagram.com/maxpagessoc',
    channelLinks: ['https://www.instagram.com/maxpagessoc'],
    videoDescriptions: Array.from({ length: 8 }, (_, i) => `Video ${i + 1} desc.`),
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: new Date().toISOString(),
    youtubeUrl: 'https://www.youtube.com/channel/UCmaxPagesSoc',
    creatorLikelyTrading: true,
    destinationResolver: PUBLIC_RESOLVER,
    externalFetchImpl: fetchImpl,
    renderedFallback: async (seedUrl: string) => {
      socialRenderedCalls++;
      return { foundInvite: null, foundLocation: seedUrl, candidates: [], inspectedPages: 1, scrolls: 0, clicks: 0, complete: true, retryable: false, timedOut: false, detail: 'rendered' };
    },
    legacyRetryBudget: {
      maxUrls: 6,
      maxPages: 1,
      wallClockMs: 60_000,
      deadlineAt: Date.now() + 60_000,
      maxSlices: 10,
      state: { completedUrls: [], deferredUrls: [], sliceCount: 0 },
    },
  });
  assert.equal(socialRenderedCalls, 0, 'social renderedFallback must not run when maxPages=1 is already spent');
  assert.ok(resSoc.legacyRetryProgress?.budgetHit, 'social loop must report budgetHit when maxPages is exhausted');
  assert.ok(resSoc.legacyRetryProgress?.deferredUrls.some(u => u.includes('instagram.com/maxpagessoc')), 'social URL must be deferred when its renderedFallback is budget-gated');
  assert.ok(resSoc.steps.some(s => s.step === 'SOCIAL_BIO' && s.details.includes('skipped rendered fallback for social URL')), 'must explicitly execute the social loop renderedFallback guard');
});

test('runChannelInspection clears previously deferred URLs skipped by admission boundary and bounds messagingUrls', async () => {
  const seen: string[] = [];
  const res = await runChannelInspection({
    channelId: 'UCskipAndMsg',
    channelName: 'SkipAndMsg Trader',
    channelBio: 'https://t.me/s/traderone https://t.me/s/tradertwo https://valid.example/',
    channelLinks: ['https://t.me/s/traderone', 'https://t.me/s/tradertwo', 'https://valid.example/'],
    videoDescriptions: Array.from({ length: 8 }, (_, i) => `Video ${i + 1} desc.`),
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: new Date().toISOString(),
    youtubeUrl: 'https://www.youtube.com/channel/UCskipAndMsg',
    creatorLikelyTrading: false,
    destinationResolver: PUBLIC_RESOLVER,
    externalFetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
      seen.push(url);
      return htmlResponse(makeRichPage(`Preview ${url}`));
    },
    legacyRetryBudget: {
      maxUrls: 1,
      maxPages: 10,
      wallClockMs: 60_000,
      deadlineAt: Date.now() + 60_000,
      maxSlices: 10,
      state: { completedUrls: [], deferredUrls: ['https://t.me/s/tradertwo', 'https://bad.invalid/app.png'], sliceCount: 1 },
    },
  });
  assert.ok(res.legacyRetryProgress);
  assert.equal(res.legacyRetryProgress.seedsAttempted, 1, 'messagingUrls must count against legacyRetryBudget.maxUrls');
  assert.equal(res.legacyRetryProgress.budgetHit, true);
  assert.deepEqual(seen, ['https://t.me/s/tradertwo'], 'deferred messaging URL should be prioritized first');
  assert.ok(res.legacyRetryProgress.deferredUrls.includes('https://t.me/s/traderone'));
  assert.ok(res.legacyRetryProgress.deferredUrls.includes('https://valid.example/'));
});

test('createRetryStageTimer preserves thrown error and finishes cleanly', async () => {
  const timer = createRetryStageTimer('legacy', { jobId: 'job-err', channelId: 'UCerr' });
  await assert.rejects(
    timer.measure('staticWebsiteMs', async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  const finished = timer.finish();
  assert.equal(finished.event, 'community_retry_stage_timing');
  assert.ok(finished.staticWebsiteMs >= 0);
  assert.ok(Number.isFinite(finished.eventLoopLagMaxMs) && finished.eventLoopLagMaxMs >= 0);
});

test('crawlExternalLinks emits retryable PARTIALLY_INSPECTED when Discord iframe budget is exhausted', async () => {
  const discordFetches: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
    if (url === 'https://iframes.example/') {
      return htmlResponse(
        '<html><head><title>Frames</title></head><body><iframe src="https://discord.com/widget?id=111111111111111111"></iframe><iframe src="https://discord.com/widget?id=222222222222222222"></iframe></body></html>',
      );
    }
    if (/discord\.com\/api(?:\/v\d+)?\/guilds\//.test(url)) {
      discordFetches.push(url);
      return new Response(JSON.stringify({ id: '111111111111111111', name: 'Test Guild', instant_invite: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return htmlResponse('<html><body>ok</body></html>');
  };
  const res = await crawlExternalLinks(
    ['https://iframes.example/'],
    [],
    undefined,
    fetchImpl,
    'CREATOR_WEBSITES',
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    PUBLIC_RESOLVER,
    { maxPages: 1, deadlineAt: Date.now() + 60_000 },
  );
  assert.equal(discordFetches.length, 0, 'maxPages: 1 consumed by root must prevent fetching Discord iframe surfaces');
  assert.equal(res.budgetCut, true, 'truncated iframe crawl must set budgetCut');
  assert.equal(res.outcome, 'PARTIALLY_INSPECTED', 'truncated iframe crawl must not return clean INSPECTED_NO_MATCH');
  const iframePartials = res.observations.filter(o => o.outcome === 'PARTIALLY_INSPECTED' && o.retryable === true && o.failureClass === 'STATIC_BUDGET_GAP' && String(o.detail).includes('from same-page iframe'));
  assert.equal(iframePartials.length, 2, 'must emit retryable partial observation for every deferred iframe surface');

  // Permitted-fetch control: maxPages: 2 fetches 1 root + 1 widget and defers the 2nd widget.
  discordFetches.length = 0;
  const resTwo = await crawlExternalLinks(
    ['https://iframes.example/'],
    [],
    undefined,
    fetchImpl,
    'CREATOR_WEBSITES',
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    PUBLIC_RESOLVER,
    { maxPages: 2, deadlineAt: Date.now() + 60_000 },
  );
  assert.equal(discordFetches.length, 1, 'maxPages: 2 must permit exactly one widget fetch');
  assert.equal(resTwo.budgetCut, true);
  assert.equal(
    resTwo.observations.filter(o => o.outcome === 'PARTIALLY_INSPECTED' && o.failureClass === 'STATIC_BUDGET_GAP' && String(o.detail).includes('from same-page iframe')).length,
    1,
  );
});

test('crawlExternalLinks shares sliceFetchAttempts across links and guards same-origin iframe fetches', async () => {
  const fetched: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
    fetched.push(url);
    if (url === 'https://fail-seed.example/') {
      return htmlResponse('error', 500);
    }
    if (url === 'https://with-frame.example/') {
      return htmlResponse('<html><head><title>WithFrame</title></head><body><iframe src="/inner-frame"></iframe></body></html>');
    }
    return htmlResponse('<html><body>frame</body></html>');
  };

  // Multi-link call: failed seed consumes maxPages=1, so second seed must be deferred without fetching.
  const multi = await crawlExternalLinks(
    ['https://fail-seed.example/', 'https://second-seed.example/'],
    [],
    undefined,
    fetchImpl,
    'CREATOR_WEBSITES',
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    PUBLIC_RESOLVER,
    { maxPages: 1, deadlineAt: Date.now() + 60_000 },
  );
  assert.deepEqual(fetched, ['https://fail-seed.example/']);
  assert.equal(multi.budgetCut, true);

  // Same-origin iframe traversal: maxPages=1 allows root only and skips fetching /inner-frame.
  fetched.length = 0;
  const framed = await crawlExternalLinks(
    ['https://with-frame.example/'],
    [],
    undefined,
    fetchImpl,
    'CREATOR_WEBSITES',
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    PUBLIC_RESOLVER,
    { maxPages: 1, deadlineAt: Date.now() + 60_000 },
  );
  assert.deepEqual(fetched, ['https://with-frame.example/']);
  assert.equal(framed.budgetCut, true);
});

test('runChannelInspection re-injects absent deferred URLs, retires invalid ones, bounds Discord surfaces, and emits partial obs on rendered skip', async () => {
  const seen: string[] = [];
  const res = await runChannelInspection({
    channelId: 'UCdeferredAndDiscord',
    channelName: 'Deferred Trader',
    channelBio: 'https://discord.com/servers/guild-one-111111111111111111 https://discord.com/servers/guild-two-222222222222222222',
    channelLinks: [
      'https://discord.com/servers/guild-one-111111111111111111',
      'https://discord.com/servers/guild-two-222222222222222222',
    ],
    videoDescriptions: Array.from({ length: 8 }, (_, i) => `Video ${i + 1}`),
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: new Date().toISOString(),
    youtubeUrl: 'https://www.youtube.com/channel/UCdeferredAndDiscord',
    creatorLikelyTrading: true,
    destinationResolver: PUBLIC_RESOLVER,
    externalFetchImpl: async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
      return htmlResponse(makeRichPage(`Page ${url}`));
    },
    legacyRetryBudget: {
      maxUrls: 1,
      maxPages: 10,
      wallClockMs: 60_000,
      deadlineAt: Date.now() + 60_000,
      maxSlices: 10,
      state: {
        completedUrls: [],
        deferredUrls: ['https://absent-deferred.example/', 'not-a-valid-url'],
        sliceCount: 1,
      },
    },
  });
  assert.ok(res.legacyRetryProgress, 'legacy progress must be reported');
  assert.equal(res.legacyRetryProgress.seedsAttempted, 1, 'Discord public surfaces must consume legacyRetryBudget.maxUrls');
  assert.equal(res.legacyRetryProgress.budgetHit, true);
  assert.ok(res.legacyRetryProgress.deferredUrls.includes('https://absent-deferred.example/'), 'absent deferred URL must be re-injected and preserved');
  assert.ok(res.legacyRetryProgress.completedUrls.includes('not-a-valid-url'), 'invalid deferred URL must retire cleanly');
  assert.ok(
    res.legacyRetryProgress.deferredUrls.some(u => u.includes('guild-two-222222222222222222')),
    'excess Discord surface seed must be deferred',
  );

  // Confirm rendered-skip emits a retryable PARTIALLY_INSPECTED observation.
  const resSkip = await runChannelInspection({
    channelId: 'UCskipPartialObs',
    channelName: 'Skip Partial Trader',
    channelBio: 'https://skip-partial.example/',
    channelLinks: ['https://skip-partial.example/'],
    videoDescriptions: Array.from({ length: 8 }, (_, i) => `Video ${i + 1}`),
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: new Date().toISOString(),
    youtubeUrl: 'https://www.youtube.com/channel/UCskipPartialObs',
    creatorLikelyTrading: true,
    destinationResolver: PUBLIC_RESOLVER,
    externalFetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
      return htmlResponse(makeRichPage(`Clean ${url}`));
    },
    legacyRetryBudget: {
      maxUrls: 4,
      maxPages: 1,
      wallClockMs: 60_000,
      deadlineAt: Date.now() + 60_000,
      maxSlices: 10,
      state: { completedUrls: [], deferredUrls: [], sliceCount: 0 },
    },
  });
  assert.ok(
    resSkip.acquisitionOutcomes.some(o => o.outcome === 'PARTIALLY_INSPECTED' && o.retryable === true && o.failureClass === 'STATIC_BUDGET_GAP' && String(o.detail).includes('deferred by legacy retry budget')),
    'budget-skipped rendered fallback must record retryable PARTIALLY_INSPECTED observation',
  );
});

test('queueManager guards legacy deferred sweep before ledger completion and avoids premature mid-slice completed writes', async () => {
  const { readFileSync } = await import('node:fs');
  const queueSource = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  assert.match(
    queueSource,
    /const hasPendingLegacyDeferred = legacyRetryState\.deferredUrls\.length > 0\s*&& legacyRetryState\.sliceCount < legacyRetryBudget\.maxSlices;/,
    'must guard ledger transition while legacy deferred URLs remain under maxSlices',
  );
  assert.match(
    queueSource,
    /if \(!hasPendingLegacyDeferred && await runCommunityLedgerRetrySlice\(channel, job, rawDetails, stageTimer\)\) return true;/,
    'must finish active deferred legacy sweep before ledger can close the job',
  );
  assert.match(
    queueSource,
    /onLegacySeedProgress: async \(progress: LegacyRetryProgress\) => \{[\s\S]{0,400}mergeLegacyRetryState\(legacyRetryState, \[\], progress\.deferredUrls, false\)/,
    'onLegacySeedProgress must not persist newly completed URLs before observation/candidate persistence',
  );
  assert.match(
    queueSource,
    /candidatePersistenceOk\s*=\s*false/,
    'inspectAndValidateChannel catch must set candidatePersistenceOk = false',
  );
  assert.match(
    queueSource,
    /persistenceOk \? legacyProgress\.completedUrls : \[\]/,
    'processNextSearchJob must not commit completedUrls when candidatePersistenceOk is false',
  );
  assert.match(
    queueSource,
    /if \(persistenceOk && shouldDeferLegacyRetrySlice\(/,
    'failed candidate persistence must not trigger attempt-free legacy slice reschedule',
  );
});

test('wrapped deferredUrls aliases clear when unwrapped URL completes (both already-present and re-injected)', async () => {
  const unwrappedA = 'https://alias-present.example/';
  const wrappedA = `https://www.youtube.com/redirect?q=${encodeURIComponent(unwrappedA)}`;
  const unwrappedB = 'https://alias-reinject.example/';
  const wrappedB = `https://www.youtube.com/redirect?q=${encodeURIComponent(unwrappedB)}`;
  const fetched: string[] = [];

  const res = await runChannelInspection({
    channelId: 'UCaliasDeferred',
    channelName: 'Alias Deferred Trader',
    channelBio: unwrappedA,
    channelLinks: [unwrappedA],
    videoDescriptions: Array.from({ length: 8 }, (_, i) => `Video ${i + 1}`),
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: new Date().toISOString(),
    youtubeUrl: 'https://www.youtube.com/channel/UCaliasDeferred',
    creatorLikelyTrading: false,
    destinationResolver: PUBLIC_RESOLVER,
    externalFetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/robots.txt')) return htmlResponse('', 404);
      fetched.push(url);
      return htmlResponse(makeRichPage(`Clean ${url}`));
    },
    legacyRetryBudget: {
      maxUrls: 4,
      maxPages: 10,
      wallClockMs: 60_000,
      deadlineAt: Date.now() + 60_000,
      maxSlices: 10,
      state: { completedUrls: [], deferredUrls: [wrappedA, wrappedB], sliceCount: 1 },
    },
  });

  assert.ok(fetched.includes(unwrappedA), 'already-present unwrapped URL must be fetched');
  assert.ok(fetched.includes(unwrappedB), 're-injected unwrapped URL from wrapped deferredUrls must be fetched');
  assert.ok(res.legacyRetryProgress, 'must return legacyRetryProgress');
  const merged = mergeLegacyRetryState(
    { completedUrls: [], deferredUrls: [wrappedA, wrappedB], sliceCount: 1 },
    res.legacyRetryProgress.completedUrls,
    res.legacyRetryProgress.deferredUrls,
    true,
  );
  assert.deepEqual(
    merged.deferredUrls,
    [],
    'completing unwrapped URLs must clear both wrapped deferredUrls aliases from retry state',
  );
});

