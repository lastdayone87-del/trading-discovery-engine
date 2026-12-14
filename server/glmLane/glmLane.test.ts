import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatGlmChannelLine,
  glmBackoffBaseMs,
  glmBatchSize,
  glmEnabled,
  glmFlushMaxWaitMs,
  glmMaxAttempts,
  parseGlmBatchOutput,
  routeGlmVerdict,
} from './policy.ts';
import { callGlmBatch } from './client.ts';
import { matchGlmResultRow, processGlmBatchJobs, type GlmResultRecord, type LatestGlmResultRow } from './worker.ts';
import { GLM_PROMPT_VERSION } from './policy.ts';
import type { DurableJob } from '../dbCore.ts';

const snapshot = (name: string) => ({
  channelName: name,
  description: 'trading education',
  titles: ['Live NQ futures trading'],
  descriptions: [],
  languages: ['en'],
});

test('GLM routing is T-only: N/U/missing all fall through, never direct NT', () => {
  assert.deepEqual(routeGlmVerdict('T'), { status: 'TRADING_CONFIRMED', routeAction: 'DIRECT_TRADING', reasons: ['GLM_T_VERDICT'] });
  assert.equal(routeGlmVerdict('N').routeAction, 'FALLTHROUGH');
  assert.equal(routeGlmVerdict('N').status, 'NON_TRADING');
  assert.equal(routeGlmVerdict('U').routeAction, 'FALLTHROUGH');
  assert.equal(routeGlmVerdict(null).routeAction, 'FALLTHROUGH');
  assert.equal(routeGlmVerdict(undefined).routeAction, 'FALLTHROUGH');
});

test('batch output parser accepts JSON array and alias labels, ignores junk', () => {
  const parsed = parseGlmBatchOutput('[{"i":0,"l":"T"},{"i":1,"l":"NON_TRADING"},{"i":2,"l":"x"},{"i":3,"l":"U"}]');
  assert.equal(parsed.get(0), 'T');
  assert.equal(parsed.get(1), 'N');
  assert.equal(parsed.has(2), false);
  assert.equal(parsed.get(3), 'U');
  assert.equal(parseGlmBatchOutput('not json').size, 0);
});

test('channel line format truncates exactly like the validated config', () => {
  const line = formatGlmChannelLine(3, {
    channelName: 'x'.repeat(100),
    description: `line1\n${'d'.repeat(500)}`,
    titles: Array.from({ length: 10 }, (_, i) => `t${i}`.repeat(50)),
    descriptions: [],
  });
  const [index, name, description, titles] = line.split('|');
  assert.equal(index, '3');
  assert.equal(name.length, 80);
  assert.ok(!description.includes('\n'));
  assert.ok(description.length <= 400);
  assert.equal(titles.split(' / ').length, 8);
});

test('env clamps: batch <=50, attempts bounded, kill-switch exact', () => {
  assert.equal(glmBatchSize({} as NodeJS.ProcessEnv), 50);
  assert.equal(glmBatchSize({ GLM_BATCH_SIZE: '500' } as NodeJS.ProcessEnv), 50);
  assert.equal(glmBatchSize({ GLM_BATCH_SIZE: '20' } as NodeJS.ProcessEnv), 20);
  assert.equal(glmMaxAttempts({} as NodeJS.ProcessEnv), 4);
  assert.equal(glmMaxAttempts({ GLM_MAX_ATTEMPTS: '99' } as NodeJS.ProcessEnv), 8);
  assert.equal(glmBackoffBaseMs({} as NodeJS.ProcessEnv), 5000);
  assert.equal(glmFlushMaxWaitMs({} as NodeJS.ProcessEnv), 120_000);
  assert.equal(glmEnabled({} as NodeJS.ProcessEnv), false);
  assert.equal(glmEnabled({ GLM_CASCADE_ENABLED: 'true' } as NodeJS.ProcessEnv), true);
});

function fakeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

