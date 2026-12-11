import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessQwenSufficiency,
  buildQwenSystemPrompt,
  contentTypeOf,
  languageGroupOf,
  parseQwenOutput,
  qwenCpuGate,
  routeQwenDecision,
  type QwenEvidenceSnapshot,
} from './policy';
import { processQwenClassifyJob } from './worker';
import { runQwenProjectorSweep } from './projector';
import { buildQwenDirectClassification } from './directClassification';

const rich: QwenEvidenceSnapshot = {
  channelName: 'Desk',
  description: 'x'.repeat(400),
  titles: ['t1', 't2', 't3', 't4', 't5', 't6'],
  descriptions: ['d1'],
  languages: ['en'],
};

test('sufficiency tiers from stored evidence counts', () => {
  assert.equal(assessQwenSufficiency(rich).tier, 'rich');
  assert.equal(assessQwenSufficiency({ titles: ['a', 'b', 'c'], descriptions: [] }).tier, 'medium');
  const sparse = assessQwenSufficiency({ titles: ['only'], descriptions: [] });
  assert.equal(sparse.tier, 'sparse');
  assert.equal(sparse.sufficient, false);
});

test('language group and content type derivation', () => {
  assert.equal(languageGroupOf(['en-US']), 'en');
  assert.equal(languageGroupOf(['en', 'es']), 'mixed');
  assert.equal(languageGroupOf([]), 'unknown');
  assert.equal(contentTypeOf('MARKET_NEWS'), 'analysis_commentary');
  assert.equal(contentTypeOf('PERSONAL_FINANCE'), 'personal_finance');
});

test('prompt forbids quality judgments and requires topic-only focus', () => {
  const prompt = buildQwenSystemPrompt();
  assert.match(prompt, /never quality/i);
  assert.match(prompt, /ANY language/i);
  assert.match(prompt, /UNCERTAIN/);
});

test('parseQwenOutput reads the structured contract and rejects garbage', () => {
  const parsed = parseQwenOutput('{"status":"TRADING_CONFIRMED","primaryFocus":"TRADING_EDUCATION","financeSignals":["futures"],"counterSignals":[],"citedRefs":[0,1],"confidence":95}');
  assert.equal(parsed?.status, 'TRADING_CONFIRMED');
  assert.deepEqual(parsed?.financeSignals, ['futures']);
  assert.equal(parseQwenOutput('not json'), null);
});

test('routing: validated strata confirm directly, others go to cloud', () => {
  const matrix = { 'en|rich|education': { tcPrecision: 0.97, tcSample: 120, ntPrecision: 0.96, ntSample: 80 } };
  const sufficiency = assessQwenSufficiency(rich);
  const tc = routeQwenDecision({
    parsed: { status: 'TRADING_CONFIRMED', primaryFocus: 'TRADING_EDUCATION', financeSignals: ['futures'], counterSignals: [], citedRefs: [0] },
    sufficiency, languageGroup: 'en', matrix,
  });
  assert.equal(tc.action, 'DIRECT_TRADING');
  const nt = routeQwenDecision({
    parsed: { status: 'NON_TRADING', primaryFocus: 'UNRELATED', financeSignals: [], counterSignals: ['minecraft gameplay'], citedRefs: [0] },
    sufficiency, languageGroup: 'en', matrix: { 'en|rich|unrelated': { ntPrecision: 0.98, ntSample: 60 } },
  });
  assert.equal(nt.action, 'DIRECT_NON_TRADING');
  const unvalidated = routeQwenDecision({
    parsed: { status: 'TRADING_CONFIRMED', primaryFocus: 'MARKET_NEWS', financeSignals: ['stocks'], counterSignals: [], citedRefs: [0] },
    sufficiency, languageGroup: 'ar', matrix,
  });
  assert.equal(unvalidated.action, 'CLOUD');
  const conflictingNt = routeQwenDecision({
    parsed: { status: 'NON_TRADING', primaryFocus: 'UNRELATED', financeSignals: ['futures'], counterSignals: [], citedRefs: [0] },
    sufficiency, languageGroup: 'en', matrix: { 'en|rich|unrelated': { ntPrecision: 1, ntSample: 100 } },
  });
  assert.equal(conflictingNt.action, 'CLOUD');
});

test('routing: sparse evidence always routes to cloud', () => {
  const route = routeQwenDecision({
    parsed: { status: 'TRADING_CONFIRMED', primaryFocus: 'TRADING_EDUCATION', financeSignals: ['futures'], counterSignals: [], citedRefs: [0] },
    sufficiency: assessQwenSufficiency({ titles: ['one'], descriptions: [] }),
    languageGroup: 'en',
    matrix: { 'en|sparse|education': { tcPrecision: 1, tcSample: 500 } },
  });
  assert.equal(route.action, 'CLOUD');
  assert.ok(route.reasons.includes('INSUFFICIENT_EVIDENCE'));
});

test('cpu gate defers under load or discovery backlog', () => {
  assert.equal(qwenCpuGate({ load1: 3, discoveryPending: 10 }).allow, true);
  assert.equal(qwenCpuGate({ load1: 9, discoveryPending: 10 }).allow, false);
  assert.equal(qwenCpuGate({ load1: 3, discoveryPending: 99999 }).allow, false);
});

test('worker records routing without touching production status', async () => {
  const records: any[] = [];
  const result = await processQwenClassifyJob(
    { id: 'job-1', payload: { channelId: 'UC1' }, attempts: 1 } as any,
    {
      loadEvidence: async () => rich,
      classify: async () => ({
        parsed: { status: 'TRADING_CONFIRMED', primaryFocus: 'TRADING_EDUCATION', financeSignals: ['futures'], counterSignals: [], citedRefs: [0], confidence: 95 },
        latencyMs: 1234,
      }),
      record: async (row) => { records.push(row); },
      matrix: {},
    },
  );
  assert.equal(result.action, 'CLOUD');
  assert.equal(records.length, 1);
  assert.equal(records[0].channelId, 'UC1');
  assert.equal(records[0].routeAction, 'CLOUD');
});

test('projector enqueues oldest parked channels through the injected seam', async () => {
  const enqueued: string[] = [];
  const result = await runQwenProjectorSweep({
    force: true,
    limit: 3,
    deps: {
      loadParkedChannels: async () => ['UC-a', 'UC-b'],
      enqueue: async (channelId) => { enqueued.push(channelId); return `job-${channelId}`; },
    },
  });
  assert.equal(result.enqueued, 2);
  assert.deepEqual(enqueued, ['UC-a', 'UC-b']);
});

test('direct classification builder emits governed decision without cloud', () => {
  const built = buildQwenDirectClassification(
    { channel_name: 'Desk', description: 'futures', country: 'US', video_titles: ['t'] } as any,
    {
      status: 'TRADING_CONFIRMED',
      stratumKey: 'en|rich|education',
      modelVersion: 'qwen3-4b',
      parsed: { status: 'TRADING_CONFIRMED', primaryFocus: 'TRADING_EDUCATION', financeSignals: ['futures'], counterSignals: [], citedRefs: [0], confidence: 95 },
    },
  );
  assert.equal(built.decision.status, 'TRADING_CONFIRMED');
  assert.equal(built.result.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.positiveEvidence[0].source, 'qwen_semantic');
  assert.equal(built.decision.evidenceCollection?.providers?.[0]?.provider, 'qwen_semantic');
});
