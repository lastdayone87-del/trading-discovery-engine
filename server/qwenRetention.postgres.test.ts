import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import pg, { type Pool } from 'pg';

const TEST_DB_URL = process.env.QWEN_RETENTION_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;

function assertDisposableBaseUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  assert.ok(
    allowedHosts.has(host),
    `QWEN_RETENTION_TEST_DATABASE_URL must target a local disposable PostgreSQL instance (got host "${host}")`,
  );
  const dbName = parsed.pathname.replace(/^\/+/, '');
  assert.match(
    dbName,
    /(test|qwen_retention)/i,
    `QWEN_RETENTION_TEST_DATABASE_URL must target a disposable test database (got "${dbName}")`,
  );
  return parsed;
}

test('assertDisposableBaseUrl rejects non-local and non-test databases', () => {
  assert.throws(() => assertDisposableBaseUrl('postgresql://user:pass@prod.example.com:5432/qwen_retention'));
  assert.throws(() => assertDisposableBaseUrl('postgresql://user:pass@127.0.0.1:5432/postgres'));
  assert.doesNotThrow(() => assertDisposableBaseUrl('postgresql://postgres:postgres@localhost:5432/qwen_retention'));
});

maybe('prunePrefilterAndQwenRetention preserves closure-evidenced, FK-referenced, fresh, and non-prune-type jobs while deleting eligible terminal rows on PG18', async () => {
  const baseUrl = assertDisposableBaseUrl(TEST_DB_URL);
  const suffix = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const tmpDbName = `qwen_retention_tmp_${suffix}`;
  assert.match(tmpDbName, /^qwen_retention_tmp_[a-z0-9_]+$/);

  const disposableUrl = new URL(baseUrl.toString());
  disposableUrl.pathname = `/${tmpDbName}`;
  const disposableConnStr = disposableUrl.toString();

  const adminPool = new pg.Pool({ connectionString: baseUrl.toString() });
  let pool: Pool | null = null;
  let dbCore: typeof import('./dbCore') | null = null;

  const key = (label: string) => `qwen-ret-${label}-${suffix}`;
  const keys = {
    closedOld: key('closed-old'),
    eligibleCompleted: key('elig-completed'),
    eligibleFailed: key('elig-failed'),
    freshCompleted: key('fresh-completed'),
    excludedType: key('excluded-type'),
    fkProtected: key('fk-protected'),
  };

  let testFailed = false;
  try {
    await adminPool.query(`CREATE DATABASE "${tmpDbName}"`);
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/runMigrations.ts'], {
      env: {
        ...process.env,
        DATABASE_URL: disposableConnStr,
        PGSSL: 'disable',
      },
      stdio: 'pipe',
    });

    process.env.DATABASE_URL = disposableConnStr;
    process.env.PGSSL = 'disable';
    dbCore = await import('./dbCore');
    const { createDefaultDependencies } = await import('./operationalMaintenanceScheduler');
    pool = new pg.Pool({ connectionString: disposableConnStr });

    // 1. Oldest 30d+ terminal job WITH closure evidence (would stall the whole batch before the fix).
    const closedRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at, closed_at, closed_reason, closed_by, closed_evidence
       ) VALUES (
         'RETRY_COMMUNITY_ACQUISITION', 'COMPLETED', 15, $1, '{}'::jsonb,
         now() - interval '60 days', now() - interval '50 days', now() - interval '50 days',
         now() - interval '50 days', 'CHANNEL_TERMINAL', 'test-operator', '{}'::jsonb
       ) RETURNING id`,
      [keys.closedOld],
    );
    const closedJobId = String(closedRes.rows[0].id);

    // 2. Eligible 30d+ COMPLETED job (closed_at IS NULL, no FK refs).
    const eligCompRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'RETRY_COMMUNITY_ACQUISITION', 'COMPLETED', 15, $1, '{}'::jsonb,
         now() - interval '45 days', now() - interval '40 days', now() - interval '40 days'
       ) RETURNING id`,
      [keys.eligibleCompleted],
    );
    const eligCompId = String(eligCompRes.rows[0].id);

    // 3. Eligible 30d+ FAILED job (closed_at IS NULL, no FK refs).
    const eligFailRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'SEARCH_YOUTUBE', 'FAILED', 20, $1, '{}'::jsonb,
         now() - interval '45 days', now() - interval '39 days', now() - interval '39 days'
       ) RETURNING id`,
      [keys.eligibleFailed],
    );
    const eligFailId = String(eligFailRes.rows[0].id);

    // 4. Fresh (<30d) COMPLETED job -> must remain.
    const freshRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'SEARCH_YOUTUBE', 'COMPLETED', 20, $1, '{}'::jsonb,
         now() - interval '10 days', now() - interval '5 days', now() - interval '5 days'
       ) RETURNING id`,
      [keys.freshCompleted],
    );
    const freshId = String(freshRes.rows[0].id);

    // 5. Excluded recovery-marker type older than 30d -> must remain.
    const exclRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'CLASSIFY_DISCOVERED_CHANNEL', 'COMPLETED', 21, $1, '{}'::jsonb,
         now() - interval '45 days', now() - interval '40 days', now() - interval '40 days'
       ) RETURNING id`,
      [keys.excludedType],
    );
    const exclId = String(exclRes.rows[0].id);

    // 6. 30d+ terminal job referenced by a non-terminal query_run -> must remain (FK/NOT EXISTS protection).
    const fkRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'SEARCH_YOUTUBE', 'COMPLETED', 20, $1, '{}'::jsonb,
         now() - interval '45 days', now() - interval '40 days', now() - interval '40 days'
       ) RETURNING id`,
      [keys.fkProtected],
    );
    const fkId = String(fkRes.rows[0].id);

    const qRes = await pool.query(
      `INSERT INTO query_library(query, country, collection, intent, status, normalized_query, generation_mode)
       VALUES ($1, 'US', 'qwen_ret_test', 'discovery', 'ACTIVE', $2, 'MANUAL') RETURNING id`,
      [`qwen-ret-q-${suffix}`, `qwen-ret-q-${suffix}`],
    );
    const queryId = Number(qRes.rows[0].id);

    await pool.query(
      `INSERT INTO query_runs(
         query_id, job_id, country, source, status, selection_strategy, selection_reason,
         retrieval_lane, search_ordering, provider_key, retrieval_surface, provider_capability,
         cost_domain, provider_allocation_snapshot
       ) VALUES (
         $1, $2::uuid, 'US', 'automated_query', 'RUNNING', 'BASELINE', 'qwen-ret-test',
         'VIDEO', 'RELEVANCE', 'youtube-search', 'YOUTUBE_NATIVE', 'SEARCH_YOUTUBE',
         'YOUTUBE_DATA_API', '{}'::jsonb
       )`,
      [queryId, fkId],
    );

    // Verify migration 167 trigger still rejects direct delete of the closed job.
    await assert.rejects(
      () => pool!.query(`DELETE FROM jobs WHERE id = $1::uuid`, [closedJobId]),
      /JOB_CLOSURE_IMMUTABLE: closure evidence cannot be deleted/,
    );

    // Run actual prunePrefilterAndQwenRetention dependency twice (must succeed cleanly & idempotently).
    const deps = createDefaultDependencies();
    assert.ok(deps.prunePrefilterAndQwenRetention);
    await deps.prunePrefilterAndQwenRetention();
    await deps.prunePrefilterAndQwenRetention();

    const remaining = await pool.query(
      `SELECT id::text FROM jobs WHERE id = ANY($1::uuid[])`,
      [[closedJobId, eligCompId, eligFailId, freshId, exclId, fkId]],
    );
    const remainingIds = new Set(remaining.rows.map(r => r.id));

    assert.equal(remainingIds.has(closedJobId), true, 'closure-evidenced job must be preserved');
    assert.equal(remainingIds.has(fkId), true, 'FK-referenced job must be preserved');
    assert.equal(remainingIds.has(freshId), true, 'fresh (<30d) job must be preserved');
    assert.equal(remainingIds.has(exclId), true, 'excluded job type must be preserved');
    assert.equal(remainingIds.has(eligCompId), false, 'eligible 30d+ COMPLETED job must be pruned');
    assert.equal(remainingIds.has(eligFailId), false, 'eligible 30d+ FAILED job must be pruned');
  } catch (err) {
    testFailed = true;
    throw err;
  } finally {
    if (pool) {
      (pool as any).on('error', () => undefined);
      await pool.end().catch(() => undefined);
    }
    if (dbCore) {
      const appPool = await dbCore.getDb().catch(() => null);
      if (appPool) await appPool.end().catch(() => undefined);
    }
    // Wait briefly for closed TCP sockets to disappear from pg_stat_activity
    // before dropping the disposable DB so pg.Pool.end() cannot race a 57P01
    // error packet from DROP DATABASE ... WITH (FORCE).
    let stillActive: number | null = null;
    for (let attempt = 0; attempt < 25; attempt++) {
      stillActive = await adminPool
        .query(`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [tmpDbName])
        .then(r => Number(r.rows[0]?.n || 0))
        .catch(() => null);
      if (stillActive === 0) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const dropSql = stillActive === 0
      ? `DROP DATABASE IF EXISTS "${tmpDbName}"`
      : `DROP DATABASE IF EXISTS "${tmpDbName}" WITH (FORCE)`;
    let dropError: unknown = null;
    try {
      await adminPool.query(dropSql);
    } catch (err) {
      dropError = err;
    } finally {
      await adminPool.end().catch(() => undefined);
    }
    if (dropError && !testFailed) throw dropError;
  }
});
