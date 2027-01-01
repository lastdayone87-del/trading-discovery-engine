import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BROWSER_UNAVAILABLE_PARK_REASONS,
  REMOTE_BROWSER_ONLY_PARK_REASONS,
  promoteDueCommunityWork,
  promoteDueCommunityWorkForChannel,
  resetStaleCommunityWork,
} from './communityAcquisitionWorkStore';
import {
  COMMUNITY_WORK_MAINTENANCE_INTERVAL_MS,
  createOperationalMaintenanceScheduler,
  resolveSkippedCommunityParkReasons,
  type OperationalMaintenanceDependencies,
} from './operationalMaintenanceScheduler';

function stubDeps(overrides: Partial<OperationalMaintenanceDependencies> = {}): OperationalMaintenanceDependencies {
  const noop = async () => 0;
  return {
    recoverStaleChannelLocks: noop,
    recoverStaleInvestigationSteps: noop,
    reconcileOrphanInvestigations: noop,
    reconcileCommunityAcquisitionRecovery: noop,
    reconcileLegacyCommunityRetryOwnership: noop,
    projectProviderDeferredEnrichment: noop,
    reconcileOperationalEnrichmentRecovery: noop,
    reconcileClassificationResolutionGaps: async () => ({ dryRun: true, enqueued: 0, exhaustedReviews: 0, permanentFailures: 0 }),
    triggerPhaseBObservationReconciliation: () => undefined,
    resumeOrphanedAutonomousPages: noop,
    reconcileStaleClassificationSightings: async () => ({ reconciled: 0, orphaned: 0 }),
    ...overrides,
  };
}

interface FakeParkedRow {
  work_key: string;
  channel_id?: string;
  state: 'PARKED_INFRA' | 'PARKED_EXTERNAL' | 'PENDING' | 'RUNNING';
  terminal_reason: string | null;
  attempts?: number;
  next_eligible_at?: number;
  last_attempt_at?: number;
}

/**
 * In-memory fake modeling state/channel/due/exclusion filtering and limit.
 * Note: does not model Postgres `FOR UPDATE SKIP LOCKED` row-level locking; SQL
 * ordering and locking clauses are asserted explicitly below.
 */
function createStatefulWorkDb(initialRows: FakeParkedRow[], nowMs = Date.now()) {
  const rows = initialRows.map(row => ({ ...row }));
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const db = {
    rows,
    calls,
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (sql.includes("SET state='PENDING', lease_token=NULL")) {
        const staleMinutes = Number(params?.[0] ?? 30);
        const cutoffMs = nowMs - staleMinutes * 60_000;
        const stale = rows.filter(
          row => row.state === 'RUNNING' && (row.last_attempt_at ?? 0) < cutoffMs,
        );
        for (const row of stale) {
          row.state = 'PENDING';
          row.next_eligible_at = nowMs;
        }
        return { rows: stale.map(row => ({ work_key: row.work_key })), rowCount: stale.length };
      }
      const isChannelScoped = sql.includes('WHERE channel_id = $1');
      const channelId = isChannelScoped ? String(params?.[0] ?? '') : null;
      const limit = Number(params?.[isChannelScoped ? 1 : 0] ?? 100);
      const rawExcluded = params?.[isChannelScoped ? 2 : 1];
      const excluded = Array.isArray(rawExcluded) ? new Set(rawExcluded as string[]) : new Set<string>();
      const matched = rows
        .filter(row => (!channelId || row.channel_id === channelId)
          && (row.state === 'PARKED_INFRA' || row.state === 'PARKED_EXTERNAL')
          && (row.next_eligible_at ?? 0) <= nowMs
          && !excluded.has(row.terminal_reason ?? ''))
        .sort((a, b) => (a.next_eligible_at ?? 0) - (b.next_eligible_at ?? 0) || a.work_key.localeCompare(b.work_key))
        .slice(0, limit);
      for (const row of matched) {
        row.state = 'PENDING';
        row.next_eligible_at = nowMs;
      }
      return { rows: matched.map(row => ({ work_key: row.work_key })), rowCount: matched.length };
    },
  };
  return db;
}

