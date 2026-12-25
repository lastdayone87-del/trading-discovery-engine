import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const TEST_DB_URL = process.env.SCOPED_QUEUE_STATUS_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;

maybe('scoped pause states and community retry status match full loadQueueStatus and preserve freshness', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.PGSSL = 'disable';
  const dbCore = await import('./dbCore');
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });

  const seedKeys = [
    'scoped-qs-due-claimable',
    'scoped-qs-due-browser',
    'scoped-qs-due-recon',
    'scoped-qs-future',
    'scoped-qs-proc-fresh',
    'scoped-qs-proc-stale',
  ];

  try {
    await pool.query(`DELETE FROM jobs WHERE idempotency_key = ANY($1::text[])`, [seedKeys]);
    await dbCore.toggleQueuePause('search_jobs', false);
    await dbCore.toggleQueuePause('channel_processing', false);
    await dbCore.toggleQueuePause('discord_validation', false);

    // Pause-state transitions: cached reads see immediate invalidation after commit,
    // fresh reads always bypass cache even after direct out-of-band SQL mutation.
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

    // Out-of-band update: cached read stays stale within TTL, fresh read sees live state.
    await pool.query(`UPDATE queue_controls SET is_paused = true WHERE queue_name = 'discord_validation'`);
    const cachedAfterOob = await dbCore.getQueuePauseStates();
    assert.equal(cachedAfterOob.discordValidation, false, 'cached read should retain TTL snapshot for out-of-band write');
    const freshAfterOob = await dbCore.getQueuePauseStatesFresh();
    assert.equal(freshAfterOob.discordValidation, true, 'fresh read must bypass brief cache');
    await dbCore.toggleQueuePause('discord_validation', false);
    await dbCore.toggleQueuePause('channel_processing', false);

    // Seed RETRY_COMMUNITY_ACQUISITION rows across every state bucket.
    await pool.query(`
      INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, last_error, locked_at, locked_by)
      VALUES
        ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{}'::jsonb, 15, 3, now() - interval '10 minutes', 'scoped-qs-due-claimable', NULL, NULL, NULL),
        ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{}'::jsonb, 15, 3, now() - interval '8 minutes', 'scoped-qs-due-browser', 'BROWSER_RUNTIME_UNAVAILABLE', NULL, NULL),
        ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{"reconciliationStatus":"RECONCILIATION_REQUIRED"}'::jsonb, 15, 3, now() - interval '6 minutes', 'scoped-qs-due-recon', NULL, NULL, NULL),
        ('RETRY_COMMUNITY_ACQUISITION', 'PENDING', '{}'::jsonb, 15, 3, now() + interval '10 minutes', 'scoped-qs-future', NULL, NULL, NULL),
        ('RETRY_COMMUNITY_ACQUISITION', 'PROCESSING', '{}'::jsonb, 15, 3, now() - interval '2 minutes', 'scoped-qs-proc-fresh', NULL, now() - interval '2 minutes', 'w-fresh'),
        ('RETRY_COMMUNITY_ACQUISITION', 'PROCESSING', '{}'::jsonb, 15, 3, now() - interval '30 minutes', 'scoped-qs-proc-stale', NULL, now() - interval '20 minutes', 'w-stale')
    `);

    const [scoped, full] = await Promise.all([
      dbCore.getCommunityRetryStatusFresh(),
      dbCore.getQueueStatusFresh(),
    ]);
    assert.deepEqual(scoped, full.communityRetry, 'scoped communityRetry status must match loadQueueStatus().communityRetry exactly');
    assert.equal(scoped.duePending, 3);
    assert.equal(scoped.dueReconciliationBlocked, 1);
    assert.equal(scoped.processing, 2);
    assert.equal(scoped.staleProcessing, 1);
    assert.ok(scoped.oldestDueAt);
    assert.ok(scoped.oldestProcessingAt);

    // Concurrent fresh callers after a state transition (claim PENDING -> PROCESSING -> COMPLETED)
    // must immediately reflect the post-claim state rather than serving cached snapshots.
    await pool.query(`
      UPDATE jobs SET status = 'PROCESSING', locked_at = now(), locked_by = 'w-claim'
       WHERE idempotency_key = 'scoped-qs-due-claimable'
    `);
    const concurrentAfterClaim = await Promise.all([
      dbCore.getCommunityRetryStatusFresh(),
      dbCore.getCommunityRetryStatusFresh(),
      dbCore.getCommunityRetryStatusFresh(),
    ]);
    for (const snap of concurrentAfterClaim) {
      assert.equal(snap.duePending, 2);
      assert.equal(snap.processing, 3);
    }

    await pool.query(`
      UPDATE jobs SET status = 'COMPLETED', completed_at = now(), locked_at = NULL, locked_by = NULL
       WHERE idempotency_key = 'scoped-qs-due-claimable'
    `);
    const afterComplete = await dbCore.getCommunityRetryStatusFresh();
    assert.equal(afterComplete.duePending, 2);
    assert.equal(afterComplete.processing, 2);

    // Concurrent cached pause-state callers converge cleanly without error.
    const concurrentPaused = await Promise.all(Array.from({ length: 8 }, () => dbCore.getQueuePauseStates()));
    for (const p of concurrentPaused) {
      assert.deepEqual(p, { searchJobs: false, channelProcessing: false, discordValidation: false });
    }
  } finally {
    await pool.query(`DELETE FROM jobs WHERE idempotency_key = ANY($1::text[])`, [seedKeys]).catch(() => undefined);
    await dbCore.toggleQueuePause('search_jobs', false).catch(() => undefined);
    await dbCore.toggleQueuePause('channel_processing', false).catch(() => undefined);
    await dbCore.toggleQueuePause('discord_validation', false).catch(() => undefined);
    await pool.end();
    await (await dbCore.getDb()).end().catch(() => undefined);
  }
});
