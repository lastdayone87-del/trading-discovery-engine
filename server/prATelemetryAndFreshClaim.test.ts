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
  fetchPublicYouTubePageDetailed,
  publicAboutPacerTelemetrySnapshot,
  resetPublicAboutPacingForTests,
} from './youtubePublicAbout';
import {
  crawlBrowserTelemetrySnapshot,
  recordBrowserEscalation,
  recordBrowserRenderFinish,
  recordBrowserRenderStart,
  recordStaticExtractionOutcome,
  resetCrawlBrowserTelemetryForTests,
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

test('no claimable fresh rows routes 100% of claims to the backlog lane with no redundant fallback', () => {
  const plan = chooseCommunityRetryLane({ oldestFreshAgeMs: null, claimSeq: 0 });
  assert.equal(plan.primary, 'backlog');
  assert.equal(plan.fallback, null);
  assert.equal(plan.backlogInterval, null);
});

test('buildCommunityRetryLaneSelectSql separates fresh and backlog lanes and preserves SKIP LOCKED', () => {
  const nonAi = nonAiClassificationEligibilitySql('$7', '$8');
  const freshSql = buildCommunityRetryLaneSelectSql('fresh', nonAi);
  const backlogSql = buildCommunityRetryLaneSelectSql('backlog', nonAi);
  const existsSql = communityRetryFreshExistsSql('jobs');

  assert.match(freshSql, /first_enqueued_at >= now\(\) - interval '24 hours'/);
  assert.ok(freshSql.includes(existsSql), 'fresh SQL must verify channels.admitted_at >= now() - 24h');
  assert.match(freshSql, /ORDER BY priority DESC,first_enqueued_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED/);

  assert.ok(backlogSql.includes(`NOT (${existsSql})`), 'backlog SQL must exclude fresh-admitted channels');
  assert.match(backlogSql, /ORDER BY priority DESC,updated_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED/);
});

test('lane claiming preserves lease, ownership, heartbeat, and recovery safeguards in dbCore', () => {
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  const claimBody = dbCore.slice(
    dbCore.indexOf('export async function claimNextJob('),
    dbCore.indexOf('export async function completeJob('),
  );
  // Empty primary lane falls through to fallback lane inside the claim loop.
  assert.match(claimBody, /const lanesToTry: CommunityRetryLane\[\] = lanePlan\.fallback \? \[lanePlan\.primary, lanePlan\.fallback\] : \[lanePlan\.primary\];/);
  // Existing lock/ownership/attempt/generation write path stays identical.
  assert.match(claimBody, /SET status='PROCESSING',locked_by=\$1,locked_at=now\(\),attempts=attempts\+1,updated_at=now\(\) WHERE id=\$2 RETURNING \*/);
  assert.match(claimBody, /INSERT INTO job_attempts\(job_id,attempt_number,generation,status\)/);
  assert.match(claimBody, /if \(claimedRetryLane\) \{ communityRetryLaneScheduler\.recordClaim\(\); \}/);
  // Expired-lease recovery helper remains untouched in dbCore.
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

test('youtubePublicAbout pacer keeps 1000ms interval and records wait vs fetch per caller class', async () => {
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
  assert.equal(snap.byCallerClass.admission.requestsGranted, 1);
  assert.equal(snap.byCallerClass.enrichment.requestsGranted, 0);
  resetPublicAboutPacingForTests();
});

test('crawlBrowserTelemetry tracks renders, failures, timeouts, static vs escalation, and memory', () => {
  resetCrawlBrowserTelemetryForTests(1_000);
  const s1 = recordBrowserRenderStart();
  recordBrowserRenderFinish({ startedAtMs: s1 - 120, ok: true, nowMs: 1_120 });
  const s2 = recordBrowserRenderStart();
  recordBrowserRenderFinish({ startedAtMs: s2 - 350, ok: false, timedOut: true, failureClass: 'TIMEOUT', nowMs: 1_350 });
  recordStaticExtractionOutcome(true, 1_400);
  recordStaticExtractionOutcome(false, 1_450);
  recordBrowserEscalation('WEBSITE_STATIC_INSUFFICIENT', 1_500);
  const snap = crawlBrowserTelemetrySnapshot(2_000);
  assert.equal(snap.pagesEntered, 2);
  assert.equal(snap.pagesCompleted, 1);
  assert.equal(snap.pagesFailed, 1);
  assert.equal(snap.pagesTimedOut, 1);
  assert.equal(snap.activeRenders, 0);
  assert.equal(snap.staticSuccessCount, 1);
  assert.equal(snap.staticFailedCount, 1);
  assert.equal(snap.escalationCount, 1);
  assert.equal(snap.escalationReasons.WEBSITE_STATIC_INSUFFICIENT, 1);
  assert.equal(snap.failureByClass.TIMEOUT, 1);
  assert.ok(snap.rssMb > 0);
  resetCrawlBrowserTelemetryForTests();
});
