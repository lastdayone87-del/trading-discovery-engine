import test from 'node:test';
import assert from 'node:assert/strict';
import { attemptBloodTier, bloodTierConfigFromEnv, resetBloodTierCooldownForTest } from './bloodTier';

const publicResolver = async () => ['93.184.216.1'];
const privateResolver = async () => ['10.0.0.5'];

const ENV_KEYS = [
  'BLOOD_ENABLED',
  'BLOOD_BASE_URL',
  'BLOOD_BROWSER_TOKEN',
  'BLOOD_CONCURRENCY',
  'BLOOD_PAGE_TIMEOUT_MS',
  'BLOOD_CONNECT_TIMEOUT_MS',
  'BLOOD_MIN_HTML_BYTES',
  'BLOOD_SETTLE_MS',
  'BLOOD_EGRESS_PROXY_URL',
];

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) {
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  resetBloodTierCooldownForTest();
  try {
    await fn();
  } finally {
    resetBloodTierCooldownForTest();
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const paddedHtml = (inner: string) =>
  `<!doctype html><html><head><title>Trader Site</title></head><body>${inner}${'<!-- pad -->'.repeat(80)}</body></html>`;

test('bloodTier defaults disabled when BLOOD_ENABLED is unset, false, or base URL missing', async () => {
  await withEnv({ BLOOD_ENABLED: undefined, BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
    assert.equal(bloodTierConfigFromEnv().enabled, false);
    const out = await attemptBloodTier('https://creator.example/', { resolveHost: publicResolver });
    assert.deepEqual(out, { kind: 'incomplete', reason: 'disabled' });
  });
  await withEnv({ BLOOD_ENABLED: 'false', BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
    assert.equal(bloodTierConfigFromEnv().enabled, false);
    const out = await attemptBloodTier('https://creator.example/', { resolveHost: publicResolver });
    assert.deepEqual(out, { kind: 'incomplete', reason: 'disabled' });
  });
  await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: '' }, async () => {
    assert.equal(bloodTierConfigFromEnv().enabled, false);
  });
});

test('bloodTier returns hit with exact-case Discord invite preserved and sends Bearer token', async () => {
  let seenAuth = '';
  let seenProxy = '';
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = init?.headers as Record<string, string>;
    seenAuth = hdrs?.Authorization || '';
    const reqBody = JSON.parse(String(init?.body || '{}'));
    seenProxy = reqBody.proxy || '';
    return jsonResponse({
      url: 'https://creator.example/community',
      status: 200,
      title: 'Trader Community',
      content_type: 'text/html; charset=utf-8',
      content: paddedHtml('<a href="https://discord.gg/s4hmH4BWWD">Join Discord</a><a href="/a">A</a><a href="/b">B</a>'),
      notes: [],
      request_id: 'req-42',
    });
  }) as typeof fetch;

  await withEnv({
    BLOOD_ENABLED: 'true',
    BLOOD_BASE_URL: 'http://blood-browser:9222',
    BLOOD_BROWSER_TOKEN: 'test-token',
    BLOOD_EGRESS_PROXY_URL: 'http://127.0.0.1:18080',
  }, async () => {
    const out = await attemptBloodTier('https://creator.example/', { resolveHost: publicResolver, fetchImpl });
    assert.equal(out.kind, 'hit');
    if (out.kind === 'hit') {
      assert.equal(out.candidates[0]?.nativeInviteCode, 's4hmH4BWWD');
      assert.equal(out.finalUrl, 'https://creator.example/community');
    }
    assert.equal(seenAuth, 'Bearer test-token');
    assert.equal(seenProxy, 'http://127.0.0.1:18080');
  });
});

