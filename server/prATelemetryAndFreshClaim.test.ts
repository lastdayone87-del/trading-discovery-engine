import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  COMMUNITY_RETRY_BACKLOG_INTERVAL_FLOOR,
  COMMUNITY_RETRY_BACKLOG_INTERVAL_MODERATE,
  COMMUNITY_RETRY_BACKLOG_INTERVAL_NORMAL,
  chooseCommunityRetryLane,
  communityRetryFreshExistsSql,
  createCommunityRetryLaneScheduler,
  resolveBacklogIntervalForFreshAge,
} from './communityRetryLanePolicy';
import { createRetryStageTimer } from './retryAttemptBudget';
import {
  fetchPublicAboutEvidence,
  fetchPublicYouTubePageDetailed,
  maybeEmitPublicAboutPacerTelemetry,
  publicAboutPacerTelemetrySnapshot,
  resetPublicAboutPacingForTests,
} from './youtubePublicAbout';
import {
  abandonBrowserRender,
  crawlBrowserTelemetrySnapshot,
  maybeEmitCrawlBrowserTelemetry,
  recordBrowserEscalation,
  recordBrowserRenderFinish,
  recordBrowserRenderStart,
  recordStaticExtractionOutcome,
  resetCrawlBrowserTelemetryForTests,
  startBrowserRender,
} from './crawlBrowserTelemetry';
import { buildCommunityRetryLaneSelectSql } from './dbCore';
import { nonAiClassificationEligibilitySql } from './classificationDecoupling';

test('resolveBacklogIntervalForFreshAge applies the accepted age-based schedule', () => {
  assert.equal(resolveBacklogIntervalForFreshAge(null), null);
  assert.equal(resolveBacklogIntervalForFreshAge(0), COMMUNITY_RETRY_BACKLOG_INTERVAL_NORMAL);
  assert.equal(resolveBacklogIntervalForFreshAge(2 * 60 * 60_000 - 1), 4);
  assert.equal(resolveBacklogIntervalForFreshAge(2 * 60 * 60_000), COMMUNITY_RETRY_BACKLOG_INTERVAL_MODERATE);
  assert.equal(resolveBacklogIntervalForFreshAge(6 * 60 * 60_000 - 1), 10);
  assert.equal(resolveBacklogIntervalForFreshAge(6 * 60 * 60_000), COMMUNITY_RETRY_BACKLOG_INTERVAL_FLOOR);
  assert.equal(resolveBacklogIntervalForFreshAge(23 * 60 * 60_000), 20);
});

test('chooseCommunityRetryLane produces exact 1-in-4, 1-in-10, and 1-in-20 backlog ratios', () => {
  const cases: Array<{ ageMs: number; interval: number; total: number }> = [
    { ageMs: 30 * 60_000, interval: 4, total: 40 },
    { ageMs: 3 * 60 * 60_000, interval: 10, total: 40 },
    { ageMs: 12 * 60 * 60_000, interval: 20, total: 40 },
  ];
  for (const c of cases) {
    const scheduler = createCommunityRetryLaneScheduler();
    let fresh = 0;
    let backlog = 0;
    for (let i = 0; i < c.total; i++) {
      const plan = scheduler.plan(c.ageMs);
      if (plan.primary === 'fresh') {
        fresh++;
        assert.equal(plan.fallback, 'backlog');
      } else {
        backlog++;
        assert.equal(plan.fallback, 'fresh');
        assert.equal(plan.reservedBacklogTurn, true);
      }
      scheduler.recordClaim();
    }
    assert.equal(backlog, c.total / c.interval);
    assert.equal(fresh, c.total - backlog);
  }
});

test('reserve() allocates exact 1-in-N backlog turns across concurrent async callers', async () => {
  for (const [ageMs, interval, total] of [
    [30 * 60_000, 4, 40],
    [3 * 60 * 60_000, 10, 40],
    [12 * 60 * 60_000, 20, 40],
  ] as const) {
    const scheduler = createCommunityRetryLaneScheduler();
    const plans = await Promise.all(
      Array.from({ length: total }, async () => {
        const reserved = scheduler.reserve(ageMs);
        await new Promise(resolve => setTimeout(resolve, 1));
        return reserved;
      }),
    );
    const backlogCount = plans.filter(p => p.primary === 'backlog').length;
    const freshCount = plans.filter(p => p.primary === 'fresh').length;
    assert.equal(backlogCount, total / interval);
    assert.equal(freshCount, total - backlogCount);
  }
});

