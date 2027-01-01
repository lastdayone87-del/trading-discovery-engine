import assert from 'node:assert/strict';
import test from 'node:test';
import { callDecision2, resetDecision2Cooldowns } from './decision2';
import { summarizeGeminiErrorBody, redactDiagnosticText } from './decision2ErrorBody';

const noopCapacity = {
  getScopeBlocks: async () => new Map(),
  tryAcquireProbe: async () => null,
  releaseProbe: async () => undefined,
  recordExhausted: async () => Date.now() + 60_000,
  recordSuccess: async () => undefined,
};
const KEY = 'AIzaSyD-FAKEFAKEFAKEFAKEFAKEFAKE12345';

test('summary keeps code, status, field paths and a short message', () => {
  const out = summarizeGeminiErrorBody({
    error: {
      code: 400,
      status: 'INVALID_ARGUMENT',
      message: 'Request contains an invalid argument.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'input', description: 'x'.repeat(500) }] }],
    },
  });
  assert.match(out, /code=400/);
  assert.match(out, /status=INVALID_ARGUMENT/);
  assert.match(out, /fields=input/);
  assert.match(out, /Request contains an invalid argument\./);
  assert.doesNotMatch(out, /xxxx/);
});

test('summary redacts API keys, bearer tokens, headers, emails, URL queries and JWTs', () => {
  const out = summarizeGeminiErrorBody({
    error: {
      code: 400,
      status: 'INVALID_ARGUMENT',
      message: `bad key ${KEY}; Bearer abcdefghijklmnop12345; x-goog-api-key: ${KEY}; contact me@example.com; see https://a.example/p?key=${KEY}&x=1 jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3.SflKxwRJSMeKKF2QT4 ghp_abcdefghijklmnop1234567890`,
    },
  }, { knownSecrets: ['custom-secret-value'] });
  for (const leaked of [KEY, 'abcdefghijklmnop12345', 'me@example.com', 'key=', 'eyJhbGci', 'ghp_abcdef']) {
    assert.ok(!out.includes(leaked), `leaked ${leaked}: ${out}`);
  }
  assert.match(out, /REDACTED/);
});

test('summary redacts the route key even when it has an unrecognised shape', () => {
  assert.equal(redactDiagnosticText('oops custom-secret-value here', ['custom-secret-value']), 'oops [REDACTED_KEY] here');
});

test('summary drops long quoted echoes of request content and is truncated', () => {
  const echoed = 'Channel name: Some Private Creator. Description: ' + 'lorem ipsum dolor '.repeat(10);
  const out = summarizeGeminiErrorBody({ error: { code: 400, message: `Invalid value at 'input' ("${echoed}")` } });
  assert.ok(!out.includes('Private Creator'));
  assert.match(out, /REDACTED_CONTENT/);
  const long = summarizeGeminiErrorBody({ error: { code: 400, message: 'a b '.repeat(500) } }, { maxChars: 120 });
  assert.ok(long.length <= 121);
});

test('summary tolerates non-structured bodies and never returns raw body', () => {
  assert.equal(summarizeGeminiErrorBody({}), '(no structured error body)');
  assert.equal(summarizeGeminiErrorBody(null), '(no structured error body)');
  assert.equal(summarizeGeminiErrorBody('<html>secret</html>'), '(no structured error body)');
  assert.equal(summarizeGeminiErrorBody({ error: 'string' }), '(no structured error body)');
});

test('HTTP 400 logs a redacted body once, without changing routing or ledger outcome', async () => {
  resetDecision2Cooldowns();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  const completions: Array<Record<string, unknown>> = [];
  let fetches = 0;
  try {
    const outcome = await callDecision2({
      text: 'Channel name: Vision Securities',
      channelId: 'UC_test_channel',
      checksum: 'abc123',
      env: { GEMINI_API_KEY: KEY, GEMINI_API_KEY_2: 'AIzaSySecondFAKEFAKEFAKEFAKEFAKE9876' },
      capacity: noopCapacity,
      logger: {
        reserve: async () => 'call-1',
        complete: async input => { completions.push(input); },
      },
      fetchImpl: (async () => {
        fetches += 1;
        return new Response(
          JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: `API key ${KEY} invalid argument` } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    assert.equal(outcome.ok, false);
  } finally {
    console.warn = originalWarn;
    resetDecision2Cooldowns();
  }
  assert.equal(fetches, 1, '400 must still stop route iteration');
  assert.equal(completions.length, 1);
  assert.equal(completions[0].errorCode, 'DECISION2_HTTP_400');
  assert.equal(completions[0].outcome, 'ERROR');
  const line = warnings.find(w => w.includes('Decision 2 HTTP 400'));
  assert.ok(line, 'expected a 400 diagnostic line');
  assert.match(line!, /INVALID_ARGUMENT/);
  assert.match(line!, /UC_test_channel/);
  assert.ok(!line!.includes(KEY));
  assert.ok(!warnings.join('\n').includes(KEY));
});

test('non-400 errors do not emit the 400 diagnostic line', async () => {
  resetDecision2Cooldowns();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    await callDecision2({
      text: 'x',
      channelId: 'UC_test_channel',
      checksum: 'abc',
      env: { GEMINI_API_KEY: KEY },
      capacity: noopCapacity,
      logger: { reserve: async () => 'call-1', complete: async () => {} },
      fetchImpl: (async () => new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 })) as typeof fetch,
    });
  } finally {
    console.warn = originalWarn;
    resetDecision2Cooldowns();
  }
  assert.ok(!warnings.some(w => w.includes('Decision 2 HTTP 400')));
});
