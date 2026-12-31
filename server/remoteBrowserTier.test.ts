import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptRemoteBrowserTier,
  BLOCKED_ASSET_URL_PATTERNS,
  BLOCKED_SUBRESOURCE_TYPES,
  createSessionSubresourceAssessor,
  MAX_SUBRESOURCE_DNS_CACHE_TTL_MS,
} from './remoteBrowserTier';
import { resolveDnsWithTtl } from './publicDestination';

const PUBLIC_RESOLVER = async () => ['93.184.216.1'];
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const ENV_KEYS = [
  'BROWSERLESS_WS_URL',
  'BROWSERLESS_BASE_URL',
  'BROWSERLESS_TOKEN',
  'BROWSERLESS_ENABLED',
  'BROWSERLESS_CONCURRENCY',
  'LOCAL_CHROMIUM_FALLBACK',
];
const savedEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]));

function setRemoteEnv(extra: Record<string, string | undefined> = {}): void {
  process.env.BROWSERLESS_WS_URL = 'wss://remote.test/chromium?token=test-token';
  process.env.BROWSERLESS_ENABLED = 'true';
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type FakePopup = {
  url: () => string;
  content: () => Promise<string>;
  evaluate: () => Promise<string[]>;
  waitForLoadState: () => Promise<void>;
  close: () => Promise<void>;
};

function createFakePopup(overrides: Partial<FakePopup> & { closeBehavior?: () => Promise<void> } = {}): FakePopup & { closed: () => number } {
  let closed = 0;
  return {
    url: overrides.url || (() => 'https://creator.example/popup'),
    content: overrides.content || (async () => '<html><body>Popup content</body></html>'),
    evaluate: overrides.evaluate || (async () => []),
    waitForLoadState: overrides.waitForLoadState || (async () => {}),
    close: async () => {
      closed++;
      if (overrides.closeBehavior) await overrides.closeBehavior();
    },
    closed: () => closed,
  };
}

type PageBehavior = {
  html?: string | (() => Promise<string>);
  hrefs?: string[] | (() => string[]);
  probe?: unknown | (() => unknown);
  scroll?: () => unknown;
  goto?: (url: string, opts: unknown) => Promise<unknown>;
  title?: () => Promise<string>;
  url?: string;
  click?: (x: number, y: number) => Promise<unknown>;
  waitForTimeout?: (ms: number) => Promise<unknown>;
  pageClose?: () => Promise<void>;
  popup?: FakePopup;
  emitPopupOnClick?: boolean;
};

function createFakePage(behavior: PageBehavior = {}) {
  let pageUrl = behavior.url ?? 'https://creator.example/community';
  let popupHandler: ((popup: FakePopup) => void) | undefined;
  let contentCalls = 0;
  const page = {
    goto: async (url: string, opts: unknown) => behavior.goto ? behavior.goto(url, opts) : { status: () => 200 },
    waitForTimeout: async (ms: number) => {
      if (behavior.waitForTimeout) return behavior.waitForTimeout(ms);
    },
    content: async () => {
      const call = contentCalls++;
      if (typeof behavior.html === 'function') return behavior.html();
      if (behavior.html !== undefined) return behavior.html;
      return call === 0 || call > 0 ? '<html><body>Creator page without invites</body></html>' : '';
    },
    evaluate: async (fn: () => unknown) => {
      const source = String(fn);
      if (source.includes('scrollTo')) {
        if (behavior.scroll) return behavior.scroll();
        return undefined;
      }
      if (source.includes('matchingCount')) {
        if (typeof behavior.probe === 'function') return (behavior.probe as () => unknown)();
        if (behavior.probe !== undefined) return behavior.probe;
        return { matchingCount: 0, clickableCount: 0, targets: [] };
      }
      if (source.includes('querySelectorAll')) {
        if (typeof behavior.hrefs === 'function') return behavior.hrefs();
        return behavior.hrefs ?? [];
      }
      return undefined;
    },
    mouse: {
      click: async (x: number, y: number) => {
        if (behavior.click) await behavior.click(x, y);
        if (behavior.emitPopupOnClick && popupHandler) {
          popupHandler(behavior.popup || createFakePopup());
        }
      },
    },
    on: (event: string, handler: (popup: FakePopup) => void) => {
      if (event === 'popup') popupHandler = handler;
    },
    frames: () => [],
    url: () => pageUrl,
    title: async () => behavior.title ? behavior.title() : 'Creator Community',
    close: async () => {
      if (behavior.pageClose) await behavior.pageClose();
    },
  };
  return { page, setUrl: (next: string) => { pageUrl = next; } };
}

function createFakeBrowser(
  page: ReturnType<typeof createFakePage>['page'],
  overrides: {
    contexts?: () => unknown[];
    newContext?: () => Promise<unknown>;
    route?: () => Promise<void>;
    newPage?: () => Promise<unknown>;
  } = {},
) {
  const context = {
    route: async (pattern: string, handler: (route: unknown) => Promise<void>) => {
      void pattern;
      void handler;
      if (overrides.route) return overrides.route();
    },
    newPage: async () => overrides.newPage ? overrides.newPage() : page,
  };
  let closeCalls = 0;
  const browser = {
    contexts: () => overrides.contexts ? overrides.contexts() : [context],
    newContext: async () => overrides.newContext ? overrides.newContext() : context,
    close: async () => { closeCalls++; },
  };
  return { browser, context, closeCalls: () => closeCalls };
}

async function runTier(
  behavior: PageBehavior = {},
  browserOverrides: Parameters<typeof createFakeBrowser>[1] = {},
  options: { totalTimeoutMs?: number; creatorCanonical?: boolean } = {},
) {
  setRemoteEnv();
  const pageHarness = createFakePage(behavior);
  const browserHarness = createFakeBrowser(pageHarness.page, browserOverrides);
  const outcome = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => browserHarness.browser,
    resolveHost: PUBLIC_RESOLVER,
    totalTimeoutMs: options.totalTimeoutMs ?? 5000,
  });
  return { outcome, pageHarness, browserHarness };
}

