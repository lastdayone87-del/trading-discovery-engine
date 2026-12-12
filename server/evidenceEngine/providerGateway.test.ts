import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SEMANTIC_ATTEMPT_BUDGET_REASON,
  SEMANTIC_PROVIDER_BUDGET_REASON,
  isSemanticAttemptBudgetError,
  isSemanticGlobalAttemptBudgetError,
  runGeminiRouteFailover,
  semanticGlobalAttemptBudget,
  semanticObservabilityFields,
  semanticRouteAttemptBudget,
} from './providers/GeminiSemanticProvider';
import { runGroqRouteFailover } from './providers/GroqSemanticProvider';
import { executeSemanticChain } from './index';
import { ProviderCallError } from '../providerResilience';
import { evidenceToInput } from '../channelAdmission/deterministic';
import type { AdmissionEvidence } from '../channelAdmission/types';

test('semanticRouteAttemptBudget defaults to 3, clamps, and 0 disables', () => {
  assert.equal(semanticRouteAttemptBudget({} as any), 3);
  assert.equal(semanticRouteAttemptBudget({ SEMANTIC_MAX_ROUTE_ATTEMPTS_PER_PROVIDER: '0' } as any), Number.POSITIVE_INFINITY);
  assert.equal(semanticRouteAttemptBudget({ SEMANTIC_MAX_ROUTE_ATTEMPTS_PER_PROVIDER: '2' } as any), 2);
  assert.equal(semanticRouteAttemptBudget({ SEMANTIC_MAX_ROUTE_ATTEMPTS_PER_PROVIDER: '99' } as any), 12);
  assert.equal(semanticRouteAttemptBudget({ SEMANTIC_MAX_ROUTE_ATTEMPTS_PER_PROVIDER: 'nonsense' } as any), 3);
});

test('gemini failover stops at the attempt budget', async () => {
  const routes = [
    { id: 'gemini-1', key: 'a', orgId: 'org-1' },
    { id: 'gemini-2', key: 'b', orgId: 'org-2' },
    { id: 'gemini-3', key: 'c', orgId: 'org-3' },
    { id: 'gemini-4', key: 'd', orgId: 'org-4' },
  ];
  let calls = 0;
  await assert.rejects(
    runGeminiRouteFailover(routes, async () => {
      calls += 1;
      throw new ProviderCallError('503 unavailable', 'TRANSIENT', true);
    }, { maxAttempts: 2 }),
    (err: unknown) => isSemanticAttemptBudgetError(err),
  );
  assert.equal(calls, 2);
});

test('groq failover stops at the attempt budget', async () => {
  const routes = [
    { id: 'groq-1', key: 'a', orgId: 'slot-1' },
    { id: 'groq-2', key: 'b', orgId: 'slot-2' },
    { id: 'groq-3', key: 'c', orgId: 'slot-3' },
    { id: 'groq-4', key: 'd', orgId: 'slot-4' },
  ];
  let calls = 0;
  await assert.rejects(
    runGroqRouteFailover(routes, async () => {
      calls += 1;
      throw new ProviderCallError('503 unavailable', 'TRANSIENT', true);
    }, { maxAttempts: 2 }),
    (err: unknown) => isSemanticAttemptBudgetError(err),
  );
  assert.equal(calls, 2);
});

test('semantic chain stops after an attempt-budget failure instead of spending the next provider', async () => {
  const budgetError = new ProviderCallError('attempt budget exhausted', 'TRANSIENT', true, {
    providerReasons: [SEMANTIC_ATTEMPT_BUDGET_REASON],
  });
  let secondProviderCalls = 0;
  const first = {
    name: 'gemini_semantic',
    availability: () => ({ availability: 'AVAILABLE' as const }),
    async collectEvidence() { throw budgetError; },
  } as any;
  const second = {
    name: 'groq_semantic',
    availability: () => ({ availability: 'AVAILABLE' as const }),
    async collectEvidence() { secondProviderCalls += 1; return []; },
  } as any;
  const input = { channel_name: 'x', description: 'y' } as any;
  const result = await executeSemanticChain([first, second], input, {} as any);
  assert.equal(secondProviderCalls, 0);
  assert.equal(result.reports.length, 1);
  assert.ok(result.reports[0].reasonCodes.includes(SEMANTIC_ATTEMPT_BUDGET_REASON));
});

test('observability fields carry channelId into requestMetadata without overwriting explicit values', () => {
  const fields = semanticObservabilityFields({ jobId: 'job-1', runId: 'run-1', channelId: 'UC123' });
  assert.equal(fields.jobId, 'job-1');
  assert.equal(fields.requestMetadata?.channelId, 'UC123');
  const explicit = semanticObservabilityFields({ channelId: 'UC-other', requestMetadata: { channelId: 'UC-explicit' } });
  assert.equal(explicit.requestMetadata?.channelId, 'UC-explicit');
});