test('promoteDueCommunityWork skips browser-unavailable park reasons without starving non-browser rows', async () => {
  const nowMs = 1_700_000_000_000;
  const fixture: FakeParkedRow[] = [
    { work_key: 'wk-launch', channel_id: 'ch-a', state: 'PARKED_INFRA', terminal_reason: 'BROWSER_LAUNCH_FAILED', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-remote', channel_id: 'ch-a', state: 'PARKED_INFRA', terminal_reason: 'REMOTE_BROWSER_UNAVAILABLE', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-cap', channel_id: 'ch-a', state: 'PARKED_INFRA', terminal_reason: 'CAPACITY_ADMISSION_UNAVAILABLE', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-generic-cap', channel_id: 'ch-b', state: 'PARKED_INFRA', terminal_reason: 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-rate', channel_id: 'ch-b', state: 'PARKED_EXTERNAL', terminal_reason: 'RATE_LIMIT', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-quota', channel_id: 'ch-c', state: 'PARKED_INFRA', terminal_reason: 'QUOTA_ALLOCATION_EXHAUSTED', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-future', channel_id: 'ch-c', state: 'PARKED_EXTERNAL', terminal_reason: 'RATE_LIMIT', next_eligible_at: nowMs + 60_000 },
    { work_key: 'wk-stale', channel_id: 'ch-a', state: 'RUNNING', terminal_reason: null, attempts: 2, next_eligible_at: nowMs - 60_000, last_attempt_at: nowMs - 20 * 60_000 },
    { work_key: 'wk-fresh', channel_id: 'ch-a', state: 'RUNNING', terminal_reason: null, attempts: 1, next_eligible_at: nowMs - 60_000, last_attempt_at: nowMs - 5 * 60_000 },
  ];

  // skipBrowserParked: true excludes browser/saturation rows while keeping generic retryable acquisition work promotable.
  const dbSkip = createStatefulWorkDb(fixture, nowMs);
  const promoted = await promoteDueCommunityWork(dbSkip, 2, { skipBrowserParked: true });
  assert.equal(promoted, 2);
  assert.deepEqual(
    dbSkip.rows.filter(r => r.state === 'PENDING').map(r => r.work_key),
    ['wk-generic-cap', 'wk-quota'],
  );
  assert.match(dbSkip.calls[0].sql, /\$2::text\[\] IS NULL OR COALESCE\(terminal_reason, ''\) <> ALL\(\$2::text\[\]\)/);
  assert.match(dbSkip.calls[0].sql, /ORDER BY next_eligible_at, first_observed_at, work_key/);
  assert.match(dbSkip.calls[0].sql, /FOR UPDATE SKIP LOCKED/);
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('BROWSER_LAUNCH_FAILED'));
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('BROWSER_RUNTIME'));
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('CAPACITY_ADMISSION_UNAVAILABLE'));
  assert.equal(
    (BROWSER_UNAVAILABLE_PARK_REASONS as readonly string[]).includes('COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE'),
    false,
    'generic acquisition capacity code must not be unconditionally excluded during browser outages',
  );

  // Channel-scoped promotion only touches the requested channel and honors exclusions.
  const dbChannel = createStatefulWorkDb(fixture, nowMs);
  assert.equal(await promoteDueCommunityWorkForChannel('ch-b', dbChannel, 8, { skipBrowserParked: true }), 2);
  assert.equal(dbChannel.rows.find(r => r.work_key === 'wk-generic-cap')?.state, 'PENDING');
  assert.equal(dbChannel.rows.find(r => r.work_key === 'wk-rate')?.state, 'PENDING');
  assert.equal(dbChannel.rows.find(r => r.work_key === 'wk-quota')?.state, 'PARKED_INFRA');
  assert.equal(dbChannel.rows.find(r => r.work_key === 'wk-remote')?.state, 'PARKED_INFRA');
  assert.match(dbChannel.calls[0].sql, /WHERE channel_id = \$1/);
  assert.match(dbChannel.calls[0].sql, /\$3::text\[\] IS NULL OR COALESCE\(terminal_reason, ''\) <> ALL\(\$3::text\[\]\)/);

  // Fine-grained remote-browser-only exclusion leaves saturation/other rows promotable.
  const dbRemote = createStatefulWorkDb(fixture, nowMs);
  assert.equal(
    await promoteDueCommunityWork(dbRemote, 10, { skipParkReasons: REMOTE_BROWSER_ONLY_PARK_REASONS }),
    5,
  );
  assert.equal(dbRemote.rows.find(r => r.work_key === 'wk-remote')?.state, 'PARKED_INFRA');
  assert.equal(dbRemote.rows.find(r => r.work_key === 'wk-rate')?.state, 'PENDING');
  assert.equal(dbRemote.rows.find(r => r.work_key === 'wk-future')?.state, 'PARKED_EXTERNAL');

  // Explicit empty skipParkReasons overrides skipBrowserParked and passes NULL for $2::text[].
  const dbOverride = createStatefulWorkDb(fixture, nowMs);
  assert.equal(await promoteDueCommunityWork(dbOverride, 10, { skipBrowserParked: true, skipParkReasons: [] }), 6);
  assert.equal(dbOverride.calls[0].params?.[1], null);

  // resetStaleCommunityWork keeps attempts unchanged, refreshes next_eligible_at=now(), and skips fresh RUNNING leases.
  assert.equal(await resetStaleCommunityWork(dbOverride, 15), 1);
  const staleAfter = dbOverride.rows.find(r => r.work_key === 'wk-stale')!;
  assert.equal(staleAfter.state, 'PENDING');
  assert.equal(staleAfter.attempts, 2, 'stale lease reset must not charge an attempt');
  assert.equal(staleAfter.next_eligible_at, nowMs, 'stale lease reset must make row immediately eligible');
  assert.match(dbOverride.calls[0].sql, /SET state='PENDING', next_eligible_at=now\(\), updated_at=now\(\)/);
  assert.match(dbOverride.calls[1].sql, /SET state='PENDING', lease_token=NULL, next_eligible_at=now\(\), updated_at=now\(\)/);
  assert.doesNotMatch(dbOverride.calls[1].sql.slice(dbOverride.calls[1].sql.indexOf('SET ')), /\battempts\s*=/);
  assert.equal(dbOverride.rows.find(r => r.work_key === 'wk-fresh')?.state, 'RUNNING');
  assert.equal(dbOverride.rows.find(r => r.work_key === 'wk-future')?.state, 'PARKED_EXTERNAL');
  assert.deepEqual(dbOverride.calls[1].params, ['15']);
});