test('connect failures classify as attempt-free capacity deferrals', async () => {
  const cases = [
    ['409 machine_cooldown retry after 900 seconds', 'machine-cooldown', 900000],
    ['503 Sandbox is waking up', 'machine-waking', 120000],
    ['429 Too Many Requests queue full', 'remote-queue-full', 120000],
    ['connect ECONNREFUSED 127.0.0.1:3000', 'remote-connect-failed', 600000],
    ['unexpected connect failure', 'remote-connect-failed', 600000],
  ] as const;
  for (const [message, reason, retryAfterMs] of cases) {
    setRemoteEnv();
    const outcome = await attemptRemoteBrowserTier('https://creator.example/community', {
      connectOverCDP: async () => { throw new Error(message); },
      resolveHost: PUBLIC_RESOLVER,
    });
    assert.deepEqual(outcome, { kind: 'deferred', reason, retryAfterMs }, message);
  }
});

test('a late successful connect after timeout is closed without leaking a session', async () => {
  setRemoteEnv();
  let resolveConnect!: (value: unknown) => void;
  let closeCalls = 0;
  const pending = new Promise(resolve => { resolveConnect = resolve; });
  const startedAt = Date.now();
  const outcome = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: () => pending,
    resolveHost: PUBLIC_RESOLVER,
    totalTimeoutMs: 50,
  });
  assert.equal(outcome.kind, 'deferred');
  assert.equal((outcome as { reason: string }).reason, 'remote-connect-failed');
  assert.ok(Date.now() - startedAt >= 900, 'connect race honors the minimum bounded wait');
  assert.equal(closeCalls, 0);
  resolveConnect({ contexts: () => [], newContext: async () => { throw new Error('unused'); }, close: async () => { closeCalls++; } });
  await delay(150);
  assert.equal(closeCalls, 1, 'late connect cleanup closes the orphaned browser');
});

test('session setup failures classify capacity only during remote setup and fail closed otherwise', async () => {
  setRemoteEnv();
  const page = createFakePage().page;
  const routeCapacity = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => createFakeBrowser(page, { route: async () => { throw new Error('409 machine_cooldown'); } }).browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.deepEqual(routeCapacity, { kind: 'deferred', reason: 'machine-cooldown', retryAfterMs: 600000 });

  const routeGeneric = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => createFakeBrowser(page, { route: async () => { throw new Error('route unsupported'); } }).browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.deepEqual(routeGeneric, { kind: 'incomplete', reason: 'route-guard-unavailable' });

  const newPageCapacity = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => createFakeBrowser(page, { newPage: async () => { throw new Error('503 waking'); } }).browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.deepEqual(newPageCapacity, { kind: 'deferred', reason: 'machine-waking', retryAfterMs: 120000 });

  const newPageGeneric = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => createFakeBrowser(page, { newPage: async () => { throw new Error('target crashed'); } }).browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.deepEqual(newPageGeneric, { kind: 'incomplete', reason: 'setup-failed' });

  const newContextCapacity = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => createFakeBrowser(page, {
      contexts: () => [],
      newContext: async () => { throw new Error('429 Too Many Requests'); },
    }).browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.deepEqual(newContextCapacity, { kind: 'deferred', reason: 'remote-queue-full', retryAfterMs: 120000 });

  const newContextGeneric = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => createFakeBrowser(page, {
      contexts: () => [],
      newContext: async () => { throw new Error('context creation failed'); },
    }).browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.deepEqual(newContextGeneric, { kind: 'incomplete', reason: 'setup-failed' });
});

test('clean remote inspection completes with truthful interactive evidence', async () => {
  const clean = await runTier();
  assert.deepEqual(clean.outcome, {
    kind: 'complete-no-match',
    finalUrl: 'https://creator.example/community',
    interactiveEvidence: false,
  });

  const communityLink = await runTier({ hrefs: ['https://creator.example/community'] });
  assert.equal(communityLink.outcome.kind, 'complete-no-match');
  assert.equal((communityLink.outcome as { interactiveEvidence: boolean }).interactiveEvidence, true);

  let clicks = 0;
  const matchedClickable = await runTier({
    probe: { matchingCount: 1, clickableCount: 1, targets: [{ x: 15, y: 25 }] },
    click: async () => { clicks++; },
  });
  assert.equal(clicks, 1);
  assert.deepEqual(matchedClickable.outcome, {
    kind: 'complete-no-match',
    finalUrl: 'https://creator.example/community',
    interactiveEvidence: true,
  });
});