test('no claimable fresh rows routes 100% of claims to the backlog lane without advancing seq', () => {
  const scheduler = createCommunityRetryLaneScheduler();
  const plan = scheduler.reserve(null);
  assert.equal(plan.primary, 'backlog');
  assert.equal(plan.fallback, null);
  assert.equal(plan.backlogInterval, null);
  assert.equal(scheduler.getClaimSeq(), 0);
});

test('buildCommunityRetryLaneSelectSql uses exact complement predicates, untouched-first fresh order, and preserves SKIP LOCKED', () => {
  const nonAi = nonAiClassificationEligibilitySql('$7', '$8');
  const freshUntouchedSql = buildCommunityRetryLaneSelectSql('fresh_untouched', nonAi);
  const freshSql = buildCommunityRetryLaneSelectSql('fresh', nonAi);
  const backlogSql = buildCommunityRetryLaneSelectSql('backlog', nonAi);
  const existsSql = communityRetryFreshExistsSql('jobs');

  assert.match(freshUntouchedSql, /first_enqueued_at >= now\(\) - interval '24 hours'/);
  assert.ok(freshUntouchedSql.includes(existsSql), 'fresh_untouched SQL must verify channels.admitted_at >= now() - 24h');
  assert.match(freshUntouchedSql, /capacity_deferrals = 0 AND attempts = 0/);
  assert.match(freshUntouchedSql, /NOT EXISTS \(SELECT 1 FROM job_attempts ja WHERE ja\.job_id = jobs\.id AND ja\.generation = COALESCE\(jobs\.reopen_generation, 0\)\)/);
  assert.match(freshUntouchedSql, /ORDER BY priority DESC,first_enqueued_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED/);

  assert.match(freshSql, /first_enqueued_at >= now\(\) - interval '24 hours'/);
  assert.ok(freshSql.includes(existsSql), 'fresh SQL must verify channels.admitted_at >= now() - 24h');
  assert.match(freshSql, /\(capacity_deferrals > 0 OR attempts > 0 OR updated_at > COALESCE\(first_enqueued_at, '-infinity'::timestamptz\)\)/);
  assert.match(freshSql, /ORDER BY priority DESC,updated_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED/);

  assert.ok(
    backlogSql.includes(`NOT (COALESCE(first_enqueued_at, '-infinity'::timestamptz) >= now() - interval '24 hours' AND ${existsSql})`),
    'backlog SQL must be exact complement of fresh SQL so reopened/NULL rows are never orphaned',
  );
  assert.match(backlogSql, /ORDER BY priority DESC,updated_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED/);
});