test('bloodTier falls back on short HTML, challenge/bot-wall, and target HTTP 403/429/500', async () => {
  await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
    const shortRes = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'OK',
        content_type: 'text/html',
        content: '<html><body>hi</body></html>',
      })) as typeof fetch,
    });
    assert.deepEqual(shortRes, { kind: 'incomplete', reason: 'short-html', finalUrl: 'https://creator.example/' });

    const wallRes = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'Just a moment...',
        content_type: 'text/html',
        content: paddedHtml('<p>Checking your browser</p>'),
      })) as typeof fetch,
    });
    assert.deepEqual(wallRes, { kind: 'bot-wall', finalUrl: 'https://creator.example/' });

    const http403 = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 403,
        title: 'Forbidden',
        content_type: 'text/html',
        content: paddedHtml('forbidden'),
      })) as typeof fetch,
    });
    assert.deepEqual(http403, { kind: 'bot-wall', finalUrl: 'https://creator.example/' });

    const http429 = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 429,
        title: 'Too Many Requests',
        content_type: 'text/html',
        content: paddedHtml('rate limited'),
      })) as typeof fetch,
    });
    assert.deepEqual(http429, { kind: 'bot-wall', finalUrl: 'https://creator.example/' });

    const http500 = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 500,
        title: 'Error',
        content_type: 'text/html',
        content: paddedHtml('server error'),
      })) as typeof fetch,
    });
    assert.deepEqual(http500, { kind: 'incomplete', reason: 'http-500', finalUrl: 'https://creator.example/' });
  });
});

test('bloodTier handles SSRF block, service-504, timeout error.code, 503 cooldown, and worker crash cooldown', async () => {
  await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
    const privateOut = await attemptBloodTier('https://internal.example/', {
      resolveHost: privateResolver,
      fetchImpl: (async () => { throw new Error('must not be called'); }) as typeof fetch,
    });
    assert.deepEqual(privateOut, { kind: 'incomplete', reason: 'private-seed-url' });

    const svc504Out = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({ error: { code: 'timeout', message: 'deadline' } }, 504)) as typeof fetch,
    });
    assert.deepEqual(svc504Out, { kind: 'incomplete', reason: 'service-504' });

    const timeoutCodeOut = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({ error: { code: 'timeout', message: 'deadline' } }, 502)) as typeof fetch,
    });
    assert.deepEqual(timeoutCodeOut, { kind: 'incomplete', reason: 'timeout' });

    const svc503Out = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({ error: { code: 'unavailable', message: 'down' } }, 503)) as typeof fetch,
    });
    assert.deepEqual(svc503Out, { kind: 'transient-failure', reason: 'service-503' });

    const cooldown503 = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => { throw new Error('must skip during cooldown'); }) as typeof fetch,
    });
    assert.deepEqual(cooldown503, { kind: 'transient-failure', reason: 'cooldown' });

    resetBloodTierCooldownForTest();
    const crashOut = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({ error: { code: 'worker_crashed', message: 'boom' } }, 502)) as typeof fetch,
    });
    assert.deepEqual(crashOut, { kind: 'transient-failure', reason: 'worker_crashed' });

    const cooldownOut = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => { throw new Error('must skip during cooldown'); }) as typeof fetch,
    });
    assert.deepEqual(cooldownOut, { kind: 'transient-failure', reason: 'cooldown' });
  });
});

test('bloodTier enforces strict deadline after robots and checks robots on redirected finalUrl', async () => {
  await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
    let fetched = false;
    const exhaustedOut = await attemptBloodTier('https://creator.example/', {
      totalTimeoutMs: 50,
      resolveHost: publicResolver,
      robotsAllowed: async () => {
        await new Promise(resolve => setTimeout(resolve, 80));
        return 'allow';
      },
      fetchImpl: (async () => {
        fetched = true;
        throw new Error('must not fetch after deadline');
      }) as typeof fetch,
    });
    assert.equal(fetched, false);
    assert.deepEqual(exhaustedOut, { kind: 'incomplete', reason: 'budget-exhausted' });

    const disallowedRedirect = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      robotsAllowed: async (url) => (url.includes('/private') ? 'disallow' : 'allow'),
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/private',
        status: 200,
        title: 'Private',
        content_type: 'text/html',
        content: paddedHtml('<a href="https://discord.gg/shouldnotaccept">Discord</a><a href="/a">A</a><a href="/b">B</a>'),
      })) as typeof fetch,
    });
    assert.deepEqual(disallowedRedirect, { kind: 'incomplete', reason: 'robots-disallowed', finalUrl: 'https://creator.example/private' });
  });
});

