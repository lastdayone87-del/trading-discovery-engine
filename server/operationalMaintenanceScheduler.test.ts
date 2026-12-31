import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  classificationResolutionRecoveryApplyEnabled,
  createOperationalMaintenanceScheduler,
  QUERY_SATURATION_SWEEP_INITIAL_DELAY_MS,
  QUERY_SATURATION_SWEEP_INTERVAL_MS,
  type OperationalMaintenanceDependencies
} from './operationalMaintenanceScheduler';
import { STALE_CHANNEL_LOCK_RECOVERY_INTERVAL_MS } from './staleChannelLockRecovery';

const ALL_TASKS = ['locks', 'investigations', 'orphans', 'community', 'legacy', 'projection', 'enrichment', 'resolution', 'novelty', 'supersede', 'phaseb', 'resume', 'classification'];

function createDeps(failAt?: string) {
  const calls: string[] = [];
  const make = (name: string) => async () => {
    calls.push(name);
    if (name === failAt) throw new Error(`${name} failed`);
  };
  const dependencies: OperationalMaintenanceDependencies = {
    recoverStaleChannelLocks: make('locks'),
    recoverStaleInvestigationSteps: make('investigations'),
    reconcileOrphanInvestigations: make('orphans'),
    reconcileCommunityAcquisitionRecovery: make('community'),
    reconcileLegacyCommunityRetryOwnership: make('legacy'),
    projectProviderDeferredEnrichment: make('projection'),
    reconcileOperationalEnrichmentRecovery: make('enrichment'),
    reconcileClassificationResolutionGaps: make('resolution'),
    reconcileQueryArmOutcomes: make('novelty'),
    supersedeConfirmedReviewDebt: make('supersede'),
    triggerPhaseBObservationReconciliation: make('phaseb'),
    resumeOrphanedAutonomousPages: make('resume'),
    reconcileStaleClassificationSightings: make('classification')
  };
  return { calls, dependencies };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('one maintenance run executes every recovery task in order', async () => {
  const { calls, dependencies } = createDeps();
  const scheduler = createOperationalMaintenanceScheduler(dependencies, { now: () => 1_000_000 });

  await scheduler.run();

  assert.deepEqual(calls, ALL_TASKS);
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.ticks, 1);
  assert.equal(snapshot.failures, 0);
  assert.equal(snapshot.inFlight, false);
  assert.equal(snapshot.lastError, null);
  assert.equal(snapshot.lastTickAt, new Date(1_000_000).toISOString());
  assert.equal(snapshot.stalled, false);
  assert.equal(snapshot.runStartedAt, null);
  assert.equal(snapshot.lastStallAt, null);
});

test('classification sighting sweep is throttled by the scheduler clock', async () => {
  const { calls, dependencies } = createDeps();
  let clock = 1_000_000;
  const scheduler = createOperationalMaintenanceScheduler(dependencies, {
    now: () => clock,
    classificationSightingSweepIntervalMs: 60_000
  });
  const classificationCalls = () => calls.filter(call => call === 'classification').length;

  await scheduler.run();
  assert.equal(classificationCalls(), 1, 'the first tick runs the sweep');

  clock += 30_000;
  await scheduler.run();
  assert.equal(classificationCalls(), 1, 'a tick inside the interval does not rescan');

  clock += 30_000;
  await scheduler.run();
  assert.equal(classificationCalls(), 2, 'the sweep runs once the interval elapses');
});

test('query arm reconciliation is throttled by the scheduler clock', async () => {
  const { calls, dependencies } = createDeps();
  let clock = 1_000_000;
  const scheduler = createOperationalMaintenanceScheduler(dependencies, {
    now: () => clock,
    queryArmReconcileIntervalMs: 60_000,
  });
  const noveltyCalls = () => calls.filter(call => call === 'novelty').length;

  await scheduler.run();
  assert.equal(noveltyCalls(), 1, 'the first tick reconciles arm outcomes');

  clock += 30_000;
  await scheduler.run();
  assert.equal(noveltyCalls(), 1, 'a tick inside the interval does not rescan');

  clock += 30_000;
  await scheduler.run();
  assert.equal(noveltyCalls(), 2, 'the sweep runs once the interval elapses');
});

