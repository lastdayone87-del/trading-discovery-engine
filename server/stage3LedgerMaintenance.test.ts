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

test('promoteDueCommunityWork skips browser-unavailable park reasons without starving non-browser rows', async () => {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const db = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      return { rows: [{ work_key: 'wk-1' }], rowCount: 1 };
    },
  };

  // Default behavior: promotes all due parked rows.
  assert.equal(await promoteDueCommunityWork(db, 50), 1);
  assert.equal(calls[0].sql.includes('<> ALL($2::text[])'), false);
  assert.deepEqual(calls[0].params, [50]);

  // skipBrowserParked: true excludes all browser-unavailable park reasons.
  assert.equal(await promoteDueCommunityWork(db, 75, { skipBrowserParked: true }), 1);
  assert.match(calls[1].sql, /COALESCE\(terminal_reason, ''\) <> ALL\(\$2::text\[\]\)/);
  assert.deepEqual(calls[1].params, [75, [...BROWSER_UNAVAILABLE_PARK_REASONS]]);
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('BROWSER_LAUNCH_FAILED'));
  assert.ok(BROWSER_UNAVAILABLE_PARK_REASONS.includes('BROWSER_RUNTIME'));

  // Fine-grained remote-browser-only exclusion leaves saturation rows promotable for Blood/Moli.
  assert.equal(
    await promoteDueCommunityWork(db, 100, { skipParkReasons: REMOTE_BROWSER_ONLY_PARK_REASONS }),
    1,
  );
  assert.deepEqual(calls[2].params, [100, [...REMOTE_BROWSER_ONLY_PARK_REASONS]]);

  // Explicit empty skipParkReasons overrides skipBrowserParked.
  assert.equal(await promoteDueCommunityWork(db, 125, { skipBrowserParked: true, skipParkReasons: [] }), 1);
  assert.equal(calls[3].sql.includes('<> ALL($2::text[])'), false);
  assert.deepEqual(calls[3].params, [125]);

  // resetStaleCommunityWork keeps attempt-free recovery semantics intact.
  assert.equal(await resetStaleCommunityWork(db, 15), 1);
  assert.match(calls[4].sql, /SET state='PENDING', lease_token=NULL/);
  assert.deepEqual(calls[4].params, ['15']);
});

test('resolveSkippedCommunityParkReasons accounts for remote, local, Blood, Moli, and Lightpanda availability', () => {
  // Local Chromium unavailable while remote browser is enabled: promote everything.
  assert.deepEqual(resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: true,
    localChromiumEnabled: false,
    remoteBrowserEnabled: true,
    bloodEnabled: false,
    moliEnabled: false,
    lightpandaEnabled: false,
  }), []);

  // Remote disabled + local unavailable while Blood/Moli are enabled: keep saturation rows promotable.
  assert.deepEqual(resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: true,
    localChromiumEnabled: false,
    remoteBrowserEnabled: false,
    bloodEnabled: true,
    moliEnabled: true,
    lightpandaEnabled: false,
  }), REMOTE_BROWSER_ONLY_PARK_REASONS);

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