test('unexamined or malformed controls fail closed instead of certifying absence', async () => {
  const cases: Array<[unknown, string]> = [
    [{ matchingCount: 2, clickableCount: 1, targets: [{ x: 10, y: 10 }] }, 'controls-unexamined'],
    [{ matchingCount: 4, clickableCount: 4, targets: [{ x: 10, y: 10 }, { x: 20, y: 20 }, { x: 30, y: 30 }] }, 'controls-unexamined'],
    [{ matchingCount: 2, clickableCount: 2, targets: [{ x: 10, y: 10 }] }, 'controls-unexamined'],
    [{ matchingCount: 'bad', clickableCount: 0, targets: [] }, 'interaction-probe-failed'],
    [null, 'interaction-probe-failed'],
  ];
  for (const [probe, reason] of cases) {
    const { outcome } = await runTier({ probe });
    assert.deepEqual(outcome, { kind: 'incomplete', reason, finalUrl: 'https://creator.example/community' }, JSON.stringify(probe));
  }

  const probeThrows = await runTier({ probe: () => { throw new Error('evaluate failed'); } });
  assert.deepEqual(probeThrows.outcome, {
    kind: 'incomplete',
    reason: 'interaction-probe-failed',
    finalUrl: 'https://creator.example/community',
  });
});

test('interaction, popup, extraction, navigation, and title failures are incomplete', async () => {
  const scrollFailed = await runTier({ scroll: () => { throw new Error('scroll failed'); } });
  assert.equal(scrollFailed.outcome.kind, 'incomplete');
  assert.equal((scrollFailed.outcome as { reason: string }).reason, 'scroll-failed');

  const clickFailed = await runTier({
    probe: { matchingCount: 1, clickableCount: 1, targets: [{ x: 10, y: 10 }] },
    click: async () => { throw new Error('click intercepted'); },
  });
  assert.equal(clickFailed.outcome.kind, 'incomplete');
  assert.equal((clickFailed.outcome as { reason: string }).reason, 'interaction-failed');

  const popup = createFakePopup({ content: async () => { throw new Error('popup content failed'); } });
  const popupFailed = await runTier({
    probe: { matchingCount: 1, clickableCount: 1, targets: [{ x: 10, y: 10 }] },
    emitPopupOnClick: true,
    popup,
  });
  assert.equal(popupFailed.outcome.kind, 'incomplete');
  assert.equal((popupFailed.outcome as { reason: string }).reason, 'popup-extraction-failed');
  assert.equal(popup.closed(), 1);

  const titleFailed = await runTier({ title: async () => { throw new Error('title failure'); } });
  assert.equal(titleFailed.outcome.kind, 'incomplete');
  assert.equal((titleFailed.outcome as { reason: string }).reason, 'extract-failed');

  const gotoTimeout = await runTier({ goto: async () => { throw new Error('page.goto: Timeout 45000ms exceeded'); } });
  assert.deepEqual(gotoTimeout.outcome, { kind: 'incomplete', reason: 'goto-timeout' });

  const gotoFailed = await runTier({ goto: async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); } });
  assert.deepEqual(gotoFailed.outcome, { kind: 'incomplete', reason: 'goto-failed' });

  let contentCalls = 0;
  const extractFailed = await runTier({
    html: async () => {
      contentCalls++;
      if (contentCalls === 1) return '<html><body>first snapshot</body></html>';
      throw new Error('final extraction failed');
    },
  });
  assert.deepEqual(extractFailed.outcome, {
    kind: 'incomplete',
    reason: 'extract-failed',
    finalUrl: 'https://creator.example/community',
  });

  const settleTimeout = await runTier({
    waitForTimeout: async () => { throw new Error('REMOTE_PAGE_TIMEOUT'); },
  });
  assert.equal(settleTimeout.outcome.kind, 'incomplete');
  assert.equal((settleTimeout.outcome as { reason: string }).reason, 'page-timeout');
});

test('bot wall and truncated snapshots stay incomplete', async () => {
  const botWall = await runTier({ title: async () => 'Just a moment...' });
  assert.equal(botWall.outcome.kind, 'bot-wall');

  const truncated = await runTier({ html: 'x'.repeat(8 * 1024 * 1024 + 1) });
  assert.equal(truncated.outcome.kind, 'incomplete');
  assert.equal((truncated.outcome as { reason: string }).reason, 'truncated');
});

test('pre-click snapshot survives a later extraction failure when it already contains an invite', async () => {
  let contentCalls = 0;
  const { outcome } = await runTier({
    html: async () => {
      contentCalls++;
      if (contentCalls === 1) return '<html><body><a href="https://discord.gg/AbCdEf">Join</a></body></html>';
      throw new Error('final extraction failed');
    },
  });
  assert.equal(outcome.kind, 'hit');
  assert.equal((outcome as { finalUrl: string }).finalUrl, 'https://creator.example/community');
});