test('lane claiming uses atomic reserve(), avoids negative cache overwrite, and preserves safeguards', () => {
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  const claimBody = dbCore.slice(
    dbCore.indexOf('export async function claimNextJob('),
    dbCore.indexOf('export async function completeJob('),
  );
  const ageHelperBody = dbCore.slice(
    dbCore.indexOf('async function resolveCachedOldestFreshAgeMs('),
    dbCore.indexOf('function claimJobEligibilityPredicatesSql('),
  );
  assert.match(claimBody, /communityRetryLaneScheduler\.reserve\(oldestFreshAgeMs\)/);
  assert.doesNotMatch(claimBody, /oldestEnqueuedAtMs:\s*null/);
  assert.doesNotMatch(ageHelperBody, /oldestEnqueuedAtMs:\s*null/);
  assert.match(ageHelperBody, /communityRetryOldestFreshCache\.delete\(cacheKey\)/);
  assert.match(ageHelperBody, /hasDeniedIds/);
  assert.match(claimBody, /lanePlan\.preferFreshRetry/);
  assert.match(claimBody, /orderedLanes\.flatMap\(l => \(l === 'fresh' \? freshOrder : \[l\]\)\)/);
  assert.match(claimBody, /SET status='PROCESSING',locked_by=\$1,locked_at=now\(\),attempts=attempts\+1,updated_at=now\(\) WHERE id=\$2 RETURNING \*/);
  assert.match(claimBody, /INSERT INTO job_attempts\(job_id,attempt_number,generation,status\)/);
  assert.match(dbCore, /export async function recoverStaleJobs\(/);
});

test('retryStageTimer records non-negative aboutPacerWaitMs and aboutFetchMs separately', () => {
  let clock = 1000;
  const timer = createRetryStageTimer('ledger', { jobId: 'j1', channelId: 'UC1' }, () => clock);
  timer.add('aboutPacerWaitMs', 420);
  timer.add('aboutFetchMs', 180);
  timer.add('aboutPacerWaitMs', -50); // ignored
  timer.add('youtubeAboutMs', 600);
  clock = 1700;
  const out = timer.finish();
  assert.equal(out.aboutPacerWaitMs, 420);
  assert.equal(out.aboutFetchMs, 180);
  assert.equal(out.youtubeAboutMs, 600);
  assert.equal(out.totalMs, 700);
});

test('youtubePublicAbout pacer keeps 1000ms interval, tracks completedCount, and separates cooldowns from 429s', async () => {
  resetPublicAboutPacingForTests();
  const timings: Array<{ callerClass: string; pacerWaitMs: number; fetchMs: number; status: string }> = [];
  const fakeFetch: typeof fetch = async () => {
    await new Promise(r => setTimeout(r, 20));
    return new Response('<html><body>ok</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  await Promise.all([
    fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UC1/about', 0, fakeFetch, 5_000, undefined, {
      callerClass: 'retry',
      onTiming: s => timings.push(s),
    }),
    fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UC2/about', 0, fakeFetch, 5_000, undefined, {
      callerClass: 'admission',
      onTiming: s => timings.push(s),
    }),
  ]);
  assert.equal(timings.length, 2);
  const retryT = timings.find(t => t.callerClass === 'retry')!;
  const admT = timings.find(t => t.callerClass === 'admission')!;
  assert.ok(retryT.fetchMs >= 10, `expected fetchMs>=10, got ${retryT.fetchMs}`);
  assert.ok(admT.pacerWaitMs >= 800, `expected second concurrent request to wait ~1000ms, got ${admT.pacerWaitMs}`);
  const snap = publicAboutPacerTelemetrySnapshot();
  assert.equal(snap.minIntervalMs, 1_000);
  assert.equal(snap.byCallerClass.retry.requestsGranted, 1);
  assert.equal(snap.byCallerClass.retry.requestsCompleted, 1);
  assert.ok(snap.byCallerClass.retry.fetchMsAvg >= 10);
  assert.equal(snap.byCallerClass.admission.requestsGranted, 1);
  assert.equal(snap.byCallerClass.admission.requestsCompleted, 1);
  assert.equal(snap.byCallerClass.enrichment.requestsGranted, 0);

  // Trigger a single upstream 429, then verify cooldown rejection increments cooldownBlockedCount (not rateLimitedCount).
  resetPublicAboutPacingForTests();
  const fetch429: typeof fetch = async () => new Response('rate limited', { status: 429 });
  await fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UC3/about', 0, fetch429, 5_000, undefined, {
    callerClass: 'retry',
  });
  await fetchPublicYouTubePageDetailed('https://www.youtube.com/channel/UC4/about', 0, fakeFetch, 5_000, undefined, {
    callerClass: 'retry',
  });
  const snap429 = publicAboutPacerTelemetrySnapshot();
  assert.equal(snap429.byCallerClass.retry.rateLimitedCount, 1);
  assert.equal(snap429.byCallerClass.retry.cooldownBlockedCount, 1);

  // Rotate window, then verify a cooldown-only window still emits telemetry via fetchPublicAboutEvidence outer guard.
  const t1 = Date.now() + 61_000;
  const firstEmit = maybeEmitPublicAboutPacerTelemetry(t1, 60_000);
  assert.ok(firstEmit !== null);
  await fetchPublicAboutEvidence('https://www.youtube.com/channel/UC5', fakeFetch, { callerClass: 'admission' });
  const cooldownOnlyEmit = maybeEmitPublicAboutPacerTelemetry(t1 + 61_000, 60_000);
  assert.ok(cooldownOnlyEmit !== null, 'cooldown-only window must emit telemetry');
  assert.equal(cooldownOnlyEmit!.byCallerClass.admission.cooldownBlockedCount, 1);
  assert.equal(cooldownOnlyEmit!.byCallerClass.admission.requestsGranted, 0);
  assert.ok(cooldownOnlyEmit!.unusedSlotsApprox >= 50, `expected cooldown-only window to account idle slots, got ${cooldownOnlyEmit!.unusedSlotsApprox}`);
  resetPublicAboutPacingForTests();
});

