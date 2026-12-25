import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const TEST_DB_URL = process.env.SCOPED_QUEUE_STATUS_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;

maybe('scoped pause states and community retry status match full loadQueueStatus and preserve freshness', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.PGSSL = 'disable';
  const dbCore = await import('./dbCore');
  const browserCapability = await import('./browserCapability');
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });

  const runSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const key = (name: string) => `scoped-qs-${name}-${runSuffix}`;
  const kClaimable = key('due-claimable');
  const kBrowser = key('due-browser');
  const kRecon = key('due-recon');
  const kDual = key('due-dual');
  const kFuture = key('future');
  const kProcFresh = key('proc-fresh');
  const kProcStale = key('proc-stale');
  const seedKeys = [kClaimable, kBrowser, kRecon, kDual, kFuture, kProcFresh, kProcStale];

  try {
    await pool.query(`DELETE FROM jobs WHERE idempotency_key = ANY($1::text[])`, [seedKeys]);
    await dbCore.toggleQueuePause('search_jobs', false);
    await dbCore.toggleQueuePause('channel_processing', false);
    await dbCore.toggleQueuePause('discord_validation', false);

    // Pause-state transitions: cached reads see immediate invalidation after commit.
    assert.deepEqual(await dbCore.getQueuePauseStates(), {
      searchJobs: false,
      channelProcessing: false,
      discordValidation: false,
    });
    await dbCore.toggleQueuePause('channel_processing', true);
    assert.deepEqual(await dbCore.getQueuePauseStates(), {
      searchJobs: false,
      channelProcessing: true,
      discordValidation: false,
    });
    const fullWhilePaused = await dbCore.getQueueStatusFresh();
    assert.equal(fullWhilePaused.searchJobs.isPaused, false);
    assert.equal(fullWhilePaused.channelProcessing.isPaused, true);
    assert.equal(fullWhilePaused.discordValidation.isPaused, false);

    // Re-prime the pause cache immediately before the out-of-band update so
    // TTL expiry cannot occur during an earlier full-status query.
    dbCore.invalidateQueueStatusCache();
    const primeStart = Date.now();
    assert.equal((await dbCore.getQueuePauseStates()).discordValidation, false);
    await pool.query(`UPDATE queue_controls SET is_paused = true WHERE queue_name = 'discord_validation'`);
    const cachedAfterOob = await dbCore.getQueuePauseStates();
    if (Date.now() - primeStart < dbCore.QUEUE_STATUS_CACHE_TTL_MS - 100) {
      assert.equal(cachedAfterOob.discordValidation, false, 'cached read must retain snapshot within TTL');
    }
    const freshAfterOob = await dbCore.getQueuePauseStatesFresh();
    assert.equal(freshAfterOob.discordValidation, true, 'fresh read must bypass brief cache');
    await dbCore.toggleQueuePause('discord_validation', false);
    await dbCore.toggleQueuePause('channel_processing', false);

    // Seed RETRY_COMMUNITY_ACQUISITION rows across every state bucket, including a
    // dual-blocked row (BROWSER_RUNTIME_UNAVAILABLE + RECONCILIATION_REQUIRED) to
    // verify blocked rows are never double-subtracted from dueClaimable.
    await pool.query(
      `INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, last_error, locked_at, locked_by)
       VALUES
         ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{}'::jsonb, 15, 3, now() - interval '10 minutes', $1, NULL, NULL, NULL),
         ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{}'::jsonb, 15, 3, now() - interval '8 minutes', $2, 'BROWSER_RUNTIME_UNAVAILABLE', NULL, NULL),
         ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{"reconciliationStatus":"RECONCILIATION_REQUIRED"}'::jsonb, 15, 3, now() - interval '6 minutes', $3, NULL, NULL, NULL),
         ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{"reconciliationStatus":"RECONCILIATION_REQUIRED"}'::jsonb, 15, 3, now() - interval '5 minutes', $4, 'BROWSER_RUNTIME_UNAVAILABLE', NULL, NULL),
         ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{}'::jsonb, 15, 3, now() + interval '10 minutes', $5, NULL, NULL, NULL),
         ('RETRY_COMMUNITY_ACQUISITION', 'PROCESSING', '{}'::jsonb, 15, 3, now() - interval '2 minutes', $6, NULL, now() - interval '2 minutes', 'w-fresh'),
         ('RETRY_COMMUNITY_ACQUISITION', 'PROCESSING', '{}'::jsonb, 15, 3, now() - interval '30 minutes', $7, NULL, now() - interval '20 minutes', 'w-stale')`,
      seedKeys,
    );

    // Browser unavailable: 4 due (1 claimable, 2 browser-blocked, 2 recon-blocked, 1 dual-blocked).
    browserCapability.markBrowserCapabilityUnavailable(new Error('executable doesn\'t exist'));
    const [scopedUnavailable, fullUnavailable] = await Promise.all([
      dbCore.getCommunityRetryStatusFresh(),
      dbCore.getQueueStatusFresh(),
    ]);
    assert.deepEqual(scopedUnavailable, fullUnavailable.communityRetry);
    assert.equal(scopedUnavailable.duePending, 4);
    assert.equal(scopedUnavailable.dueBrowserBlocked, 2);
    assert.equal(scopedUnavailable.dueReconciliationBlocked, 2);
    assert.equal(scopedUnavailable.dueClaimable, 1, 'dual-blocked row must only be subtracted once');
    assert.equal(scopedUnavailable.processing, 2);
    assert.equal(scopedUnavailable.staleProcessing, 1);
    assert.ok(scopedUnavailable.oldestDueAt);
    assert.ok(scopedUnavailable.oldestProcessingAt);

    // Browser ready: browser-blocked rows are claimable again, only reconciliation blocks remain.
    browserCapability.markBrowserCapabilityReady('test-chromium');
    const [scopedReady, fullReady] = await Promise.all([
      dbCore.getCommunityRetryStatusFresh(),
      dbCore.getQueueStatusFresh(),
    ]);
    assert.deepEqual(scopedReady, fullReady.communityRetry);
    assert.equal(scopedReady.duePending, 4);
    assert.equal(scopedReady.dueBrowserBlocked, 0);
    assert.equal(scopedReady.dueReconciliationBlocked, 2);
    assert.equal(scopedReady.dueClaimable, 2);

    // Concurrent fresh callers after a claim mutation (PENDING -> PROCESSING -> COMPLETED)
    // must immediately reflect post-claim state rather than serving cached snapshots.
    await pool.query(
      `UPDATE jobs SET status = 'PROCESSING', locked_at = now(), locked_by = 'w-claim'
        WHERE idempotency_key = $1`,
      [kClaimable],
    );
    const concurrentAfterClaim = await Promise.all([
      dbCore.getCommunityRetryStatusFresh(),
      dbCore.getCommunityRetryStatusFresh(),
      dbCore.getCommunityRetryStatusFresh(),
    ]);
    for (const snap of concurrentAfterClaim) {
      assert.equal(snap.duePending, 3);
      assert.equal(snap.dueClaimable, 1);
      assert.equal(snap.processing, 3);
    }

    await pool.query(
      `UPDATE jobs SET status = 'COMPLETED', completed_at = now(), locked_at = NULL, locked_by = NULL
        WHERE idempotency_key = $1`,
      [kClaimable],
    );
    const afterComplete = await dbCore.getCommunityRetryStatusFresh();
    assert.equal(afterComplete.duePending, 3);
    assert.equal(afterComplete.dueClaimable, 1);
    assert.equal(afterComplete.processing, 2);

    // Concurrent cached pause-state callers converge cleanly without error.
    const concurrentPaused = await Promise.all(Array.from({ length: 8 }, () => dbCore.getQueuePauseStates()));
    for (const p of concurrentPaused) {
      assert.deepEqual(p, { searchJobs: false, channelProcessing: false, discordValidation: false });
    }
  } finally {
    browserCapability.markBrowserCapabilityReady('test-cleanup');
    await pool.query(`DELETE FROM jobs WHERE idempotency_key = ANY($1::text[])`, [seedKeys]).catch(() => undefined);
    await dbCore.toggleQueuePause('search_jobs', false).catch(() => undefined);
    await dbCore.toggleQueuePause('channel_processing', false).catch(() => undefined);
    await dbCore.toggleQueuePause('discord_validation', false).catch(() => undefined);
    await pool.end();
    await (await dbCore.getDb()).end().catch(() => undefined);
  }
});