test('confirmed review debt cleanup is throttled by the scheduler clock', async () => {
  const { calls, dependencies } = createDeps();
  let clock = 1_000_000;
  const scheduler = createOperationalMaintenanceScheduler(dependencies, {
    now: () => clock,
    confirmedReviewDebtSweepIntervalMs: 60_000,
  });
  const sweeps = () => calls.filter(call => call === 'supersede').length;

  await scheduler.run();
  assert.equal(sweeps(), 1, 'the first tick retires stale confirmed review rows');

  clock += 30_000;
  await scheduler.run();
  assert.equal(sweeps(), 1, 'a tick inside the interval does not sweep');

  clock += 30_000;
  await scheduler.run();
  assert.equal(sweeps(), 2, 'the sweep runs once the interval elapses');
});

test('query arm reconciliation is optional and its failure is isolated', async () => {
  const { calls, dependencies } = createDeps();
  delete (dependencies as Partial<OperationalMaintenanceDependencies>).reconcileQueryArmOutcomes;
  const schedulerWithout = createOperationalMaintenanceScheduler(dependencies, { now: () => 1_100_000 });
  await schedulerWithout.run();
  assert.equal(calls.includes('novelty'), false, 'no dependency means no sweep');

  const failing = createDeps('novelty');
  const scheduler = createOperationalMaintenanceScheduler(failing.dependencies, { now: () => 1_200_000 });
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    await scheduler.run();
  } finally {
    console.error = originalError;
  }
  assert.equal(scheduler.snapshot().failures, 1);
  assert.match(scheduler.snapshot().lastError || '', /query_arm_outcome_reconciliation: novelty failed/);
  assert.ok(failing.calls.includes('phaseb'), 'a novelty failure must not suppress later maintenance');
  assert.ok(failing.calls.includes('resume'));
  assert.ok(failing.calls.includes('classification'));
  assert.equal(errors.length, 1);
});

test('classification sweep repair counts are logged only when rows changed', async () => {
  const { dependencies } = createDeps();
  let result: { reconciled: number; orphaned: number } = { reconciled: 0, orphaned: 0 };
  dependencies.reconcileStaleClassificationSightings = async () => result;
  let clock = 1_000_000;
  const scheduler = createOperationalMaintenanceScheduler(dependencies, {
    now: () => clock,
    classificationSightingSweepIntervalMs: 60_000
  });
  const logs: string[] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  try {
    await scheduler.run();
    assert.equal(logs.length, 0, 'a sweep that changed nothing is not an operator-visible event');
    result = { reconciled: 2, orphaned: 1 };
    clock += 60_000;
    await scheduler.run();
  } finally {
    console.info = originalInfo;
  }
  assert.equal(logs.length, 1);
  assert.match(logs[0], /classification sightings reconciled=2 orphaned=1/);
});

test('one failing task does not suppress the remaining recovery guarantees', async () => {
  const { calls, dependencies } = createDeps('community');
  const scheduler = createOperationalMaintenanceScheduler(dependencies, { now: () => 2_000_000 });
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    await scheduler.run();
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(calls, ALL_TASKS);
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.failures, 1);
  assert.match(snapshot.lastError || '', /community_acquisition_recovery: community failed/);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][0]), /community_acquisition_recovery failed/);
});

test('a failing stale channel lock sweep logs once and still backs off', async () => {
  const { calls, dependencies } = createDeps('locks');
  const scheduler = createOperationalMaintenanceScheduler(dependencies, { now: () => 2_500_000 });
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    await scheduler.run();
  } finally {
    console.error = originalError;
  }

  assert.equal(errors.length, 1, 'the same failure must not be logged twice');
  assert.match(String(errors[0][0]), /stale_channel_lock_recovery_failed/);
  assert.match(scheduler.snapshot().lastError || '', /stale_channel_lock_recovery: locks failed/);
  assert.deepEqual(calls, ALL_TASKS, 'the remaining recovery tasks still run');
});