test('bloodTier escalates complete-no-match on thin SPA, community links, and interactive controls', async () => {
  await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
    const spaShell = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'SPA',
        content_type: 'text/html',
        content: paddedHtml('<div id="root"></div>'),
      })) as typeof fetch,
    });
    assert.equal(spaShell.kind, 'complete-no-match');
    if (spaShell.kind === 'complete-no-match') assert.equal(spaShell.interactiveEvidence, true);

    const communityLink = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'Trader Site',
        content_type: 'text/html',
        content: paddedHtml('<a href="/p1">P1</a><a href="/p2">P2</a><a href="/p3">P3</a><a href="/community">Community</a>'),
      })) as typeof fetch,
    });
    assert.equal(communityLink.kind, 'complete-no-match');
    if (communityLink.kind === 'complete-no-match') assert.equal(communityLink.interactiveEvidence, true);

    const buttonControl = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'Trader Site',
        content_type: 'text/html',
        content: paddedHtml('<a href="/p1">P1</a><a href="/p2">P2</a><a href="/p3">P3</a><a href="/p4">P4</a><button>Join Discord</button>'),
      })) as typeof fetch,
    });
    assert.equal(buttonControl.kind, 'complete-no-match');
    if (buttonControl.kind === 'complete-no-match') assert.equal(buttonControl.interactiveEvidence, true);

    const cleanMiss = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'Static Blog',
        content_type: 'text/html',
        content: paddedHtml('<a href="/p1">Post 1</a><a href="/p2">Post 2</a><a href="/p3">Post 3</a><a href="/p4">Post 4</a>'),
      })) as typeof fetch,
    });
    assert.equal(cleanMiss.kind, 'complete-no-match');
    if (cleanMiss.kind === 'complete-no-match') assert.equal(cleanMiss.interactiveEvidence, false);
  });
});

test('bloodTier anchor scanner stays linear on pathological unclosed anchor tags', async () => {
  await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
    const t0 = Date.now();
    const evil = '<a href="x" '.repeat(3000) + '<!-- pad -->'.repeat(20);
    const out = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'Pathological',
        content_type: 'text/html',
        content: evil,
      })) as typeof fetch,
    });
    assert.ok(Date.now() - t0 < 500, 'scanner must complete quickly without ReDoS');
    assert.equal(out.kind, 'complete-no-match');
  });
});

