import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { attemptLightpandaTier } from './lightpandaTier';

const publicResolver = async () => ['93.184.216.1'];
const ENV_KEYS = ['LIGHTPANDA_ENABLED', 'LIGHTPANDA_CDP_URL', 'LIGHTPANDA_PAGE_TIMEOUT_MS', 'LIGHTPANDA_CONCURRENCY'];
const savedEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]));
const originalConnect = chromium.connectOverCDP;

type Behavior = {
  html?: string;
  hrefs?: string[];
  probe?: unknown | (() => unknown);
  title?: () => Promise<string>;
  waitForTimeout?: (ms: number) => Promise<unknown>;
  pageClose?: () => Promise<void>;
  closeCalls?: number;
};
let behavior: Behavior = {};

const fakeContext = {
  route: async () => {},
  newPage: async () => ({
    goto: async () => ({ status: () => 200 }),
    waitForTimeout: async (ms: number) => {
      if (behavior.waitForTimeout) return behavior.waitForTimeout(ms);
    },
    content: async () => behavior.html ?? '<html><body>Creator page without invites</body></html>',
    evaluate: async (fn: () => unknown) => {
      const source = String(fn);
      if (source.includes('a[href]')) return behavior.hrefs ?? [];
      if (typeof behavior.probe === 'function') return (behavior.probe as () => unknown)();
      return behavior.probe ?? false;
    },
    url: () => 'https://creator.example/community',
    title: async () => behavior.title ? behavior.title() : 'Creator Community',
    frames: () => [],
    on: () => {},
    close: async () => {
      behavior.closeCalls = (behavior.closeCalls ?? 0) + 1;
      if (behavior.pageClose) await behavior.pageClose();
    },
  }),
};
const fakeBrowser = {
  contexts: () => [fakeContext],
  newContext: async () => fakeContext,
  close: async () => {},
};

async function runLightpanda(nextBehavior: Behavior, options: { totalTimeoutMs?: number } = {}) {
  behavior = { ...nextBehavior, closeCalls: 0 };
  process.env.LIGHTPANDA_ENABLED = 'true';
  process.env.LIGHTPANDA_CDP_URL = 'http://127.0.0.1:9';
  process.env.LIGHTPANDA_PAGE_TIMEOUT_MS = '5000';
  process.env.LIGHTPANDA_CONCURRENCY = '1';
  chromium.connectOverCDP = (async () => fakeBrowser) as unknown as typeof chromium.connectOverCDP;
  try {
    const outcome = await attemptLightpandaTier('https://creator.example/community', {
      resolveHost: publicResolver,
      totalTimeoutMs: options.totalTimeoutMs ?? 5000,
    });
    return { outcome, closeCalls: behavior.closeCalls ?? 0 };
  } finally {
    chromium.connectOverCDP = originalConnect;
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('Lightpanda fails closed when the interaction probe throws', async () => {
  const { outcome, closeCalls } = await runLightpanda({
    probe: () => { throw new Error('evaluate failed'); },
  });
  assert.deepEqual(outcome, {
    kind: 'incomplete',
    reason: 'interaction-probe-failed',
    finalUrl: 'https://creator.example/community',
  });
  assert.equal(closeCalls, 1);
});

test('Lightpanda tolerates a non-timeout title failure', async () => {
  const { outcome, closeCalls } = await runLightpanda({
    title: async () => { throw new Error('title failed'); },
  });
  assert.deepEqual(outcome, {
    kind: 'complete-no-match',
    finalUrl: 'https://creator.example/community',
    interactiveEvidence: false,
  });
  assert.equal(closeCalls, 1);
});

test('Lightpanda bounds a stalled title fetch by the tier budget', async () => {
  const startedAt = Date.now();
  const { outcome, closeCalls } = await runLightpanda({
    title: () => new Promise<string>(() => {}),
  }, { totalTimeoutMs: 200 });
  const elapsed = Date.now() - startedAt;
  assert.deepEqual(outcome, { kind: 'transient-failure', reason: 'page-timeout' });
  assert.ok(elapsed >= 3000 && elapsed < 5000, `title wait must honor the bounded deadline (elapsed=${elapsed}ms)`);
  assert.equal(closeCalls, 1);
});

test('Lightpanda bounds a stalled page close so the semaphore is released', async () => {
  const startedAt = Date.now();
  const { outcome, closeCalls } = await runLightpanda({
    pageClose: () => new Promise<void>(() => {}),
  });
  const elapsed = Date.now() - startedAt;
  assert.deepEqual(outcome, {
    kind: 'complete-no-match',
    finalUrl: 'https://creator.example/community',
    interactiveEvidence: false,
  });
  assert.equal(closeCalls, 1);
  assert.ok(elapsed >= 2800 && elapsed < 5000, `page close must be bounded near 3s (elapsed=${elapsed}ms)`);
});
