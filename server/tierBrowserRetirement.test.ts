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

function pageFor(index: number, state: { closed: boolean[]; closeCalls: number }) {
  return {
    goto: async () => {
      // The sibling (index 1) inspects for ~4.5s, outlasting the stalled
      // page's 3s cleanup timeout, so retirement must wait for its lease.
      if (index === 1) await delay(4500);
      return { status: () => 200 };
    },
    waitForTimeout: async () => {},
    content: async () => '<html><body>Creator page without invites</body></html>',
    evaluate: async (fn: () => unknown) => String(fn).includes('a[href]') ? [] : false,
    url: () => 'https://creator.example/community',
    title: async () => 'Creator Community',
    frames: () => [],
    close: async () => {
      state.closeCalls++;
      if (index === 0) {
        // Simulate a stalled CDP close on the first attempt; the tier must
        // time it out and request retirement without touching siblings.
        await new Promise<void>(() => {});
      }
      state.closed[index] = true;
    },
  };
}

test('Moli defers shared-browser retirement until sibling page leases drain', async () => {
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

  const pageState = { closed: [] as boolean[], closeCalls: 0 };
  let pageIndex = 0;
  let connectCalls = 0;
  let browserCloseCalls = 0;
  let pageClosedBeforeBrowser = false;
  const fakeBrowser = {
    newContext: async () => {
      const index = pageIndex++;
      return {
        route: async () => {},
        newPage: async () => pageFor(index, pageState),
        close: async () => {},
      };
    },
    close: async () => {
      browserCloseCalls++;
      pageClosedBeforeBrowser = pageState.closed[1] === true;
    },
  };
  chromium.connectOverCDP = (async () => {
    connectCalls++;
    return fakeBrowser;
  }) as unknown as typeof chromium.connectOverCDP;

  try {
    let doneA = false;
    let doneB = false;
    const a = attemptMoliTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    const b = attemptMoliTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    a.then(() => { doneA = true; });
    b.then(() => { doneB = true; });

    const first = await Promise.race([
      a.then(outcome => ({ outcome, tag: 'a' })),
      b.then(outcome => ({ outcome, tag: 'b' })),
    ]);
    assert.equal(first.outcome.kind, 'complete-no-match');
    const loserDone = first.tag === 'a' ? doneB : doneA;
    assert.equal(loserDone, false, 'the sibling must still be inspecting when the stalled cleanup finishes');
    assert.equal(browserCloseCalls, 0, 'the shared browser must not be closed while a sibling lease is active');

    const second = await (first.tag === 'a' ? b : a);
    assert.equal(second.kind, 'complete-no-match');
    await delay(100);
    assert.equal(browserCloseCalls, 1, 'retirement runs after the last lease drains');
    assert.equal(pageClosedBeforeBrowser, true, 'the sibling page closed before the browser was retired');

    const third = await attemptMoliTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    assert.equal(third.kind, 'complete-no-match');
    assert.equal(connectCalls, 2, 'a later attempt reconnects instead of reusing the retired browser');
  } finally {
    chromium.connectOverCDP = originalConnect;
    for (const key of envKeys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Lightpanda defers shared-connection retirement until sibling page leases drain', async () => {
  const envKeys = ['LIGHTPANDA_ENABLED', 'LIGHTPANDA_CDP_URL', 'LIGHTPANDA_PAGE_TIMEOUT_MS', 'LIGHTPANDA_CONCURRENCY'];
  const saved = new Map(envKeys.map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries({
    LIGHTPANDA_ENABLED: 'true',
    LIGHTPANDA_CDP_URL: 'http://127.0.0.1:9',
    LIGHTPANDA_PAGE_TIMEOUT_MS: '9000',
    LIGHTPANDA_CONCURRENCY: '2',
  })) process.env[key] = value;

  const pageState = { closed: [] as boolean[], closeCalls: 0 };
  let pageIndex = 0;
  let connectCalls = 0;
  let browserCloseCalls = 0;
  let pageClosedBeforeBrowser = false;
  const fakeContext = {
    route: async () => {},
    newPage: async () => pageFor(pageIndex++, pageState),
  };
  const fakeBrowser = {
    contexts: () => [fakeContext],
    newContext: async () => fakeContext,
    close: async () => {
      browserCloseCalls++;
      pageClosedBeforeBrowser = pageState.closed[1] === true;
    },
  };
  chromium.connectOverCDP = (async () => {
    connectCalls++;
    return fakeBrowser;
  }) as unknown as typeof chromium.connectOverCDP;

  try {
    let doneA = false;
    let doneB = false;
    const a = attemptLightpandaTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    const b = attemptLightpandaTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    a.then(() => { doneA = true; });
    b.then(() => { doneB = true; });

    const first = await Promise.race([
      a.then(outcome => ({ outcome, tag: 'a' })),
      b.then(outcome => ({ outcome, tag: 'b' })),
    ]);
    assert.equal(first.outcome.kind, 'complete-no-match');
    const loserDone = first.tag === 'a' ? doneB : doneA;
    assert.equal(loserDone, false, 'the sibling must still be inspecting when the stalled cleanup finishes');
    assert.equal(browserCloseCalls, 0, 'the shared connection must not be closed while a sibling lease is active');

    const second = await (first.tag === 'a' ? b : a);
    assert.equal(second.kind, 'complete-no-match');
    await delay(100);
    assert.equal(browserCloseCalls, 1, 'retirement runs after the last lease drains');
    assert.equal(pageClosedBeforeBrowser, true, 'the sibling page closed before the connection was retired');

    const third = await attemptLightpandaTier('https://creator.example/community', { resolveHost: publicResolver, totalTimeoutMs: 12000 });
    assert.equal(third.kind, 'complete-no-match');
    assert.equal(connectCalls, 2, 'a later attempt reconnects instead of reusing the retired connection');
  } finally {
    chromium.connectOverCDP = originalConnect;
    for (const key of envKeys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