test('popup content containing an invite is recovered and popup close is bounded', async () => {
  const popupHit = createFakePopup({
    content: async () => '<html><body><a href="https://discord.gg/PopUp1">Join</a></body></html>',
  });
  const hit = await runTier({
    probe: { matchingCount: 1, clickableCount: 1, targets: [{ x: 10, y: 10 }] },
    emitPopupOnClick: true,
    popup: popupHit,
  });
  assert.equal(hit.outcome.kind, 'hit');
  assert.equal(popupHit.closed(), 1);

  const stalledPopup = createFakePopup({ closeBehavior: () => new Promise<void>(() => {}) });
  const startedAt = Date.now();
  const stalled = await runTier({
    probe: { matchingCount: 1, clickableCount: 1, targets: [{ x: 10, y: 10 }] },
    emitPopupOnClick: true,
    popup: stalledPopup,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(stalled.outcome.kind, 'complete-no-match');
  assert.ok(elapsed >= 2800 && elapsed < 5000, `popup close must be bounded near 3s (elapsed=${elapsed}ms)`);
});

test('remote route guard blocks private requests and continues public requests', async () => {
  setRemoteEnv();
  let handler: ((route: {
    request: () => { url: () => string; resourceType: () => string };
    abort: () => Promise<void>;
    continue: () => Promise<void>;
  }) => Promise<void>) | undefined;
  const page = createFakePage().page;
  const context = {
    route: async (_pattern: string, installed: typeof handler) => { handler = installed; },
    newPage: async () => page,
  };
  const browser = {
    contexts: () => [context],
    newContext: async () => context,
    close: async () => {},
  };
  const outcome = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.equal(outcome.kind, 'complete-no-match');
  assert.ok(handler);
  let aborted = 0;
  let continued = 0;
  await handler!({
    request: () => ({ url: () => 'http://127.0.0.1/private', resourceType: () => 'document' }),
    abort: async () => { aborted++; },
    continue: async () => { continued++; },
  });
  await handler!({
    request: () => ({ url: () => 'https://creator.example/community', resourceType: () => 'document' }),
    abort: async () => { aborted++; },
    continue: async () => { continued++; },
  });
  assert.equal(aborted, 1);
  assert.equal(continued, 1);
});

test('capacity classification clamps cooldown hints and maps wake/queue/connect classes', async () => {
  const { classifyRemoteCapacityError } = await import('./remoteBrowserTier');
  assert.deepEqual(classifyRemoteCapacityError('409 machine_cooldown retry after 5 seconds'), { reason: 'machine-cooldown', retryAfterMs: 60000 });
  assert.deepEqual(classifyRemoteCapacityError('409 machine_cooldown retry after 7200 seconds'), { reason: 'machine-cooldown', retryAfterMs: 3600000 });
  assert.deepEqual(classifyRemoteCapacityError('409 machine_cooldown'), { reason: 'machine-cooldown', retryAfterMs: 600000 });
  assert.deepEqual(classifyRemoteCapacityError('503 Sandbox is waking up'), { reason: 'machine-waking', retryAfterMs: 120000 });
  assert.deepEqual(classifyRemoteCapacityError('429 Too Many Requests'), { reason: 'remote-queue-full', retryAfterMs: 120000 });
  assert.deepEqual(classifyRemoteCapacityError('connect ECONNREFUSED 127.0.0.1:3000'), { reason: 'remote-connect-failed', retryAfterMs: 600000 });
  assert.deepEqual(classifyRemoteCapacityError('socket hang up'), { reason: 'remote-connect-failed', retryAfterMs: 600000 });
  assert.equal(classifyRemoteCapacityError('page.goto: net::ERR_NAME_NOT_RESOLVED'), null);
  assert.equal(classifyRemoteCapacityError(''), null);
});

test('route guard aborts heavy non-essential subresources without DNS lookups and preserves scripts, stylesheets, documents, and API requests', async () => {
  setRemoteEnv();
  let handler: ((route: {
    request: () => { url: () => string; resourceType: () => string };
    abort: () => Promise<void>;
    continue: () => Promise<void>;
  }) => Promise<void>) | undefined;
  let dnsCalls = 0;
  const page = createFakePage({
    html: '<html><body><img src="https://cdn.example/banner.png"><a href="https://discord.gg/PaRiTy1">Join</a></body></html>',
  }).page;
  const context = {
    route: async (_pattern: string, installed: typeof handler) => { handler = installed; },
    newPage: async () => page,
  };
  const browser = {
    contexts: () => [context],
    newContext: async () => context,
    close: async () => {},
  };
  const outcome = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => browser,
    resolveHost: async () => { dnsCalls++; return ['93.184.216.1']; },
    resolveHostWithTtl: async () => { dnsCalls++; return { addresses: ['93.184.216.1'], ttlMs: 10_000 }; },
  });
  assert.equal(outcome.kind, 'hit', 'extraction parity preserved when heavy assets are aborted');
  assert.equal((outcome as { candidates: Array<{ nativeInviteCode: string }> }).candidates[0].nativeInviteCode, 'PaRiTy1');
  assert.ok(handler);

  const expectedBlockedTypes = ['image', 'media', 'font', 'texttrack', 'eventsource', 'manifest'];
  assert.deepEqual([...BLOCKED_SUBRESOURCE_TYPES].sort(), [...expectedBlockedTypes].sort());

  const dnsBeforeBlocked = dnsCalls;
  let aborted = 0;
  let continued = 0;
  for (const resourceType of expectedBlockedTypes) {
    await handler!({
      request: () => ({ url: () => `https://cdn.example/asset.${resourceType}`, resourceType: () => resourceType }),
      abort: async () => { aborted++; },
      continue: async () => { continued++; },
    });
  }
  await handler!({
    request: () => ({ url: () => 'file:///etc/passwd', resourceType: () => 'script' }),
    abort: async () => { aborted++; },
    continue: async () => { continued++; },
  });
  assert.equal(aborted, expectedBlockedTypes.length + 1);
  assert.equal(continued, 0);
  assert.equal(dnsCalls, dnsBeforeBlocked, 'blocked subresources and non-HTTP schemes must not trigger DNS lookups');

  const dnsBeforeEssential = dnsCalls;
  for (const resourceType of ['script', 'stylesheet', 'xhr', 'fetch']) {
    await handler!({
      request: () => ({ url: () => `https://static.example/${resourceType}`, resourceType: () => resourceType }),
      abort: async () => { aborted++; },
      continue: async () => { continued++; },
    });
  }
  assert.equal(continued, 4, 'essential scripts, stylesheets, XHR, and fetch must be preserved');
  assert.equal(dnsCalls, dnsBeforeEssential + 1, 'repeated subresources on the same host share one TTL-cached DNS lookup');

  // SVG image requests pass through to normal (uncached) destination assessment so icon-only controls do not collapse.
  const dnsBeforeSvg = dnsCalls;
  await handler!({
    request: () => ({ url: () => 'https://cdn.example/icon.svg?v=2', resourceType: () => 'image' }),
    abort: async () => { aborted++; },
    continue: async () => { continued++; },
  });
  assert.equal(continued, 5, 'SVG image requests must be allowed after destination assessment');
  assert.equal(dnsCalls, dnsBeforeSvg + 1, 'SVG images must use uncached destination assessment');
});