test('client retries 1305 overload with backoff then succeeds', async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls < 3) return fakeResponse(429, { error: { code: '1305', message: 'overloaded' } });
    return fakeResponse(200, {
      choices: [{ message: { content: '[{"i":0,"l":"T"}]' } }],
      usage: { prompt_tokens: 100, completion_tokens: 9 },
    });
  }) as typeof fetch;
  const result = await callGlmBatch([snapshot('A')], {
    apiKey: 'test-key',
    fetchImpl,
    sleep: async (ms) => { sleeps.push(ms); },
    env: { GLM_BACKOFF_BASE_MS: '100' } as NodeJS.ProcessEnv,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.verdicts.get(0), 'T');
  assert.deepEqual(sleeps, [100, 200]);
  assert.equal(result.failures.length, 2);
  assert.equal(result.failures[0].code, '1305');
});

test('client exhausts retries and fails open (ok=false, no verdicts)', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return fakeResponse(429, { error: { code: '1302', message: 'rate limit' } });
  }) as typeof fetch;
  const result = await callGlmBatch([snapshot('A')], {
    apiKey: 'test-key',
    fetchImpl,
    sleep: async () => undefined,
    env: { GLM_BACKOFF_BASE_MS: '1', GLM_MAX_ATTEMPTS: '3' } as NodeJS.ProcessEnv,
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 3);
  assert.equal(result.verdicts.size, 0);
  assert.match(result.error || '', /1302/);
});