test('a hung sweep is reported by the watchdog and remains visible in health', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { calls, dependencies } = createDeps();
  dependencies.recoverStaleChannelLocks = async () => {
    calls.push('locks');
    await gate;
  };
  const watchdogCallbacks: Array<() => void> = [];
  const scheduler = createOperationalMaintenanceScheduler(dependencies, {
    intervalMs: 10,
    now: () => 7_000_000,
    setTimer: () => 0,
    clearTimer: () => undefined,
    watchdogMs: 100,
    setWatchdog: callback => {
      watchdogCallbacks.push(callback);
      return watchdogCallbacks.length;
    },
    clearWatchdog: () => undefined
  });
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    scheduler.start();
    await flush();
    const pending = scheduler.run();
    assert.equal(scheduler.snapshot().inFlight, true);
    assert.equal(scheduler.snapshot().runStartedAt, new Date(7_000_000).toISOString());
    assert.ok(watchdogCallbacks.length >= 1, 'a watchdog is armed for the sweep');

    watchdogCallbacks[0]();
    assert.equal(scheduler.snapshot().stalled, true);
    assert.equal(scheduler.snapshot().lastStallAt, new Date(7_000_000).toISOString());
    assert.match(String(errors[0][0]), /sweep still in flight/);

    release();
    await pending;
    assert.equal(scheduler.snapshot().inFlight, false);
    assert.equal(scheduler.snapshot().stalled, false);
    assert.equal(scheduler.snapshot().runStartedAt, null);
    assert.deepEqual(calls, ALL_TASKS);
  } finally {
    console.error = originalError;
    scheduler.stop();
  }
});

test('restarting during an in-flight sweep re-arms its watchdog', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { calls, dependencies } = createDeps();
  dependencies.recoverStaleChannelLocks = async () => {
    calls.push('locks');
    await gate;
  };
  const watchdogs: Array<{ cleared: boolean }> = [];
  const scheduler = createOperationalMaintenanceScheduler(dependencies, {
    intervalMs: 10,
    now: () => 8_000_000,
    setTimer: () => 0,
    clearTimer: () => undefined,
    watchdogMs: 100,
    setWatchdog: () => {
      watchdogs.push({ cleared: false });
      return watchdogs.length;
    },
    clearWatchdog: id => {
      const watchdog = watchdogs[Number(id) - 1];
      if (watchdog) watchdog.cleared = true;
    }
  });
  try {
    scheduler.start();
    await flush();
    assert.equal(watchdogs.filter(watchdog => !watchdog.cleared).length, 1);
    const pending = scheduler.run();

    scheduler.stop();
    assert.equal(watchdogs.filter(watchdog => !watchdog.cleared).length, 0, 'stop disarms the watchdog');

    scheduler.start();
    assert.equal(
      watchdogs.filter(watchdog => !watchdog.cleared).length,
      1,
      'restart re-arms the watchdog for the sweep that is still in flight'
    );

    release();
    await pending;
    assert.equal(scheduler.snapshot().inFlight, false);
    assert.equal(scheduler.snapshot().stalled, false);
    assert.deepEqual(calls, ALL_TASKS);
  } finally {
    release();
    scheduler.stop();
  }
});

test('overlapping runs coalesce into the in-flight sweep', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { calls, dependencies } = createDeps();
  dependencies.recoverStaleChannelLocks = async () => {
    calls.push('locks');
    await gate;
  };
  const scheduler = createOperationalMaintenanceScheduler(dependencies, { now: () => 3_000_000 });

  const first = scheduler.run();
  const second = scheduler.run();
  assert.equal(second, first, 'the overlapping caller joins the same run');

  release();
  await first;
  assert.deepEqual(calls, ALL_TASKS);
  assert.equal(scheduler.snapshot().ticks, 1, 'the overlapping call does not execute a second sweep');
});

