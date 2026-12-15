import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { attemptMoliTier } from './browserCommunityFallback';
import { attemptLightpandaTier } from './lightpandaTier';

const publicResolver = async () => ['93.184.216.1'];
const originalConnect = chromium.connectOverCDP;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function cooldownPageFor(index: number) {
  return {
    goto: async () => {
      if (index === 1) {
        // Sibling whose navigation dies with a connection failure at ~4.5s:
        // its catch resets the cache (waking drain waiters) and only then
        // sets the 60s connect cooldown.
        await delay(4500);
        throw new Error('Connection closed');
      }
      return { status: () => 200 };
    },
    waitForTimeout: async () => {},
    content: async () => '<html><body>Creator page without invites</body></html>',
    evaluate: async (fn: () => unknown) => String(fn).includes('a[href]') ? [] : false,
    url: () => 'https://creator.example/community',
    title: async () => 'Creator Community',
    frames: () => [],
    close: async () => {
      if (index === 0) await new Promise<void>(() => {}); // stalled close
    },
  };
}

test('Lightpanda drain waiter rechecks connect cooldown after a sibling connection failure', async () => {
  const envKeys = ['LIGHTPANDA_ENABLED', 'LIGHTPANDA_CDP_URL', 'LIGHTPANDA_PAGE_TIMEOUT_MS', 'LIGHTPANDA_CONCURRENCY'];
  const saved = new Map(envKeys.map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries({
    LIGHTPANDA_ENABLED: 'true',
    LIGHTPANDA_CDP_URL: 'http://127.0.0.1:9',
    LIGHTPANDA_PAGE_TIMEOUT_MS: '9000',
    LIGHTPANDA_CONCURRENCY: '2',
  })) process.env[key] = value;

  let pageIndex = 0;
  let connectCalls = 0;
  const fakeContext = {
    route: async () => {},
    newPage: async () => cooldownPageFor(pageIndex++),
  };
  const fakeBrowser = {
    contexts: () => [fakeContext],
    newContext: async () => fakeContext,
    close: async () => {},
  };
  chromium.connectOverCDP = (async () => {
    connectCalls++;
    return fakeBrowser;
  }) as unknown as typeof chromium.connectOverCDP;

  try {
    const a = attemptLightpandaTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    const b = attemptLightpandaTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    // Queued behind the semaphore; enters the retirement drain-wait after
    // the stalled attempt releases its slot, then is woken by the sibling's
    // connection-failure reset.
    const waiter = attemptLightpandaTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });

    const waiterOutcome = await waiter;
    assert.deepEqual(waiterOutcome, { kind: 'transient-failure', reason: 'cooldown' },
      'the woken waiter must recheck the cooldown instead of reconnecting to a down daemon');
    assert.equal(connectCalls, 1, 'the waiter must not reconnect after the connection-failure wake');

    const [first, second] = await Promise.all([a, b]);
    assert.deepEqual([first.kind, second.kind].sort(), ['complete-no-match', 'transient-failure']);
  } finally {
    chromium.connectOverCDP = originalConnect;
    for (const key of envKeys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Moli drain waiter rechecks connect cooldown after a sibling connection failure', async () => {
  const envKeys = ['MOLI_ENABLED', 'MOLI_CDP_URL', 'MOLI_EGRESS_PROXY_PORT', 'MOLI_CONNECT_TIMEOUT_MS', 'MOLI_PAGE_TIMEOUT_MS', 'MOLI_CONCURRENCY'];
  const saved = new Map(envKeys.map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries({
    MOLI_ENABLED: 'true',
    MOLI_CDP_URL: 'http://127.0.0.1:9',
    MOLI_EGRESS_PROXY_PORT: String(22000 + (process.pid % 20000)),
    MOLI_CONNECT_TIMEOUT_MS: '1000',
    MOLI_PAGE_TIMEOUT_MS: '9000',
    MOLI_CONCURRENCY: '2',
  })) process.env[key] = value;

  let pageIndex = 0;
  const fakeBrowser = {
    newContext: async () => {
      const index = pageIndex++;
      return {
        route: async () => {},
        newPage: async () => cooldownPageFor(index),
        close: async () => {},
      };
    },
    close: async () => {},
  };
  chromium.connectOverCDP = (async () => fakeBrowser) as unknown as typeof chromium.connectOverCDP;

  try {
    const a = attemptMoliTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    const b = attemptMoliTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    const waiter = attemptMoliTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });

    const waiterOutcome = await waiter;
    assert.deepEqual(waiterOutcome, { kind: 'transient-failure', reason: 'cooldown' },
      'the woken waiter must recheck the cooldown instead of reconnecting to a down daemon');

    const [first, second] = await Promise.all([a, b]);
    assert.equal(first.kind, 'complete-no-match');
    assert.equal(second.kind, 'complete-no-match');
  } finally {
    chromium.connectOverCDP = originalConnect;
    for (const key of envKeys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