test('subresource DNS cache enforces TTL expiry, caps max TTL, singleflights concurrent lookups, and blocks DNS rebinding', async () => {
  let clock = 1_000;
  let calls = 0;
  let currentIps = ['93.184.216.1'];
  let currentTtl = 60_000; // exceeds MAX_SUBRESOURCE_DNS_CACHE_TTL_MS -> must be capped
  const assess = createSessionSubresourceAssessor({
    now: () => clock,
    resolveHostWithTtl: async () => {
      calls++;
      await delay(5);
      return { addresses: currentIps, ttlMs: currentTtl };
    },
  });

  // Concurrent requests share one in-flight DNS lookup.
  const parallel = await Promise.all([
    assess('https://cdn.example/a.js'),
    assess('https://cdn.example/b.js'),
    assess('https://cdn.example/c.css'),
  ]);
  assert.ok(parallel.every(d => d.allowed));
  assert.equal(calls, 1, 'concurrent lookups for the same host must coalesce');

  // Cached while inside capped max TTL even when upstream returns private IP.
  currentIps = ['127.0.0.1'];
  clock += MAX_SUBRESOURCE_DNS_CACHE_TTL_MS - 1;
  assert.equal((await assess('https://cdn.example/d.js')).allowed, true);
  assert.equal(calls, 1);

  // At capped TTL boundary, cache expires and rebinding is blocked.
  clock += 1;
  const rebound = await assess('https://cdn.example/e.js');
  assert.equal(rebound.allowed, false);
  assert.equal(rebound.reason, 'NON_PUBLIC_RESOLVED_ADDRESS');
  assert.equal(calls, 2);

  // Denied host stays denied for the rest of the session even if DNS flips back.
  currentIps = ['93.184.216.1'];
  clock += 60_000;
  const stillDenied = await assess('https://cdn.example/f.js');
  assert.equal(stillDenied.allowed, false);
  assert.equal(calls, 2);

  // TTL=0 is never cached: immediate rebind is caught on the very next request.
  let zeroTtlIps = ['93.184.216.1'];
  let zeroCalls = 0;
  const assessZero = createSessionSubresourceAssessor({
    now: () => clock,
    resolveHostWithTtl: async () => {
      zeroCalls++;
      return { addresses: zeroTtlIps, ttlMs: 0 };
    },
  });
  assert.equal((await assessZero('https://short.example/1.js')).allowed, true);
  zeroTtlIps = ['169.254.169.254'];
  const zeroRebound = await assessZero('https://short.example/2.js');
  assert.equal(zeroRebound.allowed, false);
  assert.equal(zeroCalls, 2);

  // Authoritative TTL below the 15s cap expires at that exact TTL (not the cap).
  let shortTtlIps = ['93.184.216.1'];
  let shortTtlCalls = 0;
  const assessShortTtl = createSessionSubresourceAssessor({
    now: () => clock,
    resolveHostWithTtl: async () => {
      shortTtlCalls++;
      return { addresses: shortTtlIps, ttlMs: 4_000 };
    },
  });
  assert.equal((await assessShortTtl('https://ttl4s.example/1.js')).allowed, true);
  assert.equal(shortTtlCalls, 1);
  shortTtlIps = ['127.0.0.1'];
  clock += 3_999;
  assert.equal((await assessShortTtl('https://ttl4s.example/2.js')).allowed, true);
  assert.equal(shortTtlCalls, 1);
  clock += 1;
  const shortRebound = await assessShortTtl('https://ttl4s.example/3.js');
  assert.equal(shortRebound.allowed, false);
  assert.equal(shortRebound.reason, 'NON_PUBLIC_RESOLVED_ADDRESS');
  assert.equal(shortTtlCalls, 2);

  // Transient resolution failure is not cached.
  let failNext = true;
  let transientCalls = 0;
  const assessTransient = createSessionSubresourceAssessor({
    now: () => clock,
    resolveHostWithTtl: async () => {
      transientCalls++;
      if (failNext) {
        failNext = false;
        throw new Error('temporary DNS failure');
      }
      return { addresses: ['93.184.216.1'], ttlMs: 5_000 };
    },
  });
  assert.equal((await assessTransient('https://flaky.example/api')).allowed, false);
  assert.equal((await assessTransient('https://flaky.example/api')).allowed, true);
  assert.equal(transientCalls, 2);
});