test('resolveSkippedCommunityParkReasons accounts for local, remote, and healthy lightweight tiers', () => {
  // Local Chromium unavailable while remote browser is enabled: promote everything.
  assert.deepEqual(resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: true,
    localChromiumEnabled: false,
    remoteBrowserEnabled: true,
    bloodEnabled: false,
    moliEnabled: false,
    lightpandaEnabled: false,
  }), []);

  // Remote disabled + local unavailable while Blood/Moli are healthy: promote everything so lightweight tiers can retry.
  assert.deepEqual(resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: true,
    localChromiumEnabled: false,
    remoteBrowserEnabled: false,
    bloodEnabled: true,
    bloodCoolingDown: false,
    moliEnabled: true,
    moliCoolingDown: false,
    lightpandaEnabled: false,
  }), []);

  // Only Lightpanda enabled and healthy: must promote everything.
  assert.deepEqual(resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: true,
    localChromiumEnabled: false,
    remoteBrowserEnabled: false,
    bloodEnabled: false,
    moliEnabled: false,
    lightpandaEnabled: true,
    lightpandaCoolingDown: false,
  }), []);

  // Enabled lightweight tiers all cooling down (and no local/remote): skip full browser-unavailable list.
  assert.deepEqual(resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: true,
    localChromiumEnabled: false,
    remoteBrowserEnabled: false,
    bloodEnabled: true,
    bloodCoolingDown: true,
    moliEnabled: true,
    moliCoolingDown: true,
    lightpandaEnabled: true,
    lightpandaCoolingDown: true,
  }), BROWSER_UNAVAILABLE_PARK_REASONS);

  // Remote disabled + local Chromium healthy and enabled: promote everything.
  assert.deepEqual(resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: false,
    localChromiumEnabled: true,
    remoteBrowserEnabled: false,
    bloodEnabled: false,
    moliEnabled: false,
    lightpandaEnabled: false,
  }), []);

  // Every browser tier disabled/unavailable: skip the full browser-unavailable park-reason list.
  assert.deepEqual(resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: true,
    localChromiumEnabled: false,
    remoteBrowserEnabled: false,
    bloodEnabled: false,
    moliEnabled: false,
    lightpandaEnabled: false,
  }), BROWSER_UNAVAILABLE_PARK_REASONS);
});

test('operationalMaintenanceScheduler throttles ledger stale-reset and promotion and isolates errors', async () => {
  let clock = 1_000_000;
  let resets = 0;
  let promotes = 0;
  const scheduler = createOperationalMaintenanceScheduler(
    stubDeps({
      resetStaleCommunityWork: async () => {
        resets++;
        if (resets === 1) throw new Error('simulated reset failure');
        return 2;
      },
      promoteDueCommunityWork: async () => { promotes++; return 5; },
    }),
    {
      now: () => clock,
      communityWorkMaintenanceIntervalMs: COMMUNITY_WORK_MAINTENANCE_INTERVAL_MS,
    },
  );

  // First tick runs immediately; reset error must not skip promote.
  await scheduler.run();
  assert.equal(resets, 1);
  assert.equal(promotes, 1);

  // Tick 10s later must not re-run global ledger maintenance.
  clock += 10_000;
  await scheduler.run();
  assert.equal(resets, 1);
  assert.equal(promotes, 1);

  // Tick after 60s runs again cleanly.
  clock += 50_000;
  await scheduler.run();
  assert.equal(resets, 2);
  assert.equal(promotes, 2);
});

