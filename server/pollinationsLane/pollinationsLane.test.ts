import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatPollinationsChannelLine,
  parseRetryAfterMs,
  pollinationsBatchSize,
  pollinationsEvidenceChecksum,
  pollinationsFallbackEnabled,
} from './policy.ts';
import {
  __resetPollinationsPacingForTests,
  callPollinationsBatch,
} from './client.ts';
import { glmEvidenceChecksum } from '../glmLane/policy.ts';

const snapshot = (name: string) => ({
  channelName: name,
  description: 'trading education and analysis for active traders everywhere',
  titles: ['Live NQ futures trading session breakdown'],
  descriptions: [],
  languages: ['en'],
});

test('kill switch is opt-out; explicit off-words disable', () => {
  assert.equal(pollinationsFallbackEnabled({} as NodeJS.ProcessEnv), true);
  assert.equal(pollinationsFallbackEnabled({ POLLINATIONS_FALLBACK_ENABLED: 'true' } as NodeJS.ProcessEnv), true);
  assert.equal(pollinationsFallbackEnabled({ POLLINATIONS_FALLBACK_ENABLED: 'false' } as NodeJS.ProcessEnv), false);
  assert.equal(pollinationsFallbackEnabled({ POLLINATIONS_FALLBACK_ENABLED: 'off' } as NodeJS.ProcessEnv), false);
  assert.equal(pollinationsFallbackEnabled({ POLLINATIONS_FALLBACK_ENABLED: '0' } as NodeJS.ProcessEnv), false);
});

test('batch size clamps to the 16k-safe compact maximum of 20', () => {
  assert.equal(pollinationsBatchSize({} as NodeJS.ProcessEnv), 20);
  assert.equal(pollinationsBatchSize({ POLLINATIONS_BATCH_SIZE: '50' } as NodeJS.ProcessEnv), 20);
  assert.equal(pollinationsBatchSize({ POLLINATIONS_BATCH_SIZE: '10' } as NodeJS.ProcessEnv), 10);
});

test('compact line truncates bio to 150 and titles to 5x80', () => {
  const line = formatPollinationsChannelLine(2, {
    channelName: 'Chan',
    description: 'd'.repeat(400),
    titles: Array.from({ length: 8 }, () => 't'.repeat(120)),
    descriptions: [],
  });
  const parts = line.split('|');
  assert.equal(parts[0], '2');
  assert.ok(parts[2].length <= 150);
  assert.equal(parts[3].split(' / ').length, 5);
  assert.ok(parts[3].split(' / ').every((title) => title.length <= 80));
});

test('pollinations checksum differs from GLM checksum and binds compact fields', () => {
  const snap = snapshot('Chan');
  // With evidence exceeding compact limits the two formats diverge...
  const longSnap = {
    ...snap,
    description: 'd'.repeat(300),
    titles: ['t'.repeat(100), 'u'.repeat(100), 'v'.repeat(100), 'w'.repeat(100), 'x'.repeat(100), 'y'.repeat(100)],
  };
  assert.notEqual(pollinationsEvidenceChecksum(longSnap), glmEvidenceChecksum(longSnap));
  // ...while short evidence formats identically.
  assert.equal(pollinationsEvidenceChecksum(snap), glmEvidenceChecksum(snap));
  assert.equal(pollinationsEvidenceChecksum(snap), pollinationsEvidenceChecksum({ ...snap }));
  // Title beyond the compact top-5 window does not churn the overflow checksum.
  const five = { ...snap, titles: ['t1', 't2', 't3', 't4', 't5'] };
  const withSixth = { ...five, titles: [...five.titles, 'extra sixth title'] };
  assert.equal(pollinationsEvidenceChecksum(withSixth), pollinationsEvidenceChecksum(five));
});

test('Retry-After parsing: seconds, epochs, dates, garbage, caps', () => {
  const now = 1_700_000_000_000;
  assert.equal(parseRetryAfterMs('34', now), 34_000);
  assert.equal(parseRetryAfterMs('0', now), 0);
  assert.equal(parseRetryAfterMs('999999', now), 300_000);
  assert.equal(parseRetryAfterMs(String(now / 1000 + 30), now), 30_000);
  assert.equal(parseRetryAfterMs(String(now + 30_000), now), 30_000);
  assert.equal(parseRetryAfterMs(new Date(now + 20_000).toUTCString(), now), 20_000);
  assert.equal(parseRetryAfterMs('garbage', now), 45_000);
  assert.equal(parseRetryAfterMs(null, now), 45_000);
  assert.equal(parseRetryAfterMs(undefined, now), 45_000);
});

function fakeResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  } as unknown as Response;
}