test('the stale channel lock sweep keeps its own cooldown across maintenance runs', async () => {
  let now = 4_000_000;
  const { calls, dependencies } = createDeps();
  const scheduler = createOperationalMaintenanceScheduler(dependencies, { now: () => now });

  await scheduler.run();
  now += STALE_CHANNEL_LOCK_RECOVERY_INTERVAL_MS - 1;
  await scheduler.run();
  assert.equal(calls.filter(call => call === 'locks').length, 1, 'inside the cooldown the sweep is skipped');

  now += 1;
  await scheduler.run();
  assert.equal(calls.filter(call => call === 'locks').length, 2, 'at the boundary the sweep runs again');
});

test('start is idempotent and stop ends the interval', async () => {
  const { calls, dependencies } = createDeps();
  const timers: Array<() => void> = [];
  const scheduler = createOperationalMaintenanceScheduler(dependencies, {
    intervalMs: 10,
    now: () => 5_000_000,
    setTimer: callback => {
      timers.push(callback);
      return timers.length;
    },
    clearTimer: () => undefined
  });

  scheduler.start();
  scheduler.start();
  await flush();
  assert.equal(timers.length, 1, 'a second start must not create a second loop');
  assert.equal(calls.filter(call => call === 'locks').length, 1, 'the first tick runs immediately');
  assert.equal(scheduler.snapshot().started, true);

  timers[0]();
  await flush();
  assert.equal(timers.length, 2, 'the tick schedules the next interval');
  assert.equal(calls.filter(call => call === 'locks').length, 1, 'the lock cooldown still applies');

  scheduler.stop();
  timers[1]();
  await flush();
  assert.equal(timers.length, 2, 'a stopped scheduler does not reschedule');
  assert.equal(scheduler.snapshot().started, false);
});

test('the claim path keeps only claim-critical stale-job recovery', () => {
  const queue = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  const claimBodyStart = queue.indexOf('export async function processNextSearchJob');
  assert.ok(claimBodyStart >= 0, 'claim path function is present');
  const claimBodyEnd = queue.indexOf('\nexport ', claimBodyStart + 1);
  const claimBody = queue.slice(claimBodyStart, claimBodyEnd > claimBodyStart ? claimBodyEnd : undefined);
  assert.match(claimBody, /await recoverStaleJobsIfDue\(\)/, 'the claim path uses the throttled stale-job helper');
  assert.match(queue, /recoverStaleJobs\(JOB_STALE_AFTER_MINUTES\)/, 'the helper owns the bounded stale scan');
  for (const moved of [
    'recoverStaleChannelLocks',
    'recoverStaleInvestigationSteps',
    'reconcileOrphanInvestigations',
    'reconcileCommunityAcquisitionRecovery',
    'reconcileLegacyCommunityRetryOwnership',
    'projectProviderDeferredEnrichment',
    'reconcileOperationalEnrichmentRecovery',
    'triggerPhaseBObservationReconciliation',
    'resumeOrphanedAutonomousPages',
  ]) {
    assert.doesNotMatch(claimBody, new RegExp(moved), `${moved} must not run in the claim path`);
  }
});

test('maintenance is started exactly once after database readiness', () => {
  const workers = readFileSync(new URL('./operationalMaintenanceWorkers.ts', import.meta.url), 'utf8');
  const startup = readFileSync(new URL('./startupLifecycle.ts', import.meta.url), 'utf8');
  assert.equal(workers.match(/startOperationalMaintenanceScheduler\(\)/g)?.length, 1);
  assert.match(startup, /markDatabaseReady[\s\S]*startOperationalMaintenanceWorkers\(\)/);
});