test('client-side document navigations, sub_frame, and unknown resource types always bypass subresource DNS cache', async () => {
  setRemoteEnv();
  let handler: ((route: {
    request: () => { url: () => string; resourceType: () => string };
    abort: () => Promise<void>;
    continue: () => Promise<void>;
  }) => Promise<void>) | undefined;
  let hostIps = ['93.184.216.1'];
  let docLookups = 0;
  let subLookups = 0;
  let robotsVerdict: 'allow' | 'disallow' | 'budget' = 'allow';
  let robotsCalls = 0;
  const page = createFakePage().page;
  const context = {
    route: async (_pattern: string, installed: typeof handler) => { handler = installed; },
    newPage: async () => page,
  };
  const browser = {
    contexts: () => [context],
    newContext: async () => context,
    close: async () => {},
  };
  await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => browser,
    resolveHost: async () => { docLookups++; return hostIps; },
    resolveHostWithTtl: async () => { subLookups++; return { addresses: hostIps, ttlMs: 15_000 }; },
    robotsAllowed: async () => { robotsCalls++; return robotsVerdict; },
    now: () => 50_000,
  });
  assert.ok(handler);
  let aborted = 0;
  let continued = 0;

  // Populate positive subresource cache for rebind.example.
  await handler!({
    request: () => ({ url: () => 'https://rebind.example/app.js', resourceType: () => 'script' }),
    abort: async () => { aborted++; },
    continue: async () => { continued++; },
  });
  assert.equal(continued, 1);
  assert.equal(subLookups, 1);

  // robotsAllowed still gates document requests (allow then disallow).
  await handler!({
    request: () => ({ url: () => 'https://rebind.example/page', resourceType: () => 'document' }),
    abort: async () => { aborted++; },
    continue: async () => { continued++; },
  });
  assert.equal(robotsCalls, 1);
  assert.equal(continued, 2);
  robotsVerdict = 'disallow';
  await handler!({
    request: () => ({ url: () => 'https://rebind.example/disallowed', resourceType: () => 'document' }),
    abort: async () => { aborted++; },
    continue: async () => { continued++; },
  });
  assert.equal(robotsCalls, 2);
  assert.equal(aborted, 1);
  robotsVerdict = 'allow';

  // Flip DNS to loopback immediately — document, sub_frame, and unknown/empty types must bypass cache and abort.
  hostIps = ['127.0.0.1'];
  const docLookupsBefore = docLookups;
  for (const rt of ['document', 'sub_frame', '']) {
    await handler!({
      request: () => ({ url: () => 'https://rebind.example/target', resourceType: () => rt }),
      abort: async () => { aborted++; },
      continue: async () => { continued++; },
    });
  }
  assert.equal(aborted, 4, 'document, sub_frame, and unknown resource types must abort on rebind even while subresource cache is warm');
  assert.equal(docLookups, docLookupsBefore + 3, 'all three must perform fresh DNS lookups');
});

