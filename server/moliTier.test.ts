import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BoundedSemaphore, isMoliConnectionFailure, moliBudgetPlan, moliTierConfigFromEnv } from './browserCommunityFallback';

describe('Moli tier config (Phase 2)', () => {
  it('defaults: enabled, conc2, loopback CDP, 30s page timeout', () => {
    const cfg = moliTierConfigFromEnv({} as NodeJS.ProcessEnv);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.concurrency, 2);
    assert.equal(cfg.cdpUrl, 'http://127.0.0.1:9223');
    assert.equal(cfg.pageTimeoutMs, 30000);
  });

  it('kill-switch values disable the tier', () => {
    for (const v of ['false', '0', 'off', 'no', 'disabled', 'FALSE']) {
      assert.equal(moliTierConfigFromEnv({ MOLI_ENABLED: v } as NodeJS.ProcessEnv).enabled, false, v);
    }
    assert.equal(moliTierConfigFromEnv({ MOLI_ENABLED: 'true' } as NodeJS.ProcessEnv).enabled, true);
  });

  it('concurrency is clamped to [1,4] and defaults to 2', () => {
    assert.equal(moliTierConfigFromEnv({ MOLI_CONCURRENCY: '4' } as NodeJS.ProcessEnv).concurrency, 4);
    assert.equal(moliTierConfigFromEnv({ MOLI_CONCURRENCY: '99' } as NodeJS.ProcessEnv).concurrency, 4);
    assert.equal(moliTierConfigFromEnv({ MOLI_CONCURRENCY: '0' } as NodeJS.ProcessEnv).concurrency, 1);
    assert.equal(moliTierConfigFromEnv({ MOLI_CONCURRENCY: 'junk' } as NodeJS.ProcessEnv).concurrency, 2);
  });
});

describe('isMoliConnectionFailure (shared-browser isolation)', () => {
  it('page-level failures do not reset the shared browser', () => {
    assert.equal(isMoliConnectionFailure(new Error('page.goto: Timeout 30000ms exceeded')), false);
    assert.equal(isMoliConnectionFailure(new Error('net::ERR_NAME_NOT_RESOLVED')), false);
    assert.equal(isMoliConnectionFailure(new Error('MOLI page crashed on click')), false);
  });
  it('connection failures reset the shared browser', () => {
    assert.equal(isMoliConnectionFailure(new Error('Target page, context or browser has been closed')), true);
    assert.equal(isMoliConnectionFailure(new Error('Connection closed')), true);
    assert.equal(isMoliConnectionFailure(new Error('MOLI_CONNECT_TIMEOUT')), true);
    assert.equal(isMoliConnectionFailure(new Error('connect ECONNREFUSED 127.0.0.1:9223')), true);
  });
});

describe('moliBudgetPlan (shared inspection budgets)', () => {
  const cfg = moliTierConfigFromEnv({} as NodeJS.ProcessEnv);
  it('queue wait and navigation share the total budget', () => {
    const plan = moliBudgetPlan(cfg, { navigationTimeoutMs: 15000, totalTimeoutMs: 60000 }, 0);
    assert.equal(plan.queueWaitMs, 15000);
    assert.equal(plan.gotoTimeoutMs, 15000);
    const spent = moliBudgetPlan(cfg, { navigationTimeoutMs: 15000, totalTimeoutMs: 20000 }, 18000);
    assert.equal(spent.remainingMs, 2000);
    assert.equal(spent.gotoTimeoutMs, 2000);
    const exhausted = moliBudgetPlan(cfg, { totalTimeoutMs: 10000 }, 15000);
    assert.equal(exhausted.gotoTimeoutMs, 0);
    assert.equal(exhausted.queueWaitMs, 0);
  });
  it('config defaults supply egress proxy port and connect timeout', () => {
    assert.equal(cfg.egressProxyPort, 18080);
    assert.equal(cfg.connectTimeoutMs, 10000);
    assert.equal(moliTierConfigFromEnv({ MOLI_EGRESS_PROXY_PORT: '19090' } as NodeJS.ProcessEnv).egressProxyPort, 19090);
    assert.equal(moliTierConfigFromEnv({ MOLI_EGRESS_PROXY_PORT: '22' } as NodeJS.ProcessEnv).egressProxyPort, 18080);
  });
});

describe('BoundedSemaphore', () => {
  it('grants up to max immediately, queues beyond, times out waiters', async () => {
    const sem = new BoundedSemaphore(2);
    assert.equal(await sem.acquire(100), true);
    assert.equal(await sem.acquire(100), true);
    const third = sem.acquire(60);
    assert.equal(await third, false);
    sem.release();
    assert.equal(await sem.acquire(1000), true);
    sem.release();
    sem.release();
  });

  it('releases a queued waiter when a slot frees', async () => {
    const sem = new BoundedSemaphore(1);
    assert.equal(await sem.acquire(1000), true);
    const queued = sem.acquire(2000);
    sem.release();
    assert.equal(await queued, true);
    sem.release();
  });
});

import { classifyRemoteCapacityError, localChromiumFallbackEnabled, remoteBrowserTierConfigFromEnv } from './remoteBrowserTier';
import { SATURATION_FAILURE_CLASSES } from './communityAcquisitionWorkLedger';

describe('remote tier capacity classification', () => {
  it('409 cooldown parses retry hint and defers', () => {
    const c = classifyRemoteCapacityError('409 machine_cooldown retry after 900 seconds');
    assert.equal(c?.reason, 'machine-cooldown');
    assert.ok((c?.retryAfterMs || 0) >= 60000);
  });
  it('503 waking and 429 queue-full defer shortly', () => {
    assert.equal(classifyRemoteCapacityError('503 Sandbox is waking up')?.reason, 'machine-waking');
    assert.equal(classifyRemoteCapacityError('429 Too Many Requests queue full')?.reason, 'remote-queue-full');
  });
  it('connect failures defer long; unrelated errors do not classify', () => {
    assert.equal(classifyRemoteCapacityError('connect ECONNREFUSED 127.0.0.1:3000')?.reason, 'remote-connect-failed');
    assert.equal(classifyRemoteCapacityError('page.goto: net::ERR_NAME_NOT_RESOLVED'), null);
  });
  it('local Chromium fallback is manual opt-in only when remote configured', () => {
    assert.equal(localChromiumFallbackEnabled({ BROWSERLESS_WS_URL: 'wss://x' } as NodeJS.ProcessEnv), false);
    assert.equal(localChromiumFallbackEnabled({ BROWSERLESS_WS_URL: 'wss://x', LOCAL_CHROMIUM_FALLBACK: 'true' } as NodeJS.ProcessEnv), true);
    assert.equal(localChromiumFallbackEnabled({ LOCAL_CHROMIUM_FALLBACK: 'false' } as NodeJS.ProcessEnv), false);
    assert.equal(localChromiumFallbackEnabled({} as NodeJS.ProcessEnv), true, 'legacy all-local when no remote configured');
    assert.equal(remoteBrowserTierConfigFromEnv({ BROWSERLESS_BASE_URL: 'https://h', BROWSERLESS_TOKEN: 't' } as NodeJS.ProcessEnv).endpoint, 'wss://h/chromium?token=t');
  });
  it('remote unavailability is a saturation (attempt-free) class', () => {
    assert.equal(SATURATION_FAILURE_CLASSES.has('REMOTE_BROWSER_UNAVAILABLE'), true);
  });
});
