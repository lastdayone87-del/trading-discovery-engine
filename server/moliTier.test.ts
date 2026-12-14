import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BoundedSemaphore, moliTierConfigFromEnv } from './browserCommunityFallback';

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