test('client paces to 45s after a success and retries 402 via Retry-After', async () => {
  __resetPollinationsPacingForTests();
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const nowMs = () => clock;
  const sleep = async (ms: number) => { sleeps.push(ms); clock += ms; };
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      return fakeResponse(200, {
        model: 'gpt-6-luna-classic',
        choices: [{ message: { content: '[{"i":0,"l":"T"}]' } }],
        usage: { prompt_tokens: 900, completion_tokens: 20 },
      });
    }
    if (calls === 2) {
      return fakeResponse(402, { error: { code: 'FREE_LIMIT' } }, { 'retry-after': '34' });
    }
    return fakeResponse(200, {
      model: 'gpt-6-luna-classic',
      choices: [{ message: { content: '[{"i":0,"l":"U"}]' } }],
    });
  }) as typeof fetch;
  const env = { POLLINATIONS_MIN_INTERVAL_MS: '45000', POLLINATIONS_MAX_ATTEMPTS: '3' } as NodeJS.ProcessEnv;
  const first = await callPollinationsBatch([snapshot('A')], { fetchImpl, sleep, nowMs, env });
  assert.equal(first.ok, true);
  assert.equal(first.modelResp, 'gpt-6-luna-classic');
  const second = await callPollinationsBatch([snapshot('B')], { fetchImpl, sleep, nowMs, env });
  assert.equal(second.ok, true);
  assert.equal(second.verdicts.get(0), 'U');
  assert.ok(sleeps.includes(34_000), `expected Retry-After wait, got ${JSON.stringify(sleeps)}`);
  assert.ok(sleeps.some((ms) => ms >= 40_000 && ms <= 45_000), 'second call paced to the 45s window');
});

test('client surfaces 413 without retrying the same payload', async () => {
  __resetPollinationsPacingForTests();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return fakeResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE' } });
  }) as typeof fetch;
  const result = await callPollinationsBatch([snapshot('A'), snapshot('B')], {
    fetchImpl,
    sleep: async () => undefined,
    env: { POLLINATIONS_MAX_ATTEMPTS: '4' } as NodeJS.ProcessEnv,
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
  assert.equal(result.failures[0].status, 413);
});

test('client retries incomplete parses instead of returning partial success', async () => {
  __resetPollinationsPacingForTests();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls < 3) return fakeResponse(200, { choices: [{ message: { content: '[{"i":0,"l":"T"}]' } }] });
    return fakeResponse(200, { choices: [{ message: { content: '[{"i":0,"l":"T"},{"i":1,"l":"N"}]' } }] });
  }) as typeof fetch;
  const result = await callPollinationsBatch([snapshot('A'), snapshot('B')], {
    fetchImpl,
    sleep: async () => undefined,
    env: { POLLINATIONS_MIN_INTERVAL_MS: '0' } as NodeJS.ProcessEnv,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.verdicts.get(1), 'N');
});

test('client honors an absolute deadline and retains Retry-After across calls', async () => {
  __resetPollinationsPacingForTests();
  let clock = 1_700_000_000_000;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); clock += ms; };
  const nowMs = () => clock;
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false, status: 402,
        headers: { get: (n: string) => (n.toLowerCase() === 'retry-after' ? '120' : null) },
        json: async () => ({ error: { code: 'FREE_LIMIT' } }),
      } as unknown as Response;
    }
    return fakeResponse(200, { model: 'gpt-6-luna-classic', choices: [{ message: { content: '[{"i":0,"l":"T"}]' } }] });
  }) as typeof fetch;
  const env = { POLLINATIONS_MIN_INTERVAL_MS: '45000', POLLINATIONS_MAX_ATTEMPTS: '1' } as NodeJS.ProcessEnv;
  const first = await callPollinationsBatch([snapshot('A')], { fetchImpl, sleep, nowMs, env });
  assert.equal(first.ok, false, 'single attempt exhausted on 402');
  const second = await callPollinationsBatch([snapshot('A')], { fetchImpl, sleep, nowMs, env });
  assert.equal(second.ok, true);
  assert.ok(sleeps.some((ms) => ms >= 119_000), `retained Retry-After must pace the next call, sleeps=${JSON.stringify(sleeps)}`);

  // Deadline already passed: no request is sent at all.
  __resetPollinationsPacingForTests();
  let deadlineCalls = 0;
  const deadlineFetch = (async () => { deadlineCalls += 1; return fakeResponse(200, {}); }) as typeof fetch;
  const pastDeadline = await callPollinationsBatch([snapshot('A')], {
    fetchImpl: deadlineFetch, sleep: async () => undefined, nowMs, env,
    deadlineAtMs: clock - 1,
  });
  assert.equal(pastDeadline.ok, false);
  assert.equal(deadlineCalls, 0);
});