test('maintenance health is exposed on the queue status endpoint', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(server, /getOperationalMaintenanceSchedulerHealth/);
  assert.match(server, /operational: getOperationalMaintenanceSchedulerHealth\(\)/);
});

test('the resolution sweep is read-only unless apply is explicitly enabled', () => {
  assert.equal(classificationResolutionRecoveryApplyEnabled({}), false);
  assert.equal(classificationResolutionRecoveryApplyEnabled({ CLASSIFICATION_RESOLUTION_RECOVERY_APPLY: 'false' }), false);
  assert.equal(classificationResolutionRecoveryApplyEnabled({ CLASSIFICATION_RESOLUTION_RECOVERY_APPLY: 'TRUE' }), true);
});


test('the resolution sweep is throttled independently of the maintenance tick', async () => {
  const { calls, dependencies } = createDeps();
  let now = 1_000_000;
  const scheduler = createOperationalMaintenanceScheduler(dependencies, {
    now: () => now,
    classificationResolutionSweepIntervalMs: 60_000,
  });
  await scheduler.run();
  await scheduler.run();
  assert.equal(calls.filter(call => call === 'resolution').length, 1);
  now += 61_000;
  await scheduler.run();
  assert.equal(calls.filter(call => call === 'resolution').length, 2);
});

test('standalone flush helper requeues on failure (scheduler tick runs it independently of the Qwen gate)', async () => {
  const { applySemanticPrefilter, drainSemanticPrefilterOutcomes } = await import('./semanticPrefilter');
  const { flushSemanticPrefilterOutcomes } = await import('./operationalMaintenanceScheduler');
  const raw: any = {
    channel_name: 'Block World',
    channel_id: 'UC-flush-test',
    description: 'Minecraft gameplay walkthrough and speedrun.',
  };
  applySemanticPrefilter(raw, 'gemini_semantic', { SEMANTIC_PREFILTER_MODE: 'shadow' } as any);
  await assert.rejects(flushSemanticPrefilterOutcomes(async () => { throw new Error('db unavailable'); }));
  const drained = drainSemanticPrefilterOutcomes(10);
  assert.ok(
    drained.some((record: any) => record.channelId === 'UC-flush-test'),
    'failed flush must requeue the prefilter outcome',
  );
  const inserted = await flushSemanticPrefilterOutcomes(async () => undefined).catch(() => -1);
  assert.equal(inserted, 0, 'empty buffer flushes as a no-op');
});

test('default Qwen projector dependency escalates enqueue failures to a maintenance failure', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync('server/operationalMaintenanceScheduler.ts', 'utf8');
  assert.ok(source.includes('result.failed > 0'), 'default sweep must throw when the projector reports failed enqueues');
  assert.ok(source.includes('enqueue failure(s)'), 'escalation error must name the failure count');
});

test('qwen projector interval: unset/invalid default 2m, sub-minute clamps to 1m floor, large clamps to 10m', async () => {
  const { qwenProjectorIntervalMs } = await import('./operationalMaintenanceScheduler');
  assert.equal(qwenProjectorIntervalMs({} as NodeJS.ProcessEnv), 120_000);
  assert.equal(qwenProjectorIntervalMs({ QWEN_PROJECTOR_INTERVAL_MINUTES: 'abc' } as NodeJS.ProcessEnv), 120_000);
  assert.equal(qwenProjectorIntervalMs({ QWEN_PROJECTOR_INTERVAL_MINUTES: '0' } as NodeJS.ProcessEnv), 60_000);
  assert.equal(qwenProjectorIntervalMs({ QWEN_PROJECTOR_INTERVAL_MINUTES: '0.5' } as NodeJS.ProcessEnv), 60_000);
  assert.equal(qwenProjectorIntervalMs({ QWEN_PROJECTOR_INTERVAL_MINUTES: '3' } as NodeJS.ProcessEnv), 180_000);
  assert.equal(qwenProjectorIntervalMs({ QWEN_PROJECTOR_INTERVAL_MINUTES: '99' } as NodeJS.ProcessEnv), 600_000);
});