test('runCommunityLedgerRetrySlice uses channel-scoped promotion and no longer executes global reset/promote sweeps', () => {
  const queueSource = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  const start = queueSource.indexOf('async function runCommunityLedgerRetrySlice');
  assert.ok(start > 0);
  const nextFn = queueSource.indexOf('\nasync function ', start + 1);
  const body = queueSource.slice(start, nextFn > start ? nextFn : start + 3000);
  assert.equal(body.includes('resetStaleCommunityWork('), false, 'hot path must not call global resetStaleCommunityWork');
  assert.equal(body.includes('promoteDueCommunityWork('), false, 'hot path must not call global promoteDueCommunityWork');
  assert.equal(body.includes('promoteDueCommunityWorkForChannel('), true, 'channel job must promote its own due parked URLs');
});

test('independent community work timer runs even when an earlier maintenance dependency stalls', async () => {
  let clock = 2_000_000;
  let resets = 0;
  let promotes = 0;
  const timers: Array<{ cb: () => void; delay: number }> = [];
  let releaseStall!: () => void;
  const stall = new Promise<void>(resolve => { releaseStall = resolve; });

  const scheduler = createOperationalMaintenanceScheduler(
    stubDeps({
      recoverStaleInvestigationSteps: () => stall,
      resetStaleCommunityWork: async () => { resets++; return 1; },
      promoteDueCommunityWork: async () => { promotes++; return 3; },
    }),
    {
      now: () => clock,
      communityWorkMaintenanceIntervalMs: 60_000,
      setTimer: (cb, delay) => {
        const entry = { cb, delay };
        timers.push(entry);
        return entry;
      },
      clearTimer: () => undefined,
    },
  );

  scheduler.start();
  // Main execute() is now stuck awaiting recoverStaleInvestigationSteps().
  const communityTimer = timers.find(t => t.delay === 60_000);
  assert.ok(communityTimer, 'independent community work timer must be scheduled on start()');

  communityTimer.cb();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resets, 1, 'stalled maintenance sweep must not block stale-lease recovery');
  assert.equal(promotes, 1, 'stalled maintenance sweep must not block due-row promotion');

  scheduler.stop();
  releaseStall();
});

test('stop and start during an in-flight community tick leaves only one active community timer', async () => {
  let clock = 3_000_000;
  let releaseReset!: () => void;
  let activeCount = 0;
  const resetGate = new Promise<number>(resolve => { releaseReset = () => resolve(1); });
  const timers: Array<{ cb: () => void; delay: number; cleared: boolean }> = [];

  const scheduler = createOperationalMaintenanceScheduler(
    stubDeps({
      resetStaleCommunityWork: () => resetGate,
      promoteDueCommunityWork: async () => 0,
    }),
    {
      now: () => clock,
      communityWorkMaintenanceIntervalMs: 60_000,
      setTimer: (cb, delay) => {
        const entry = { cb, delay, cleared: false };
        timers.push(entry);
        activeCount += 1;
        return entry;
      },
      clearTimer: (handle) => {
        const entry = handle as { cleared: boolean };
        if (!entry.cleared) {
          entry.cleared = true;
          activeCount -= 1;
        }
      },
    },
  );

  scheduler.start();
  const firstCommunity = timers.find(t => t.delay === 60_000)!;
  firstCommunity.cleared = true;
  firstCommunity.cb(); // now awaiting resetGate
  scheduler.stop();
  scheduler.start();
  const activeBeforeRelease = timers.filter(t => t.delay === 60_000 && !t.cleared).length;
  assert.equal(activeBeforeRelease, 1);

  releaseReset();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const activeAfterRelease = timers.filter(t => t.delay === 60_000 && !t.cleared).length;
  assert.equal(activeAfterRelease, 1, 'old community tick must not re-arm a second timer after restart');
  scheduler.stop();
  assert.equal(timers.filter(t => t.delay === 60_000 && !t.cleared).length, 0);
  assert.ok(activeCount >= 0);
});