test('crawlBrowserTelemetry records real durations, nearest-rank p90, abandons deferred exits, and preserves activeRenders across rotation', () => {
  const baseNow = Date.now();
  resetCrawlBrowserTelemetryForTests(baseNow);
  const s1 = recordBrowserRenderStart();
  recordBrowserRenderFinish({ startedAtMs: s1, ok: true, nowMs: s1 + 120 });
  const s2 = recordBrowserRenderStart();
  recordBrowserRenderFinish({ startedAtMs: s2, ok: false, timedOut: true, failureClass: 'TIMEOUT', nowMs: s2 + 350 });
  // Deferred exit in the same window must cancel pagesEntered/activeRenders without adding completion or duration sample.
  const sDeferred = startBrowserRender();
  abandonBrowserRender({ windowId: sDeferred.windowId, deferred: true, nowMs: s2 + 360 });
  // Start an in-flight render before rotating window.
  const sInFlightToken = startBrowserRender();
  recordStaticExtractionOutcome(true, s2 + 400);
  recordStaticExtractionOutcome(false, s2 + 450);
  recordBrowserEscalation('WEBSITE_STATIC_INSUFFICIENT', s2 + 500);

  const preRotate = crawlBrowserTelemetrySnapshot(s2 + 600);
  assert.equal(preRotate.pagesEntered, 3);
  assert.equal(preRotate.pagesCompleted, 1);
  assert.equal(preRotate.pagesFailed, 1);
  assert.equal(preRotate.pagesTimedOut, 1);
  assert.equal(preRotate.pagesDeferred, 1);
  assert.equal(preRotate.activeRenders, 1);
  assert.equal(preRotate.totalRenderBusyMs, 470);
  // Nearest-rank p90 over [120, 350]: ceil(2 * 0.9) - 1 = index 1 => 350
  assert.equal(preRotate.renderMsP90, 350);
  assert.equal(preRotate.staticSuccessCount, 1);
  assert.equal(preRotate.staticFailedCount, 1);
  assert.equal(preRotate.escalationCount, 1);
  assert.equal(preRotate.escalationReasons.WEBSITE_STATIC_INSUFFICIENT, 1);
  assert.equal(preRotate.failureByClass.TIMEOUT, 1);
  assert.ok(preRotate.rssMb > 0);

  // Rotate window while 1 render is still in flight; activeRenders and inFlightAtWindowStart must survive.
  const emitted = maybeEmitCrawlBrowserTelemetry(baseNow + 61_000, 60_000);
  assert.ok(emitted !== null);
  const postRotate = crawlBrowserTelemetrySnapshot(baseNow + 61_500);
  assert.equal(postRotate.activeRenders, 1);
  assert.equal(postRotate.inFlightAtWindowStart, 1);
  // Abandoning the pre-rotation render must NOT decrement the newer window's pagesEntered.
  const sNew = startBrowserRender();
  abandonBrowserRender({ windowId: sInFlightToken.windowId, deferred: true, nowMs: baseNow + 61_600 });
  const afterCrossAbandon = crawlBrowserTelemetrySnapshot(baseNow + 61_700);
  assert.equal(afterCrossAbandon.activeRenders, 1);
  assert.equal(afterCrossAbandon.pagesEntered, 1);
  assert.equal(afterCrossAbandon.pagesDeferred, 1);
  // Abandoning a new-window render (even with carried-over in-flight render and same timestamp) MUST decrement pagesEntered.
  const sSameMsDeferred = startBrowserRender();
  abandonBrowserRender({ windowId: sSameMsDeferred.windowId, deferred: true, nowMs: baseNow + 61_750 });
  const afterSameWindowAbandon = crawlBrowserTelemetrySnapshot(baseNow + 61_800);
  assert.equal(afterSameWindowAbandon.activeRenders, 1);
  assert.equal(afterSameWindowAbandon.pagesEntered, 1);
  assert.equal(afterSameWindowAbandon.pagesDeferred, 2);
  recordBrowserRenderFinish({ startedAtMs: sNew.startedAtMs, ok: true, nowMs: sNew.startedAtMs + 200 });
  assert.equal(crawlBrowserTelemetrySnapshot(baseNow + 62_000).activeRenders, 0);
  resetCrawlBrowserTelemetryForTests();
});