test('admission evidenceToInput threads job/run attribution', () => {
  const evidence = {
    channelId: 'UC123',
    channelName: 'Example',
    description: 'desc',
    videos: [],
    links: [],
    playlists: [],
  } as unknown as AdmissionEvidence;
  const input = evidenceToInput(evidence, { jobId: 'job-9', runId: 'run-9' });
  assert.equal(input.job_id, 'job-9');
  assert.equal(input.run_id, 'run-9');
  assert.equal(input.channel_id, 'UC123');
  const unattributed = evidenceToInput(evidence);
  assert.equal(unattributed.job_id, undefined);
});

test('semanticGlobalAttemptBudget defaults to 3, clamps to 4, and 0 disables', () => {
  assert.equal(semanticGlobalAttemptBudget({} as any), 3);
  assert.equal(semanticGlobalAttemptBudget({ SEMANTIC_MAX_ATTEMPTS_PER_EVALUATION: '0' } as any), Number.POSITIVE_INFINITY);
  assert.equal(semanticGlobalAttemptBudget({ SEMANTIC_MAX_ATTEMPTS_PER_EVALUATION: '4' } as any), 4);
  assert.equal(semanticGlobalAttemptBudget({ SEMANTIC_MAX_ATTEMPTS_PER_EVALUATION: '99' } as any), 4);
});

test('shared global budget decrements across failovers and stops at zero', async () => {
  const budget = { remaining: 2, limit: 2 };
  const routes = [
    { id: 'gemini-1', key: 'a', orgId: 'org-1' },
    { id: 'gemini-2', key: 'b', orgId: 'org-2' },
    { id: 'gemini-3', key: 'c', orgId: 'org-3' },
  ];
  let calls = 0;
  await assert.rejects(
    runGeminiRouteFailover(routes, async () => {
      calls += 1;
      throw new ProviderCallError('503 unavailable', 'TRANSIENT', true);
    }, { maxAttempts: 10, budget }),
    (err: unknown) => isSemanticGlobalAttemptBudgetError(err),
  );
  assert.equal(calls, 2);
  assert.equal(budget.remaining, 0);
});

test('per-provider budget exhaustion advances the chain to the next provider', async () => {
  const providerBudgetError = new ProviderCallError('provider attempt budget exhausted', 'TRANSIENT', true, {
    providerReasons: [SEMANTIC_PROVIDER_BUDGET_REASON],
  });
  let secondProviderCalls = 0;
  const first = {
    name: 'gemini_semantic',
    availability: () => ({ availability: 'AVAILABLE' as const }),
    async collectEvidence() { throw providerBudgetError; },
  } as any;
  const second = {
    name: 'groq_semantic',
    availability: () => ({ availability: 'AVAILABLE' as const }),
    async collectEvidence() { secondProviderCalls += 1; return []; },
  } as any;
  const input = { channel_name: 'x', description: 'y' } as any;
  const result = await executeSemanticChain([first, second], input, {} as any);
  assert.equal(secondProviderCalls, 1);
  assert.equal(result.reports.length, 2);
  assert.ok(result.reports[0].reasonCodes.includes(SEMANTIC_PROVIDER_BUDGET_REASON));
});

test('single-flight coalesces concurrent identical chain evaluations', async () => {
  let calls = 0;
  const provider = {
    name: 'gemini_semantic',
    availability: () => ({ availability: 'AVAILABLE' as const }),
    async collectEvidence() {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 50));
      return [{ category: 'SEMANTIC_ABSTENTION', rawMatches: [], polarity: 'NEUTRAL' } as any];
    },
  } as any;
  const input = { channel_id: 'UC-flight', channel_name: 'x', description: 'y', video_titles: ['a'] } as any;
  const [a, b] = await Promise.all([
    executeSemanticChain([provider], input, {} as any),
    executeSemanticChain([provider], { ...input }, {} as any),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a.reports, b.reports);
});

test('tier-A prefilter grants creator-level terminal-negative coverage without semantics', async () => {
  const { EvidenceBasedTradingEngine } = await import('./index');
  const engine = new EvidenceBasedTradingEngine();
  const previousMode = process.env.SEMANTIC_PREFILTER_MODE;
  process.env.SEMANTIC_PREFILTER_MODE = 'enforce';
  try {
  const input = {
    channel_id: 'UC-tier-a',
    channel_name: 'Block World',
    description: 'Minecraft gameplay walkthrough and speedrun videos every day.',
    video_titles: ['Minecraft part 1 gameplay', 'Roblox speedrun walkthrough'],
    video_descriptions: ['Minecraft gameplay', 'Roblox walkthrough'],
    country: 'United States',
  } as any;
  const decision = await engine.evaluateChannel(input, { semanticMode: 'OFF' });
  const sufficiency = (decision as any).evidenceCollection?.terminalNegativeSufficiency;
  assert.ok(sufficiency, 'expected terminalNegativeSufficiency in evidence collection');
  assert.equal(sufficiency.status, 'SUFFICIENT');
  assert.ok(sufficiency.reasonCodes.includes('PREFILTER_TIER_A_CREATOR_LEVEL_COVERAGE'));
  } finally {
    if (previousMode === undefined) delete process.env.SEMANTIC_PREFILTER_MODE;
    else process.env.SEMANTIC_PREFILTER_MODE = previousMode;
  }
});