test('query saturation sweep delays first run by 10 minutes and preserves the hourly recurring interval', async () => {
  assert.equal(QUERY_SATURATION_SWEEP_INITIAL_DELAY_MS, 10 * 60_000);
  assert.equal(QUERY_SATURATION_SWEEP_INTERVAL_MS, 60 * 60_000);

  const { calls, dependencies } = createDeps();
  dependencies.sweepQuerySaturation = async () => { calls.push('saturation'); };
  let clock = 10_000_000;
  const scheduler = createOperationalMaintenanceScheduler(dependencies, { now: () => clock });
  const saturationCalls = () => calls.filter(call => call === 'saturation').length;

  await scheduler.run();
  assert.equal(saturationCalls(), 0, 'startup tick must not execute the saturation sweep');

  clock += QUERY_SATURATION_SWEEP_INITIAL_DELAY_MS - 1;
  await scheduler.run();
  assert.equal(saturationCalls(), 0, 'tick just before initial delay elapses must skip the sweep');

  clock += 1;
  await scheduler.run();
  assert.equal(saturationCalls(), 1, 'sweep executes once the 10-minute initial delay elapses');

  clock += QUERY_SATURATION_SWEEP_INTERVAL_MS - 1;
  await scheduler.run();
  assert.equal(saturationCalls(), 1, 'recurring interval remains 60 minutes after first run');

  clock += 1;
  await scheduler.run();
  assert.equal(saturationCalls(), 2, 'second sweep executes at the 60-minute boundary');
});

test('query saturation sweep handles custom zero, negative, and NaN initial delays safely and isolates failures', async () => {
  const zeroDeps = createDeps();
  zeroDeps.dependencies.sweepQuerySaturation = async () => { zeroDeps.calls.push('saturation'); };
  const zeroScheduler = createOperationalMaintenanceScheduler(zeroDeps.dependencies, {
    now: () => 1_000_000,
    querySaturationSweepInitialDelayMs: 0,
  });
  await zeroScheduler.run();
  assert.equal(zeroDeps.calls.filter(c => c === 'saturation').length, 1, 'explicit 0 delay runs immediately');

  const negDeps = createDeps();
  negDeps.dependencies.sweepQuerySaturation = async () => { negDeps.calls.push('saturation'); };
  const negScheduler = createOperationalMaintenanceScheduler(negDeps.dependencies, {
    now: () => 1_000_000,
    querySaturationSweepInitialDelayMs: -5000,
  });
  await negScheduler.run();
  assert.equal(negDeps.calls.filter(c => c === 'saturation').length, 1, 'negative delay clamps to 0');

  const nanDeps = createDeps();
  let nanClock = 2_000_000;
  let attempts = 0;
  nanDeps.dependencies.sweepQuerySaturation = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('boom');
  };
  const nanScheduler = createOperationalMaintenanceScheduler(nanDeps.dependencies, {
    now: () => nanClock,
    querySaturationSweepInitialDelayMs: Number.NaN,
  });
  const origErr = console.error;
  console.error = () => undefined;
  try {
    await nanScheduler.run();
    assert.equal(attempts, 0, 'NaN delay falls back to default 10-minute initial delay');
    nanClock += QUERY_SATURATION_SWEEP_INITIAL_DELAY_MS;
    await nanScheduler.run();
    assert.equal(attempts, 1, 'first run fires after default delay and isolates failure');
    assert.equal(nanScheduler.snapshot().failures, 1);
    nanClock += QUERY_SATURATION_SWEEP_INTERVAL_MS - 1;
    await nanScheduler.run();
    assert.equal(attempts, 1, 'failed sweep still backs off for the full 60-minute interval');
    nanClock += 1;
    await nanScheduler.run();
    assert.equal(attempts, 2, 'retries after the recurring interval elapses');
  } finally {
    console.error = origErr;
  }
});