test('scheduler.release() preserves distinct failed backlog turns (capped at 5) and is idempotent per plan', () => {
  const sched = createCommunityRetryLaneScheduler();
  const age = 30 * 60_000; // <2h => 1-in-4
  const p1 = sched.reserve(age);
  const p2 = sched.reserve(age);
  const p3 = sched.reserve(age);
  assert.equal(p1.primary, 'fresh');
  assert.equal(p1.preferFreshRetry, false);
  assert.equal(p2.primary, 'fresh');
  assert.equal(p2.preferFreshRetry, true);
  assert.equal(p3.primary, 'fresh');
  assert.equal(p3.preferFreshRetry, false);
  // Releasing a fresh turn keeps backlog slot intact.
  sched.release(p3);
  const p3Retry = sched.reserve(age);
  assert.equal(p3Retry.primary, 'fresh');
  const backlogPlans = [sched.reserve(age)];
  assert.equal(backlogPlans[0].primary, 'backlog');
  assert.equal(backlogPlans[0].reservedBacklogTurn, true);
  // Obtain 5 more distinct backlog reservations (6 total).
  for (let i = 0; i < 5; i += 1) {
    sched.reserve(age);
    sched.reserve(age);
    sched.reserve(age);
    const bp = sched.reserve(age);
    assert.equal(bp.primary, 'backlog');
    backlogPlans.push(bp);
  }
  // Duplicate release on the same plan is ignored; 6 distinct releases cap debt at exactly 5.
  sched.release(backlogPlans[0]);
  for (const bp of backlogPlans) sched.release(bp);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(sched.reserve(age).primary, 'backlog', `expected replayed backlog turn ${i + 1}/5`);
  }
  assert.equal(sched.reserve(age).primary, 'fresh');
});

test('scheduler.release() is idempotent for a single backlog plan below the debt cap', () => {
  const sched = createCommunityRetryLaneScheduler();
  const age = 30 * 60_000; // <2h => 1-in-4
  sched.reserve(age);
  sched.reserve(age);
  sched.reserve(age);
  const singleBacklog = sched.reserve(age);
  assert.equal(singleBacklog.primary, 'backlog');
  assert.equal(singleBacklog.reservedBacklogTurn, true);
  // Releasing the exact same plan twice must replay only 1 backlog turn, not 2.
  sched.release(singleBacklog);
  sched.release(singleBacklog);
  assert.equal(sched.reserve(age).primary, 'backlog');
  assert.equal(sched.reserve(age).primary, 'fresh');
});

test('telemetry emitters close 60s windows when emitWhenIdle is true', () => {
  const baseNow = Date.now();
  resetCrawlBrowserTelemetryForTests(baseNow);
  assert.equal(maybeEmitCrawlBrowserTelemetry(baseNow + 60_000, 60_000, false), null);
  const idleBrowser = maybeEmitCrawlBrowserTelemetry(baseNow + 120_000, 60_000, true);
  assert.ok(idleBrowser !== null);
  assert.equal(idleBrowser!.pagesEntered, 0);
  resetCrawlBrowserTelemetryForTests();

  resetPublicAboutPacingForTests();
  const future = Date.now() + 61_000;
  assert.equal(maybeEmitPublicAboutPacerTelemetry(future, 60_000, false), null);
  const idlePacer = maybeEmitPublicAboutPacerTelemetry(future + 60_000, 60_000, true);
  assert.ok(idlePacer !== null);
  assert.equal(idlePacer!.byCallerClass.retry.requestsGranted, 0);
  resetPublicAboutPacingForTests();
});

test('inspector forwards fetch and aboutOpts to liveChannelDataLoader', () => {
  const inspector = readFileSync(new URL('./inspector.ts', import.meta.url), 'utf8');
  assert.match(
    inspector,
    /channelData\.liveChannelDataLoader\(channelData\.youtubeUrl!,channelData\.enableDebug,fetch,aboutOpts\)/,
  );
});
