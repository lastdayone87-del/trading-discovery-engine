import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BROWSER_UNAVAILABLE_PARK_REASONS,
  REMOTE_BROWSER_ONLY_PARK_REASONS,
  promoteDueCommunityWork,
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
  state: 'PARKED_INFRA' | 'PARKED_EXTERNAL' | 'PENDING' | 'RUNNING';
  terminal_reason: string | null;
  next_eligible_at?: number;
  last_attempt_at?: number;
}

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
        for (const row of stale) row.state = 'PENDING';
        return { rows: stale.map(row => ({ work_key: row.work_key })), rowCount: stale.length };
      }
      const limit = Number(params?.[0] ?? 100);
      const excluded = sql.includes('<> ALL($2::text[])') && Array.isArray(params?.[1])
        ? new Set(params[1] as string[])
        : new Set<string>();
      const matched = rows
        .filter(row => (row.state === 'PARKED_INFRA' || row.state === 'PARKED_EXTERNAL')
          && (row.next_eligible_at ?? 0) <= nowMs
          && !excluded.has(row.terminal_reason ?? ''))
        .slice(0, limit);
      for (const row of matched) row.state = 'PENDING';
      return { rows: matched.map(row => ({ work_key: row.work_key })), rowCount: matched.length };
    },
  };
  return db;
}

test('promoteDueCommunityWork skips browser-unavailable park reasons without starving non-browser rows', async () => {
  const nowMs = 1_700_000_000_000;
  const fixture: FakeParkedRow[] = [
    { work_key: 'wk-launch', state: 'PARKED_INFRA', terminal_reason: 'BROWSER_LAUNCH_FAILED', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-remote', state: 'PARKED_INFRA', terminal_reason: 'REMOTE_BROWSER_UNAVAILABLE', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-cap', state: 'PARKED_INFRA', terminal_reason: 'CAPACITY_ADMISSION_UNAVAILABLE', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-rate', state: 'PARKED_EXTERNAL', terminal_reason: 'RATE_LIMIT', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-quota', state: 'PARKED_INFRA', terminal_reason: 'QUOTA_ALLOCATION_EXHAUSTED', next_eligible_at: nowMs - 1_000 },
    { work_key: 'wk-future', state: 'PARKED_EXTERNAL', terminal_reason: 'RATE_LIMIT', next_eligible_at: nowMs + 60_000 },
    { work_key: 'wk-stale', state: 'RUNNING', terminal_reason: null, last_attempt_at: nowMs - 20 * 60_000 },
    { work_key: 'wk-fresh', state: 'RUNNING', terminal_reason: null, last_attempt_at: nowMs - 5 * 60_000 },
  ];

  // skipBrowserParked: true excludes browser/capacity rows and future rows while promoting due non-browser rows even with LIMIT 2.
  const dbSkip = createStatefulWorkDb(fixture, nowMs);
  const promoted = await promoteDueCommunityWork(dbSkip, 2, { skipBrowserParked: true });
  assert.equal(promoted, 2);
  assert.deepEqual(
    dbSkip.rows.filter(r => r.state === 'PENDING').map(r => r.work_key),
    ['wk-rate', 'wk-quota'],
  );
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('BROWSER_LAUNCH_FAILED'));
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('BROWSER_RUNTIME'));
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('CAPACITY_ADMISSION_UNAVAILABLE'));
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE'));

  // Fine-grained remote-browser-only exclusion leaves saturation/other rows promotable.
  const dbRemote = createStatefulWorkDb(fixture, nowMs);
  assert.equal(
    await promoteDueCommunityWork(dbRemote, 10, { skipParkReasons: REMOTE_BROWSER_ONLY_PARK_REASONS }),
    4,
  );
  assert.equal(dbRemote.rows.find(r => r.work_key === 'wk-remote')?.state, 'PARKED_INFRA');
  assert.equal(dbRemote.rows.find(r => r.work_key === 'wk-rate')?.state, 'PENDING');
  assert.equal(dbRemote.rows.find(r => r.work_key === 'wk-future')?.state, 'PARKED_EXTERNAL');

  // Explicit empty skipParkReasons overrides skipBrowserParked and promotes all 5 due parked rows (skipping wk-future).
  const dbOverride = createStatefulWorkDb(fixture, nowMs);
  assert.equal(await promoteDueCommunityWork(dbOverride, 10, { skipBrowserParked: true, skipParkReasons: [] }), 5);
  assert.equal(dbOverride.calls[0].sql.includes('<> ALL($2::text[])'), false);

  // resetStaleCommunityWork keeps attempt-free recovery semantics intact and skips fresh RUNNING leases.
  assert.equal(await resetStaleCommunityWork(dbOverride, 15), 1);
  assert.equal(dbOverride.rows.find(r => r.work_key === 'wk-stale')?.state, 'PENDING');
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

test('runCommunityLedgerRetrySlice no longer executes global reset/promote sweeps on every channel retry', () => {
  const queueSource = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  const start = queueSource.indexOf('async function runCommunityLedgerRetrySlice');
  assert.ok(start > 0);
  const nextFn = queueSource.indexOf('\nasync function ', start + 1);
  const body = queueSource.slice(start, nextFn > start ? nextFn : start + 2500);
  assert.equal(body.includes('resetStaleCommunityWork('), false, 'hot path must not call global resetStaleCommunityWork');
  assert.equal(body.includes('promoteDueCommunityWork('), false, 'hot path must not call global promoteDueCommunityWork');
});
