import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { attemptMoliTier, BoundedSemaphore, isMoliConnectionFailure, moliBudgetPlan, moliTierConfigFromEnv } from './browserCommunityFallback';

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
    assert.equal(cfg.connectTimeoutMs, 3000);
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
    assert.equal(c?.retryAfterMs, 900000);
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

describe('containerStart.sh bundled Lightpanda daemon host allowlist', () => {
  it('rejects IPv6 loopback and non-loopback hosts for the IPv4-only bundled daemon', () => {
    const script = readFileSync(new URL('../scripts/containerStart.sh', import.meta.url), 'utf8');
    assert.match(script, /127\.0\.0\.1\|localhost\)/);
    assert.doesNotMatch(script, /127\.0\.0\.1\|localhost\|'\[::1\]'/);
    assert.match(script, /reject IPv6 loopback/);
  });
});

describe('Moli runtime fail-closed and bounded cleanup', () => {
  const publicResolver = async () => ['93.184.216.1'];
  const envKeys = ['MOLI_ENABLED', 'MOLI_CDP_URL', 'MOLI_EGRESS_PROXY_PORT', 'MOLI_CONNECT_TIMEOUT_MS', 'MOLI_PAGE_TIMEOUT_MS', 'MOLI_CONCURRENCY'];
  const savedEnv = new Map(envKeys.map(key => [key, process.env[key]]));
  const originalConnect = chromium.connectOverCDP;
  let behavior: {
    html?: string;
    content?: () => Promise<string>;
    hrefs?: string[];
    probe?: unknown | (() => unknown);
    title?: () => Promise<string>;
    waitForTimeout?: (ms: number) => Promise<unknown>;
    pageClose?: () => Promise<void>;
    contextClose?: () => Promise<void>;
    closeCalls?: number;
  } = {};

  const fakeBrowser = {
    newContext: async () => ({
      route: async () => {},
      newPage: async () => ({
        goto: async () => ({ status: () => 200 }),
        waitForTimeout: async (ms: number) => {
          if (behavior.waitForTimeout) return behavior.waitForTimeout(ms);
        },
        content: async () => behavior.content ? behavior.content() : (behavior.html ?? '<html><body>Creator page without invites</body></html>'),
        evaluate: async (fn: () => unknown) => {
          const source = String(fn);
          if (source.includes('a[href]')) return behavior.hrefs ?? [];
          if (typeof behavior.probe === 'function') return (behavior.probe as () => unknown)();
          return behavior.probe ?? false;
        },
        url: () => 'https://creator.example/community',
        title: async () => behavior.title ? behavior.title() : 'Creator Community',
        frames: () => [],
        close: async () => {
          behavior.closeCalls = (behavior.closeCalls ?? 0) + 1;
          if (behavior.pageClose) await behavior.pageClose();
        },
      }),
      close: async () => {
        if (behavior.contextClose) await behavior.contextClose();
      },
    }),
  };

  async function runMoli(
    nextBehavior: typeof behavior,
    options: { totalTimeoutMs?: number; connectTimeoutMs?: number; resolveHost?: () => Promise<string[]> } = {},
  ) {
    behavior = { ...nextBehavior, closeCalls: 0 };
    for (const [key, value] of Object.entries({
      MOLI_ENABLED: 'true',
      MOLI_CDP_URL: 'http://127.0.0.1:9',
      MOLI_EGRESS_PROXY_PORT: String(20000 + (process.pid % 20000)),
      MOLI_CONNECT_TIMEOUT_MS: String(options.connectTimeoutMs ?? 1000),
      MOLI_PAGE_TIMEOUT_MS: '5000',
      MOLI_CONCURRENCY: '1',
    })) {
      process.env[key] = value;
    }
    let connectCalls = 0;
    chromium.connectOverCDP = (async () => {
      connectCalls++;
      return fakeBrowser;
    }) as unknown as typeof chromium.connectOverCDP;
    try {
      const outcome = await attemptMoliTier('https://creator.example/community', {
        resolveHost: options.resolveHost ?? publicResolver,
        totalTimeoutMs: options.totalTimeoutMs ?? 5000,
      });
      return { outcome, closeCalls: behavior.closeCalls ?? 0, connectCalls };
    } finally {
      chromium.connectOverCDP = originalConnect;
      for (const key of envKeys) {
        const value = savedEnv.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('fails closed when the interaction probe throws', async () => {
    const { outcome, closeCalls } = await runMoli({
      probe: () => { throw new Error('evaluate failed'); },
    });
    assert.deepEqual(outcome, {
      kind: 'incomplete',
      reason: 'interaction-probe-failed',
      finalUrl: 'https://creator.example/community',
    });
    assert.equal(closeCalls, 1, 'page is closed after extraction failure');
  });

  it('tolerates a non-timeout title failure', async () => {
    const { outcome, closeCalls } = await runMoli({
      title: async () => { throw new Error('title failed'); },
    });
    assert.deepEqual(outcome, {
      kind: 'complete-no-match',
      finalUrl: 'https://creator.example/community',
      interactiveEvidence: false,
    });
    assert.equal(closeCalls, 1);
  });

  it('bounds a stalled title fetch by the tier budget', async () => {
    const startedAt = Date.now();
    const { outcome, closeCalls } = await runMoli({
      title: () => new Promise<string>(() => {}),
    }, { totalTimeoutMs: 200 });
    const elapsed = Date.now() - startedAt;
    assert.deepEqual(outcome, { kind: 'transient-failure', reason: 'page-timeout' });
    assert.ok(elapsed >= 900 && elapsed < 3000, `title wait must honor the bounded deadline (elapsed=${elapsed}ms)`);
    assert.equal(closeCalls, 1);
  });

  it('bounds a stalled page close, releases the semaphore, and retires the shared browser', async () => {
    const startedAt = Date.now();
    const first = await runMoli({
      pageClose: () => new Promise<void>(() => {}),
    });
    const elapsed = Date.now() - startedAt;
    assert.deepEqual(first.outcome, {
      kind: 'complete-no-match',
      finalUrl: 'https://creator.example/community',
      interactiveEvidence: false,
    });
    assert.equal(first.closeCalls, 1);
    assert.ok(elapsed >= 2800 && elapsed < 5000, `page close must be bounded near 3s (elapsed=${elapsed}ms)`);

    // The timed-out close leaves the page alive inside the shared browser, so
    // the cache must be retired and the next attempt must reconnect instead of
    // reusing the leaked connection or timing out on the semaphore.
    const second = await runMoli({});
    assert.equal(second.connectCalls, 1, 'stalled cleanup must retire the shared browser');
    assert.notEqual((second.outcome as { reason?: string }).reason, 'semaphore-timeout');
  });

  it('absorbs rejected Playwright promises when bounded() times out before or during Promise.race', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectProbe!: (err: Error) => void;
      const { outcome, closeCalls } = await runMoli({
        probe: () => new Promise<boolean>((_resolve, reject) => { rejectProbe = reject; }),
      }, { totalTimeoutMs: 200 });
      assert.deepEqual(outcome, { kind: 'transient-failure', reason: 'page-timeout' });
      assert.equal(closeCalls, 1);
      // Simulate Playwright rejecting the orphaned evaluate call when page.close() runs.
      rejectProbe(new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation.'));
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(unhandled.length, 0, `expected zero unhandled rejections, got: ${String(unhandled[0])}`);

      // Already-expired budget path: exhaust deadlineAt in resolveHost(finalUrl)
      // right before bounded(page.content()) so bounded() throws MOLI_PAGE_TIMEOUT
      // before Promise.race; without the unconditional pending.catch() sink,
      // rejecting the orphaned content promise crashes Node.
      let settleDone = false;
      let rejectExpired: ((err: Error) => void) | undefined;
      const expired = await runMoli({
        waitForTimeout: async () => { settleDone = true; },
        content: () => new Promise<string>((_resolve, reject) => { rejectExpired = reject; }),
      }, {
        totalTimeoutMs: 100,
        connectTimeoutMs: 100,
        resolveHost: async () => {
          if (settleDone) await new Promise((resolve) => setTimeout(resolve, 260));
          return ['93.184.216.1'];
        },
      });
      assert.deepEqual(expired.outcome, {
        kind: 'incomplete',
        reason: 'extract-failed',
        finalUrl: 'https://creator.example/community',
      });
      assert.ok(rejectExpired, 'expired-budget path must invoke bounded(page.content()) after deadlineAt');
      rejectExpired(new Error('page.content: Execution context was destroyed, most likely because of a navigation.'));
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(unhandled.length, 0, `expected zero unhandled rejections on expired-budget path, got: ${String(unhandled[0])}`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