test('bloodTier rejects credentialed URLs, logs origin only, caps HTML size, escalates truncated controls, counts UTF-8 bytes, and preserves DNS block reasons', async () => {
  await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222', BLOOD_MIN_HTML_BYTES: '512' }, async () => {
    // 1. Embedded credentials in seedUrl must be rejected before fetching.
    let fetched = false;
    const credOut = await attemptBloodTier('https://user:secret@creator.example/private/path', {
      resolveHost: publicResolver,
      fetchImpl: (async () => {
        fetched = true;
        throw new Error('must not fetch credentialed URL');
      }) as typeof fetch,
    });
    assert.equal(fetched, false);
    assert.deepEqual(credOut, { kind: 'incomplete', reason: 'credentialed-url' });

    // 1b. Embedded credentials in finalUrl must omit finalUrl so userinfo never leaks to telemetry.
    const credFinalOut = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://user:secret@creator.example/after-redirect',
        status: 200,
        title: 'Redirected',
        content_type: 'text/html',
        content: paddedHtml('<p>ok</p>'),
      })) as typeof fetch,
    });
    assert.deepEqual(credFinalOut, { kind: 'incomplete', reason: 'credentialed-url' });

    // 2. Log sanitizer must emit origin only (no pathname).
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    try {
      await attemptBloodTier('https://creator.example/secret/account/id-123', {
        resolveHost: privateResolver,
      });
    } finally {
      console.log = origLog;
    }
    const logged = logs.find(line => line.includes('blood_tier_attempt')) || '';
    assert.match(logged, /"target":"https:\/\/creator\.example"/);
    assert.doesNotMatch(logged, /secret\/account/);

    // 3. Non-private destination assessment errors keep their reason instead of private-seed-url.
    const dnsOut = await attemptBloodTier('https://creator.example/', {
      resolveHost: async () => { throw new Error('EAI_AGAIN'); },
    });
    assert.equal(dnsOut.kind, 'incomplete');
    if (dnsOut.kind === 'incomplete') assert.notEqual(dnsOut.reason, 'private-seed-url');

    // 4. Oversized rendered HTML (> 8 MiB) returns incomplete oversized-html.
    const oversized = 'x'.repeat(8 * 1024 * 1024 + 1);
    const oversizedOut = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'Huge',
        content_type: 'text/html',
        content: oversized,
      })) as typeof fetch,
    });
    assert.deepEqual(oversizedOut, { kind: 'incomplete', reason: 'oversized-html', finalUrl: 'https://creator.example/' });

    // 5. Over 500 controls without community keywords escalates instead of certifying a clean miss.
    const manyButtons = '<a href="/p1">1</a><a href="/p2">2</a><a href="/p3">3</a>' + '<button>Ok</button>'.repeat(502);
    const truncOut = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'Many Controls',
        content_type: 'text/html',
        content: paddedHtml(manyButtons),
      })) as typeof fetch,
    });
    assert.equal(truncOut.kind, 'complete-no-match');
    if (truncOut.kind === 'complete-no-match') assert.equal(truncOut.interactiveEvidence, true);

    // 6. UTF-8 byte length: 300 2-byte chars = 600 bytes (>= 512), though html.length is only 300.
    const utf8Body = `<html><body><a href="/1">1</a><a href="/2">2</a><a href="/3">3</a><a href="/4">4</a>${'é'.repeat(250)}</body></html>`;
    assert.ok(utf8Body.length < 512 && Buffer.byteLength(utf8Body, 'utf8') >= 512);
    const utf8Out = await attemptBloodTier('https://creator.example/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/',
        status: 200,
        title: 'UTF8',
        content_type: 'text/html',
        content: utf8Body,
      })) as typeof fetch,
    });
    assert.equal(utf8Out.kind, 'complete-no-match');

    // 7. Exhausted deadline after redirected finalUrl robots check must not return a hit.
    let finalRobotsCalled = false;
    const finalRobotsExhausted = await attemptBloodTier('https://creator.example/', {
      totalTimeoutMs: 250,
      resolveHost: publicResolver,
      robotsAllowed: async (url) => {
        if (url.includes('/redirected')) {
          finalRobotsCalled = true;
          await new Promise(r => setTimeout(r, 320));
        }
        return 'allow';
      },
      fetchImpl: (async () => jsonResponse({
        url: 'https://creator.example/redirected',
        status: 200,
        title: 'Redirected',
        content_type: 'text/html',
        content: paddedHtml('<a href="https://discord.gg/lateHit">Join</a>'),
      })) as typeof fetch,
    });
    assert.equal(finalRobotsCalled, true, 'test must reach the redirected finalUrl robots check');
    assert.deepEqual(finalRobotsExhausted, { kind: 'incomplete', reason: 'budget-exhausted', finalUrl: 'https://creator.example/redirected' });
  });
});

test('bloodTier withEnv isolates BLOOD_SETTLE_MS', async () => {
  const prev = process.env.BLOOD_SETTLE_MS;
  process.env.BLOOD_SETTLE_MS = '9999';
  try {
    await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
      assert.equal(bloodTierConfigFromEnv().settleMs, 1500);
    });
    await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222', BLOOD_SETTLE_MS: '0' }, async () => {
      assert.equal(bloodTierConfigFromEnv().settleMs, 1);
    });
    await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222', BLOOD_SETTLE_MS: '-5' }, async () => {
      assert.equal(bloodTierConfigFromEnv().settleMs, 1);
    });
    assert.equal(process.env.BLOOD_SETTLE_MS, '9999');
  } finally {
    if (prev === undefined) delete process.env.BLOOD_SETTLE_MS;
    else process.env.BLOOD_SETTLE_MS = prev;
  }
});

