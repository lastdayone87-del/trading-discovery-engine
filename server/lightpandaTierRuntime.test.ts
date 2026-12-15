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
  contextsEmpty?: boolean;
  newContext?: () => Promise<unknown>;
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
  contexts: () => behavior.contextsEmpty ? [] : [fakeContext],
  newContext: async () => behavior.newContext ? behavior.newContext() : fakeContext,
  close: async () => {},
};

async function runLightpanda(nextBehavior: Behavior, options: { totalTimeoutMs?: number } = {}) {
  behavior = { ...nextBehavior, closeCalls: 0 };
  process.env.LIGHTPANDA_ENABLED = 'true';
  process.env.LIGHTPANDA_CDP_URL = 'http://127.0.0.1:9';
  process.env.LIGHTPANDA_PAGE_TIMEOUT_MS = '5000';
  process.env.LIGHTPANDA_CONCURRENCY = '1';
  let connectCalls = 0;
  chromium.connectOverCDP = (async () => {
    connectCalls++;
    return fakeBrowser;
  }) as unknown as typeof chromium.connectOverCDP;
  try {
    const outcome = await attemptLightpandaTier('https://creator.example/community', {
      resolveHost: publicResolver,
      totalTimeoutMs: options.totalTimeoutMs ?? 5000,
    });
    return { outcome, closeCalls: behavior.closeCalls ?? 0, connectCalls };
  } finally {
    chromium.connectOverCDP = originalConnect;
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('Lightpanda retries context creation after a rejected newContext instead of caching it', async () => {
  let newContextCalls = 0;
  const first = await runLightpanda({
    contextsEmpty: true,
    newContext: async () => {
      newContextCalls++;
      throw new Error('context setup failed');
    },
  });
  assert.deepEqual(first.outcome, { kind: 'incomplete', reason: 'page-error' });
  assert.equal(newContextCalls, 1);

  // The rejected setup promise must be evicted; the second attempt sees the
  // healthy existing context instead of reusing the cached rejection.
  const second = await runLightpanda({});
  assert.deepEqual(second.outcome, {
    kind: 'complete-no-match',
    finalUrl: 'https://creator.example/community',
    interactiveEvidence: false,
  });
  assert.equal(second.connectCalls, 0, 'the browser connection itself is still healthy and reused');
});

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

test('Lightpanda bounds a stalled page close, releases the semaphore, and retires the connection', async () => {
  const startedAt = Date.now();
  const first = await runLightpanda({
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

  // A stalled close leaves the page alive in the single shared context, so
  // the connection must be retired; the follow-up attempt must also prove the
  // semaphore was released rather than timing out.
  const second = await runLightpanda({});
  assert.equal(second.connectCalls, 1, 'stalled cleanup must retire the shared connection');
  assert.notEqual((second.outcome as { reason?: string }).reason, 'semaphore-timeout');
});