test('gemini-free failover participates in the global attempt budget', async () => {
  const { runGeminiFreeRouteFailover } = await import('./providers/GeminiFreeSemanticProvider');
  const routes = [
    { id: 'free-1', key: 'a' },
    { id: 'free-2', key: 'b' },
    { id: 'free-3', key: 'c' },
  ] as any[];
  let calls = 0;
  const budget = { remaining: 1, limit: 1 };
  await assert.rejects(
    runGeminiFreeRouteFailover(routes, async () => {
      calls += 1;
      throw new ProviderCallError('503 unavailable', 'TRANSIENT', true);
    }, { budget, maxAttempts: 10 }),
    (err: unknown) => isSemanticGlobalAttemptBudgetError(err),
  );
  assert.equal(calls, 1);
  assert.equal(budget.remaining, 0);
});

test('single-flight does not coalesce differing playlists or deadlines', async () => {
  let calls = 0;
  const provider = {
    name: 'gemini_semantic',
    availability: () => ({ availability: 'AVAILABLE' as const }),
    async collectEvidence() {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
      return [];
    },
  } as any;
  const base = { channel_id: 'UC-flight2', channel_name: 'x', description: 'y', video_titles: ['a'] } as any;
  await Promise.all([
    executeSemanticChain([provider], { ...base, playlists: [{ name: 'P1' }] } as any, {} as any),
    executeSemanticChain([provider], { ...base, playlists: [{ name: 'P2' }] } as any, {} as any),
  ]);
  assert.equal(calls, 2);
  calls = 0;
  await Promise.all([
    executeSemanticChain([provider], { ...base }, {} as any, { attemptTimeoutMs: 2000 }),
    executeSemanticChain([provider], { ...base }, {} as any, { attemptTimeoutMs: 10000 }),
  ]);
  assert.equal(calls, 2);
});

test('tier-A coverage is mode-gated and reaches NON_TRADING only in enforce mode', async () => {
  const { EvidenceBasedTradingEngine } = await import('./index');
  const engine = new EvidenceBasedTradingEngine();
  const gaming = () => ({
    channel_id: `UC-mode-${Math.random()}`,
    channel_name: 'Block World',
    description: 'Minecraft gameplay walkthrough and speedrun videos every day.',
    video_titles: ['Minecraft part 1 gameplay', 'Roblox speedrun walkthrough'],
    video_descriptions: ['Minecraft gameplay', 'Roblox walkthrough'],
    country: 'United States',
  }) as any;
  const previous = process.env.SEMANTIC_PREFILTER_MODE;
  try {
    process.env.SEMANTIC_PREFILTER_MODE = 'off';
    const offDecision = await engine.evaluateChannel(gaming(), { semanticMode: 'OFF' });
    const offCodes = (offDecision as any).evidenceCollection?.terminalNegativeSufficiency?.reasonCodes || [];
    assert.ok(!offCodes.includes('PREFILTER_TIER_A_CREATOR_LEVEL_COVERAGE'), 'off mode must not grant tier-A coverage');
    process.env.SEMANTIC_PREFILTER_MODE = 'shadow';
    const shadowDecision = await engine.evaluateChannel(gaming(), { semanticMode: 'OFF' });
    const shadowCodes = (shadowDecision as any).evidenceCollection?.terminalNegativeSufficiency?.reasonCodes || [];
    assert.ok(!shadowCodes.includes('PREFILTER_TIER_A_CREATOR_LEVEL_COVERAGE'), 'shadow mode must not grant tier-A coverage');
    process.env.SEMANTIC_PREFILTER_MODE = 'enforce';
    const enforced = await engine.evaluateChannel(gaming(), { semanticMode: 'OFF' });
    const enforcedCodes = (enforced as any).evidenceCollection?.terminalNegativeSufficiency?.reasonCodes || [];
    assert.ok(enforcedCodes.includes('PREFILTER_TIER_A_CREATOR_LEVEL_COVERAGE'));
    assert.equal(enforced.status, 'NON_TRADING');
  } finally {
    if (previous === undefined) delete process.env.SEMANTIC_PREFILTER_MODE;
    else process.env.SEMANTIC_PREFILTER_MODE = previous;
  }
});