test('bloodTier treats static TradingView /x/<id> chart snapshots as clean misses without weakening global threshold', async () => {
  const tvSnapshotHtml = (extra = '', ogImg = 'https://s3.tradingview.com/snapshots/y/yKAQBisD.png', title = 'COINBASE:LTCUSD Chart Image by Critique-al-Thinker — TradingView') =>
    `<!doctype html><html><head><title>${title}</title><meta property="og:image" content="${ogImg}"></head><body><a href="/"></a><button>Copy link</button><button>Launch chart</button>${extra}${'<!-- pad -->'.repeat(80)}</body></html>`;

  await withEnv({ BLOOD_ENABLED: 'true', BLOOD_BASE_URL: 'http://blood-browser:9222' }, async () => {
    // 1. Legitimate static /x/<id> snapshot with 1 anchor does not escalate.
    const validSnap = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'COINBASE:LTCUSD Chart Image by Critique-al-Thinker — TradingView',
        content_type: 'text/html; charset=utf-8',
        content: tvSnapshotHtml(),
      })) as typeof fetch,
    });
    assert.equal(validSnap.kind, 'complete-no-match');
    if (validSnap.kind === 'complete-no-match') assert.equal(validSnap.interactiveEvidence, false);

    // 2. Same /x/<id> path with a community button or link still escalates.
    const withCommunityBtn = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'COINBASE:LTCUSD Chart Image — TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml('<button>Join Discord</button>'),
      })) as typeof fetch,
    });
    assert.equal(withCommunityBtn.kind, 'complete-no-match');
    if (withCommunityBtn.kind === 'complete-no-match') assert.equal(withCommunityBtn.interactiveEvidence, true);

    // 3. /x/<id> missing matching og:image snapshot metadata (thin SPA shell) still escalates.
    const missingOg = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml('', 'https://s3.tradingview.com/snapshots/z/otherId99.png'),
      })) as typeof fetch,
    });
    assert.equal(missingOg.kind, 'complete-no-match');
    if (missingOg.kind === 'complete-no-match') assert.equal(missingOg.interactiveEvidence, true);

    // 4. Non-/x/ TradingView path with < 3 anchors still escalates (global threshold unchanged).
    const profileShell = await attemptBloodTier('https://www.tradingview.com/u/SomeTrader/', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/u/SomeTrader/',
        status: 200,
        title: 'SomeTrader — TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml(),
      })) as typeof fetch,
    });
    assert.equal(profileShell.kind, 'complete-no-match');
    if (profileShell.kind === 'complete-no-match') assert.equal(profileShell.interactiveEvidence, true);

    // 5. Lookalike third-party host with /x/<id> still escalates.
    const fakeHost = await attemptBloodTier('https://evil-tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://evil-tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml(),
      })) as typeof fetch,
    });
    assert.equal(fakeHost.kind, 'complete-no-match');
    if (fakeHost.kind === 'complete-no-match') assert.equal(fakeHost.interactiveEvidence, true);

    // 6. Meta tag placed in <body> instead of <head> does not suppress escalation.
    const bodySpoof = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: `<!doctype html><html><head><title>Chart Image — TradingView</title></head><body><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`,
      })) as typeof fetch,
    });
    assert.equal(bodySpoof.kind, 'complete-no-match');
    if (bodySpoof.kind === 'complete-no-match') assert.equal(bodySpoof.interactiveEvidence, true);

    // 7. Omitted </head> with meta placed after <body> must not suppress escalation.
    const omittedHeadClose = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: `<!doctype html><html><head><title>Chart Image — TradingView</title><body><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`,
      })) as typeof fetch,
    });
    assert.equal(omittedHeadClose.kind, 'complete-no-match');
    if (omittedHeadClose.kind === 'complete-no-match') assert.equal(omittedHeadClose.interactiveEvidence, true);

    // 8. Variant </head > closing tag still respects head boundary.
    const variantHeadClose = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: `<!doctype html><html><head><title>Chart Image — TradingView</title></head ><body><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`,
      })) as typeof fetch,
    });
    assert.equal(variantHeadClose.kind, 'complete-no-match');
    if (variantHeadClose.kind === 'complete-no-match') assert.equal(variantHeadClose.interactiveEvidence, true);

    // 9. Non-200 HTTP status (201, 302) must still escalate (qgp).
    for (const status of [201, 302]) {
      const non200 = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
        resolveHost: publicResolver,
        fetchImpl: (async () => jsonResponse({
          url: 'https://www.tradingview.com/x/yKAQBisD',
          status,
          title: 'COINBASE:LTCUSD Chart Image by Critique-al-Thinker — TradingView',
          content_type: 'text/html',
          content: tvSnapshotHtml(),
        })) as typeof fetch,
      });
      assert.equal(non200.kind, 'complete-no-match', `status ${status} must return complete-no-match`);
      if (non200.kind === 'complete-no-match') assert.equal(non200.interactiveEvidence, true, `status ${status} must escalate`);
    }

    // 10. Title that does not identify TradingView must still escalate (qgp).
    const nonTvTitle = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Loading...',
        content_type: 'text/html',
        content: tvSnapshotHtml('', 'https://s3.tradingview.com/snapshots/y/yKAQBisD.png', 'Loading...'),
      })) as typeof fetch,
    });
    assert.equal(nonTvTitle.kind, 'complete-no-match');
    if (nonTvTitle.kind === 'complete-no-match') assert.equal(nonTvTitle.interactiveEvidence, true);

    // 11. Spoofed <meta> inside HTML comment in <head> must still escalate (qgx).
    const commentMeta = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: `<!doctype html><html><head><title>Chart Image — TradingView</title><!-- <meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"> --></head><body><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`,
      })) as typeof fetch,
    });
    assert.equal(commentMeta.kind, 'complete-no-match');
    if (commentMeta.kind === 'complete-no-match') assert.equal(commentMeta.interactiveEvidence, true);

    // 12. Spoofed <meta> inside <script> in <head> must still escalate (qgx).
    const scriptMeta = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: `<!doctype html><html><head><title>Chart Image — TradingView</title><script>const x = '<meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png">';</script></head><body><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`,
      })) as typeof fetch,
    });
    assert.equal(scriptMeta.kind, 'complete-no-match');
    if (scriptMeta.kind === 'complete-no-match') assert.equal(scriptMeta.interactiveEvidence, true);

    // 13. Spoofed <meta> inside quoted attribute in <head> must still escalate (qgx).
    const attrMeta = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: `<!doctype html><html><head><title>Chart Image — TradingView</title><link data-raw="<meta property='og:image' content='https://s3.tradingview.com/snapshots/y/yKAQBisD.png'>"></head><body><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`,
      })) as typeof fetch,
    });
    assert.equal(attrMeta.kind, 'complete-no-match');
    if (attrMeta.kind === 'complete-no-match') assert.equal(attrMeta.interactiveEvidence, true);

    // 14. Missing <head> open tag or missing both </head> and <body> must fail closed (qgx).
    for (const [label, html] of [
      ['no-head', `<!doctype html><html><title>Chart Image — TradingView</title><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"><body><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`],
      ['unclosed-head', `<!doctype html><html><head><title>Chart Image — TradingView</title><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"><a href="/"></a>${'<!-- pad -->'.repeat(80)}`],
    ]) {
      const missingBoundary = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
        resolveHost: publicResolver,
        fetchImpl: (async () => jsonResponse({
          url: 'https://www.tradingview.com/x/yKAQBisD',
          status: 200,
          title: 'Chart Image — TradingView',
          content_type: 'text/html',
          content: html,
        })) as typeof fetch,
      });
      assert.equal(missingBoundary.kind, 'complete-no-match', label);
      if (missingBoundary.kind === 'complete-no-match') assert.equal(missingBoundary.interactiveEvidence, true, `${label} must fail closed`);
    }

    // 15. Wrong directory char case and uppercase extension must still escalate (qgy).
    for (const [label, badOg] of [
      ['wrong-dir-case', 'https://s3.tradingview.com/snapshots/Y/yKAQBisD.png'],
      ['uppercase-ext', 'https://s3.tradingview.com/snapshots/y/yKAQBisD.PNG'],
      ['mixed-ext', 'https://s3.tradingview.com/snapshots/y/yKAQBisD.Png'],
    ]) {
      const badCanon = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
        resolveHost: publicResolver,
        fetchImpl: (async () => jsonResponse({
          url: 'https://www.tradingview.com/x/yKAQBisD',
          status: 200,
          title: 'Chart Image — TradingView',
          content_type: 'text/html',
          content: tvSnapshotHtml('', badOg),
        })) as typeof fetch,
      });
      assert.equal(badCanon.kind, 'complete-no-match', label);
      if (badCanon.kind === 'complete-no-match') assert.equal(badCanon.interactiveEvidence, true, `${label} must escalate`);
    }

    // 16. Real TradingView S3 always uses lowercase first-char directory even for uppercase-starting IDs.
    const upperIdLowerDir = await attemptBloodTier('https://www.tradingview.com/x/KY6iF5N9', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/KY6iF5N9',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml('', 'https://s3.tradingview.com/snapshots/k/KY6iF5N9.png'),
      })) as typeof fetch,
    });
    assert.equal(upperIdLowerDir.kind, 'complete-no-match');
    if (upperIdLowerDir.kind === 'complete-no-match') assert.equal(upperIdLowerDir.interactiveEvidence, false);

    const upperIdUpperDir = await attemptBloodTier('https://www.tradingview.com/x/KY6iF5N9', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/KY6iF5N9',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml('', 'https://s3.tradingview.com/snapshots/K/KY6iF5N9.png'),
      })) as typeof fetch,
    });
    assert.equal(upperIdUpperDir.kind, 'complete-no-match');
    if (upperIdUpperDir.kind === 'complete-no-match') assert.equal(upperIdUpperDir.interactiveEvidence, true);

    // 17. HTML5 parse5 "after head" reparenting bypasses: meta after </head>, duplicate <head>, self-closing <head/>.
    for (const [label, html] of [
      ['meta-after-head-close', `<!doctype html><html><head><title>Chart Image — TradingView</title></head><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"><body><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`],
      ['duplicate-head', `<!doctype html><html><head><title>Chart Image — TradingView</title></head><head><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"></head><body><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`],
      ['self-closing-head', `<!doctype html><html><head/><title>Chart Image — TradingView</title><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"><body><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`],
    ]) {
      const reparented = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
        resolveHost: publicResolver,
        fetchImpl: (async () => jsonResponse({
          url: 'https://www.tradingview.com/x/yKAQBisD',
          status: 200,
          title: 'Chart Image — TradingView',
          content_type: 'text/html',
          content: html,
        })) as typeof fetch,
      });
      assert.equal(reparented.kind, 'complete-no-match', label);
      if (reparented.kind === 'complete-no-match') assert.equal(reparented.interactiveEvidence, true, `${label} must escalate`);
    }

    // 18. Empty render (0 anchors) with valid SSR <head> must still escalate.
    const zeroAnchors = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: `<!doctype html><html><head><title>Chart Image — TradingView</title><meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"></head><body><div id="app"></div>${'<!-- pad -->'.repeat(80)}</body></html>`,
      })) as typeof fetch,
    });
    assert.equal(zeroAnchors.kind, 'complete-no-match');
    if (zeroAnchors.kind === 'complete-no-match') assert.equal(zeroAnchors.interactiveEvidence, true);

    // 19. Community link on /x/<id> still escalates even with valid snapshot metadata.
    const communityLinkOnTv = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml('<a href="/community">Community</a>'),
      })) as typeof fetch,
    });
    assert.equal(communityLinkOnTv.kind, 'complete-no-match');
    if (communityLinkOnTv.kind === 'complete-no-match') assert.equal(communityLinkOnTv.interactiveEvidence, true);

    // 20. Non-canonical og:image URLs (query, fragment, dot-segment, encoded char, trailing slash, default port) escalate.
    for (const [label, badOg] of [
      ['query-string', 'https://s3.tradingview.com/snapshots/y/yKAQBisD.png?foo=bar'],
      ['fragment', 'https://s3.tradingview.com/snapshots/y/yKAQBisD.png#frag'],
      ['dot-segment', 'https://s3.tradingview.com/snapshots/x/../y/yKAQBisD.png'],
      ['encoded-char', 'https://s3.tradingview.com/snapshots/y/%79KAQBisD.png'],
      ['trailing-slash', 'https://s3.tradingview.com/snapshots/y/yKAQBisD.png/'],
      ['explicit-port', 'https://s3.tradingview.com:443/snapshots/y/yKAQBisD.png'],
    ]) {
      const badOgRes = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
        resolveHost: publicResolver,
        fetchImpl: (async () => jsonResponse({
          url: 'https://www.tradingview.com/x/yKAQBisD',
          status: 200,
          title: 'Chart Image — TradingView',
          content_type: 'text/html',
          content: tvSnapshotHtml('', badOg),
        })) as typeof fetch,
      });
      assert.equal(badOgRes.kind, 'complete-no-match', label);
      if (badOgRes.kind === 'complete-no-match') assert.equal(badOgRes.interactiveEvidence, true, `${label} must escalate`);
    }

    // 21. name="og:image" (not property="og:image") must still escalate.
    const nameAttrMeta = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: `<!doctype html><html><head><title>Chart Image — TradingView</title><meta name="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"></head><body><a href="/"></a>${'<!-- pad -->'.repeat(80)}</body></html>`,
      })) as typeof fetch,
    });
    assert.equal(nameAttrMeta.kind, 'complete-no-match');
    if (nameAttrMeta.kind === 'complete-no-match') assert.equal(nameAttrMeta.interactiveEvidence, true);

    // 22. DOM <title> missing TradingView (envelope spoof) must still escalate.
    const domTitleMismatch = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml('', 'https://s3.tradingview.com/snapshots/y/yKAQBisD.png', 'Generic Page'),
      })) as typeof fetch,
    });
    assert.equal(domTitleMismatch.kind, 'complete-no-match');
    if (domTitleMismatch.kind === 'complete-no-match') assert.equal(domTitleMismatch.interactiveEvidence, true);

    // 23. Plain HTTP finalUrl must still escalate (HTTPS only).
    const httpOnly = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'http://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: tvSnapshotHtml(),
      })) as typeof fetch,
    });
    assert.equal(httpOnly.kind, 'complete-no-match');
    if (httpOnly.kind === 'complete-no-match') assert.equal(httpOnly.interactiveEvidence, true);

    // 24. Snapshot metadata past the 256 KiB head-parse prefix fails closed.
    const hugeHead = `<!doctype html><html><head><title>Chart Image — TradingView</title>${'<!-- x -->'.repeat(27000)}<meta property="og:image" content="https://s3.tradingview.com/snapshots/y/yKAQBisD.png"></head><body><a href="/"></a></body></html>`;
    assert.ok(hugeHead.length > 256 * 1024, 'fixture must exceed 256 KiB head prefix');
    assert.ok(hugeHead.indexOf('og:image') > 256 * 1024, 'og:image meta must lie beyond 256 KiB prefix');
    const hugeHeadRes = await attemptBloodTier('https://www.tradingview.com/x/yKAQBisD', {
      resolveHost: publicResolver,
      fetchImpl: (async () => jsonResponse({
        url: 'https://www.tradingview.com/x/yKAQBisD',
        status: 200,
        title: 'Chart Image — TradingView',
        content_type: 'text/html',
        content: hugeHead,
      })) as typeof fetch,
    });
    assert.equal(hugeHeadRes.kind, 'complete-no-match');
    if (hugeHeadRes.kind === 'complete-no-match') assert.equal(hugeHeadRes.interactiveEvidence, true);
  });
});