test('resolveDnsWithTtl preserves private IPs on partial failure, fails closed on fallback error/empty, disables caching on CNAME, skips fallback on clean ENODATA/ENOTFOUND, and normalizes TTLs', async () => {
  const errTimeout = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  const errNoData = Object.assign(new Error('nodata'), { code: 'ENODATA' });
  const errNotFound = Object.assign(new Error('notfound'), { code: 'ENOTFOUND' });
  const noCname = async () => { throw errNoData; };

  // Private IPv4 already observed + IPv6 unexpected error -> preserve private IP immediately with ttlMs=0.
  let fallbackCalled = false;
  const privatePartial = await resolveDnsWithTtl('evil.example', {
    resolveV4: async () => [{ address: '127.0.0.1', ttl: 300 }],
    resolveV6: async () => { throw errTimeout; },
    resolveCnameRecords: noCname,
    fallbackResolve: async () => { fallbackCalled = true; return ['93.184.216.1']; },
  });
  assert.deepEqual(privatePartial, { addresses: ['127.0.0.1'], ttlMs: 0 });
  assert.equal(fallbackCalled, false);

  // Public IPv4 + IPv6 unexpected error + fallback fails -> fail closed (reject).
  await assert.rejects(() => resolveDnsWithTtl('flaky.example', {
    resolveV4: async () => [{ address: '93.184.216.1', ttl: 60 }],
    resolveV6: async () => { throw errTimeout; },
    resolveCnameRecords: noCname,
    fallbackResolve: async () => { throw errTimeout; },
  }));

  // Public IPv4 + IPv6 unexpected error + fallback returns [] -> fail closed with empty addresses.
  const emptyFallback = await resolveDnsWithTtl('empty-fallback.example', {
    resolveV4: async () => [{ address: '93.184.216.1', ttl: 60 }],
    resolveV6: async () => { throw errTimeout; },
    resolveCnameRecords: noCname,
    fallbackResolve: async () => [],
  });
  assert.deepEqual(emptyFallback, { addresses: [], ttlMs: 0 });

  // Clean ENODATA/ENOTFOUND on both A and AAAA -> returns [] without calling fallbackResolve.
  let nxFallbackCalled = false;
  const nx = await resolveDnsWithTtl('nonexistent.example', {
    resolveV4: async () => { throw errNotFound; },
    resolveV6: async () => { throw errNoData; },
    resolveCnameRecords: noCname,
    fallbackResolve: async () => { nxFallbackCalled = true; return ['93.184.216.1']; },
  });
  assert.deepEqual(nx, { addresses: [], ttlMs: 0 });
  assert.equal(nxFallbackCalled, false);

  // Public IPv4 + IPv6 ENODATA (no CNAME) -> uses minimum positive TTL.
  const ok = await resolveDnsWithTtl('cdn.example', {
    resolveV4: async () => [{ address: '93.184.216.1', ttl: 12 }, { address: '93.184.216.2', ttl: 5 }],
    resolveV6: async () => { throw errNoData; },
    resolveCnameRecords: noCname,
    fallbackResolve: async () => { throw new Error('must not call fallback'); },
  });
  assert.deepEqual(ok, { addresses: ['93.184.216.1', '93.184.216.2'], ttlMs: 5000 });

  // CNAME-backed host -> disables positive caching (ttlMs=0) since final A/AAAA TTL ignores CNAME TTL.
  const cnameHost = await resolveDnsWithTtl('alias.example', {
    resolveV4: async () => [{ address: '93.184.216.1', ttl: 300 }],
    resolveV6: async () => { throw errNoData; },
    resolveCnameRecords: async () => ['target.example.com'],
  });
  assert.deepEqual(cnameHost, { addresses: ['93.184.216.1'], ttlMs: 0 });

  // Unexpected CNAME lookup error -> disables positive caching (ttlMs=0).
  const cnameErr = await resolveDnsWithTtl('cname-err.example', {
    resolveV4: async () => [{ address: '93.184.216.1', ttl: 300 }],
    resolveV6: async () => { throw errNoData; },
    resolveCnameRecords: async () => { throw errTimeout; },
  });
  assert.deepEqual(cnameErr, { addresses: ['93.184.216.1'], ttlMs: 0 });

  // Negative/non-finite TTL normalizes to 0.
  const badTtl = await resolveDnsWithTtl('weird.example', {
    resolveV4: async () => [{ address: '93.184.216.1', ttl: -5 }],
    resolveV6: async () => { throw errNoData; },
    resolveCnameRecords: noCname,
  });
  assert.equal(badTtl.ttlMs, 0);
});

test('subresource cache normalizes denied hostnames, anchors TTL to query start, and never caches TTL-less resolveHost', async () => {
  let clock = 10_000;
  let calls = 0;
  const assessDenied = createSessionSubresourceAssessor({
    now: () => clock,
    resolveHostWithTtl: async () => {
      calls++;
      return { addresses: ['10.0.0.5'], ttlMs: 10_000 };
    },
  });
  assert.equal((await assessDenied('https://INTERNAL.Example./a.js')).allowed, false);
  assert.equal((await assessDenied('https://internal.example/b.js')).allowed, false);
  assert.equal(calls, 1, 'uppercase and trailing-dot hostnames share the deniedHosts entry');

  // TTL anchored to query start: a lookup taking 2s with ttlMs=2000 expires immediately (never cached).
  let slowCalls = 0;
  const assessSlow = createSessionSubresourceAssessor({
    now: () => clock,
    resolveHostWithTtl: async () => {
      slowCalls++;
      clock += 2_000;
      return { addresses: ['93.184.216.1'], ttlMs: 2_000 };
    },
  });
  assert.equal((await assessSlow('https://slow.example/1.js')).allowed, true);
  assert.equal((await assessSlow('https://slow.example/2.js')).allowed, true);
  assert.equal(slowCalls, 2);

  // TTL-less resolveHost must NOT cache across requests even when maxTtlMs is set.
  let plainCalls = 0;
  const assessPlain = createSessionSubresourceAssessor({
    now: () => clock,
    maxTtlMs: 10_000,
    resolveHost: async () => { plainCalls++; return ['93.184.216.1']; },
  });
  assert.equal((await assessPlain('https://plain.example/1.js')).allowed, true);
  assert.equal((await assessPlain('https://plain.example/2.js')).allowed, true);
  assert.equal(plainCalls, 2);
});