test('client does not retry non-retryable 4xx and disables thinking', async () => {
  let calls = 0;
  let seenBody: any = null;
  const fetchImpl = (async (_url: unknown, init: any) => {
    calls += 1;
    seenBody = JSON.parse(String(init.body));
    return fakeResponse(400, { error: { code: '400', message: 'bad request' } });
  }) as typeof fetch;
  const result = await callGlmBatch([snapshot('A')], {
    apiKey: 'test-key',
    fetchImpl,
    sleep: async () => undefined,
    env: { GLM_BACKOFF_BASE_MS: '1' } as NodeJS.ProcessEnv,
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
  assert.equal(seenBody.thinking?.type, 'disabled');
  assert.equal(seenBody.temperature, 0);
  assert.equal(seenBody.model, 'glm-4.7-flash');
  assert.ok(String(seenBody.messages[0].content).includes('=> U'));
});

test('client with missing API key fails open without any request', async () => {
  let calls = 0;
  const fetchImpl = (async () => { calls += 1; return fakeResponse(200, {}); }) as typeof fetch;
  const result = await callGlmBatch([snapshot('A')], { apiKey: '', fetchImpl, env: {} as NodeJS.ProcessEnv });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'GLM_API_KEY_MISSING');
  assert.equal(calls, 0);
});

function fakeJob(id: string, channelId: string, createdAt: string): DurableJob {
  return {
    id, type: 'GLM_CLASSIFY_CHANNEL', status: 'PROCESSING',
    payload: { channelId }, attempts: 1, max_attempts: 2,
    run_after: createdAt, locked_by: 'test', locked_at: createdAt,
    last_error: null, created_at: createdAt,
  } as DurableJob;
}

test('batch processing records T as DIRECT and N/U as FALLTHROUGH, handoff+complete for all', async () => {
  const jobs = [
    fakeJob('j1', 'UC_T', '2026-12-14T00:00:00Z'),
    fakeJob('j2', 'UC_N', '2026-12-14T00:00:10Z'),
    fakeJob('j3', 'UC_U', '2026-12-14T00:00:20Z'),
  ];
  const records: GlmResultRecord[] = [];
  const handoffs: string[] = [];
  const completed: string[] = [];
  const summary = await processGlmBatchJobs({
    env: { GLM_API_KEY: 'test-key' } as NodeJS.ProcessEnv,
    claimJobs: async () => jobs,
    loadEvidence: async (channelId: string) => snapshot(channelId),
    callGlm: async () => ({
      ok: true,
      verdicts: new Map<number, 'T' | 'N' | 'U'>([[0, 'T'], [1, 'N'], [2, 'U']]),
      attempts: 1, failures: [], latencyMs: 42, promptTokens: 300, completionTokens: 27,
    }),
    record: async (record) => { records.push(record); return record.channelId; },
    handoff: async (channelId) => { handoffs.push(channelId); return 'h1'; },
    complete: async (jobId) => { completed.push(jobId); },
    nowMs: () => Date.parse('2026-12-14T00:01:00Z'),
  });
  assert.equal(summary.claimed, 3);
  assert.equal(summary.directTrading, 1);
  assert.equal(summary.fallthrough, 2);
  assert.equal(records[0].routeAction, 'DIRECT_TRADING');
  assert.equal(records[0].status, 'TRADING_CONFIRMED');
  assert.equal(records[1].routeAction, 'FALLTHROUGH');
  assert.equal(records[1].status, 'NON_TRADING');
  assert.equal(records[2].routeAction, 'FALLTHROUGH');
  assert.equal(records[2].status, 'UNCERTAIN');
  assert.deepEqual(handoffs, ['UC_T', 'UC_N', 'UC_U']);
  assert.deepEqual(completed, ['j1', 'j2', 'j3']);
  assert.equal(summary.oldestWaitMs, 60_000);
});

test('batch processing fails open on exhausted GLM calls: all FALLTHROUGH + handoff + complete', async () => {
  const jobs = [fakeJob('j1', 'UC_A', '2026-12-14T00:00:00Z'), fakeJob('j2', 'UC_B', '2026-12-14T00:00:05Z')];
  const records: GlmResultRecord[] = [];
  const completed: string[] = [];
  const summary = await processGlmBatchJobs({
    env: { GLM_API_KEY: 'test-key' } as NodeJS.ProcessEnv,
    claimJobs: async () => jobs,
    loadEvidence: async (channelId: string) => snapshot(channelId),
    callGlm: async () => ({
      ok: false, verdicts: new Map(), attempts: 4,
      failures: [{ attempt: 0, status: 429, code: '1305', waitMs: 5000 }],
      latencyMs: 4000, error: 'GLM_HTTP_429_1305',
    }),
    record: async (record) => { records.push(record); return record.channelId; },
    handoff: async () => 'h1',
    complete: async (jobId) => { completed.push(jobId); },
    nowMs: () => Date.parse('2026-12-14T00:01:00Z'),
  });
  assert.equal(summary.directTrading, 0);
  assert.equal(summary.fallthrough, 2);
  assert.ok(records.every((record) => record.routeAction === 'FALLTHROUGH'));
  assert.ok(records.every((record) => String(record.failureReason).includes('1305')));
  assert.deepEqual(completed, ['j1', 'j2']);
});

test('GLM row matching requires checksum, prompt, and model version', () => {
  const row: LatestGlmResultRow = {
    status: 'TRADING_CONFIRMED', route_action: 'DIRECT_TRADING',
    evidence_checksum: 'abc123', model_version: 'glm-4.7-flash',
    prompt_version: GLM_PROMPT_VERSION, failure_reason: null,
    created_at: '2026-12-14T00:00:00Z',
  };
  const candidates = [{ evidenceChecksum: 'abc123', promptVersion: GLM_PROMPT_VERSION, matrix: {} }];
  assert.equal(matchGlmResultRow(row, candidates, {} as NodeJS.ProcessEnv), row);
  assert.equal(matchGlmResultRow(row, [{ evidenceChecksum: 'other', promptVersion: GLM_PROMPT_VERSION, matrix: {} }], {} as NodeJS.ProcessEnv), null);
  assert.equal(matchGlmResultRow({ ...row, prompt_version: 'old' }, candidates, {} as NodeJS.ProcessEnv), null);
  assert.equal(matchGlmResultRow({ ...row, model_version: 'glm-other' }, candidates, {} as NodeJS.ProcessEnv), null);
  assert.equal(matchGlmResultRow(null, candidates, {} as NodeJS.ProcessEnv), null);
});