test('tier-A works for religion domain with deterministic negative evidence', async () => {
  const { EvidenceBasedTradingEngine } = await import('./index');
  const engine = new EvidenceBasedTradingEngine();
  const previous = process.env.SEMANTIC_PREFILTER_MODE;
  try {
    process.env.SEMANTIC_PREFILTER_MODE = 'enforce';
    const decision = await engine.evaluateChannel({
      channel_id: 'UC-religion',
      channel_name: 'Faith Talks',
      description: 'Bible study sermon preaching and church service recordings every Sunday for our congregation community.',
      video_titles: ['Sunday sermon', 'Bible study session'],
      video_descriptions: ['Church service sermon', 'Bible study preaching'],
      country: 'United States',
    } as any, { semanticMode: 'OFF' });
    const codes = (decision as any).evidenceCollection?.terminalNegativeSufficiency?.reasonCodes || [];
    assert.ok(codes.includes('PREFILTER_TIER_A_CREATOR_LEVEL_COVERAGE'), JSON.stringify(codes));
    assert.equal(decision.status, 'NON_TRADING');
  } finally {
    if (previous === undefined) delete process.env.SEMANTIC_PREFILTER_MODE;
    else process.env.SEMANTIC_PREFILTER_MODE = previous;
  }
});

test('per-provider attempt counter is shared across passes of one evaluation', async () => {
  const routes = [
    { id: 'gemini-1', key: 'a', orgId: 'org-1' },
    { id: 'gemini-2', key: 'b', orgId: 'org-2' },
    { id: 'gemini-3', key: 'c', orgId: 'org-3' },
  ];
  const budget = { remaining: 10, limit: 10, providerAttempts: {} as Record<string, number> };
  let calls = 0;
  const failing = async () => { calls += 1; throw new ProviderCallError('503', 'TRANSIENT', true); };
  await assert.rejects(runGeminiRouteFailover(routes, failing, { maxAttempts: 2, budget }));
  assert.equal(calls, 2);
  // A second pass (adjudication/repair) in the same evaluation starts capped.
  await assert.rejects(
    runGeminiRouteFailover(routes, failing, { maxAttempts: 2, budget }),
    (err: unknown) => isSemanticAttemptBudgetError(err),
  );
  assert.equal(calls, 2);
});

test('budget exhaustion preserves quota org and retry metadata from the underlying failure', async () => {
  const quotaError = new ProviderCallError('quota exhausted', 'RATE_LIMIT', true, { providerReasons: ['PROVIDER_RATE_LIMIT'] });
  Object.assign(quotaError, { geminiOrg: 'org-9', retryAt: Date.now() + 60_000, providerCapacityExhausted: true });
  const routes = [{ id: 'gemini-1', key: 'a', orgId: 'org-9' }, { id: 'gemini-2', key: 'b', orgId: 'org-2' }];
  let caught: any;
  try {
    await runGeminiRouteFailover(routes, async () => { throw quotaError; }, { maxAttempts: 1 });
  } catch (error) { caught = error; }
  assert.ok(caught, 'expected budget error');
  assert.ok(isSemanticAttemptBudgetError(caught));
  assert.equal(caught.geminiOrg, 'org-9');
  assert.ok(caught.retryAt > Date.now());
  assert.equal(caught.providerCapacityExhausted, true);
  assert.ok((caught.providerReasons || []).includes('PROVIDER_RATE_LIMIT'));
});

test('groq failover without a budget keeps the legacy uncapped route policy (vocabulary)', async () => {
  const routes = Array.from({ length: 5 }, (_, i) => ({ id: `groq-${i + 1}`, key: `k${i}`, orgId: `slot-${i + 1}` }));
  let calls = 0;
  await assert.rejects(runGroqRouteFailover(routes, async () => {
    calls += 1;
    throw new ProviderCallError('503', 'TRANSIENT', true);
  }));
  assert.equal(calls, 5);
});

test('gemini-free capped all-unauthorized pool parks briefly without arming the 24h pool block', async () => {
  const { runGeminiFreeRouteFailover } = await import('./providers/GeminiFreeSemanticProvider');
  const routes = Array.from({ length: 5 }, (_, i) => ({ id: `free-${i + 1}`, key: `k${i}` })) as any[];
  let caught: any;
  try {
    await runGeminiFreeRouteFailover(routes, async () => {
      throw new ProviderCallError('401', 'CREDENTIALS_EXHAUSTED', true, { providerReasons: ['PROVIDER_ROUTE_UNAUTHORIZED'] });
    }, { maxAttempts: 2, budget: { remaining: 10, limit: 10 } });
  } catch (error) { caught = error; }
  assert.ok(caught, 'expected capped pool-block error');
  assert.equal(caught.providerCapacityExhausted, true);
  assert.equal(caught.allRoutesUnauthorized, undefined);
  assert.ok(caught.retryAt > Date.now());
});