test('routeWebSocket is registered before page creation and closes sockets without connecting to origin', async () => {
  setRemoteEnv();
  const order: string[] = [];
  let wsHandler: ((ws: { close: () => Promise<unknown>; connectToServer?: () => void }) => Promise<void> | void) | undefined;
  const page = createFakePage().page;
  const context = {
    route: async () => { order.push('route'); },
    routeWebSocket: async (pattern: RegExp, handler: typeof wsHandler) => {
      assert.ok(pattern.test('wss://stream.example/ws'));
      order.push('routeWebSocket');
      wsHandler = handler;
    },
    newPage: async () => { order.push('newPage'); return page; },
  };
  const browser = {
    contexts: () => [context],
    newContext: async () => context,
    close: async () => {},
  };
  const outcome = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.equal(outcome.kind, 'complete-no-match');
  assert.deepEqual(order, ['route', 'routeWebSocket', 'newPage']);
  assert.ok(wsHandler);

  let closed = 0;
  let connected = 0;
  await wsHandler!({
    close: async () => { closed++; },
    connectToServer: () => { connected++; },
  });
  assert.equal(closed, 1);
  assert.equal(connected, 0);
});

test('CDP Network.setBlockedURLs runs before goto, excludes svg/js/css, detaches cleanly, and fails open to route guard', async () => {
  setRemoteEnv();
  const expectedBlockedPatterns = [
    '*://*:*/*.png', '*://*:*/*.jpg', '*://*:*/*.jpeg', '*://*:*/*.gif',
    '*://*:*/*.webp', '*://*:*/*.avif', '*://*:*/*.bmp', '*://*:*/*.ico',
    '*://*:*/*.mp4', '*://*:*/*.webm', '*://*:*/*.mov', '*://*:*/*.avi',
    '*://*:*/*.mp3', '*://*:*/*.wav', '*://*:*/*.ogg', '*://*:*/*.m4a',
    '*://*:*/*.woff', '*://*:*/*.woff2', '*://*:*/*.ttf', '*://*:*/*.otf',
    '*://*:*/*.eot',
  ];
  assert.deepEqual(BLOCKED_ASSET_URL_PATTERNS, expectedBlockedPatterns);
  assert.ok(BLOCKED_ASSET_URL_PATTERNS.every(p => !/\.(svg|js|css|html|json)\b/i.test(p)), 'must not block svg/js/css/html/json');

  const events: string[] = [];
  const page = createFakePage({ goto: async () => { events.push('goto'); return { status: () => 200 }; } }).page;
  const context = {
    route: async () => { events.push('route'); },
    newPage: async () => { events.push('newPage'); return page; },
    newCDPSession: async () => {
      events.push('newCDPSession');
      return {
        send: async (method: string, params?: Record<string, unknown>) => {
          events.push(`send:${method}`);
          if (method === 'Network.setBlockedURLs') {
            assert.deepEqual(
              params?.urlPatterns,
              expectedBlockedPatterns.map(urlPattern => ({ urlPattern, block: true })),
            );
          }
        },
        detach: async () => { events.push('detach'); },
      };
    },
  };
  const browser = {
    contexts: () => [context],
    newContext: async () => context,
    close: async () => {},
  };
  const ok = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => browser,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.equal(ok.kind, 'complete-no-match');
  assert.deepEqual(events, ['route', 'newPage', 'newCDPSession', 'send:Network.enable', 'send:Network.setBlockedURLs', 'goto', 'detach']);

  // Graceful fallback when CDP session creation fails: route guard must remain active.
  let fallbackHandler: ((route: {
    request: () => { url: () => string; resourceType: () => string };
    abort: () => Promise<void>;
    continue: () => Promise<void>;
  }) => Promise<void>) | undefined;
  const fallbackContext = {
    route: async (_pattern: string, installed: typeof fallbackHandler) => { fallbackHandler = installed; },
    newPage: async () => page,
    newCDPSession: async () => { throw new Error('cdp unsupported'); },
  };
  const fallbackOutcome = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => ({ contexts: () => [fallbackContext], newContext: async () => fallbackContext, close: async () => {} }),
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.equal(fallbackOutcome.kind, 'complete-no-match');
  assert.ok(fallbackHandler);
  let privateAborted = 0;
  let privateContinued = 0;
  await fallbackHandler!({
    request: () => ({ url: () => 'http://127.0.0.1/secret', resourceType: () => 'fetch' }),
    abort: async () => { privateAborted++; },
    continue: async () => { privateContinued++; },
  });
  assert.equal(privateAborted, 1, 'route guard must still abort private requests after CDP setup fails');
  assert.equal(privateContinued, 0);

  // Stalled detach() after CDP setup failure must be bounded (not hang cleanup).
  let detachCalls = 0;
  let detachTimer: ReturnType<typeof setTimeout> | undefined;
  const stalledContext = {
    route: async () => {},
    newPage: async () => page,
    newCDPSession: async () => ({
      send: async () => { throw new Error('Network.enable failed'); },
      detach: () => {
        detachCalls++;
        return new Promise<void>((resolve) => {
          detachTimer = setTimeout(resolve, 10_000);
          detachTimer.unref?.();
        });
      },
    }),
  };
  const startedAt = Date.now();
  const stalledOutcome = await attemptRemoteBrowserTier('https://creator.example/community', {
    connectOverCDP: async () => ({ contexts: () => [stalledContext], newContext: async () => stalledContext, close: async () => {} }),
    resolveHost: PUBLIC_RESOLVER,
  });
  if (detachTimer) clearTimeout(detachTimer);
  assert.equal(stalledOutcome.kind, 'complete-no-match');
  assert.equal(detachCalls, 1, 'detach must run only once (not retried in finally after setup catch)');
  assert.ok(Date.now() - startedAt < 5_000, 'setup-failure detach must be bounded');
});

