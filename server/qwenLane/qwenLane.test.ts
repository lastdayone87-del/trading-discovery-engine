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
  assert.equal(qwenCpuGate({ load1: 3, discoveryPending: 10 }, {} as any).allow, true);
  assert.equal(qwenCpuGate({ load1: 9, discoveryPending: 10 }, {} as any).allow, true);
  assert.equal(qwenCpuGate({ load1: 20, discoveryPending: 10 }, {} as any).allow, false);
  assert.equal(qwenCpuGate({ load1: 3, discoveryPending: 99999 }, {} as any).allow, false);
  // Malformed env values fall back to defaults instead of disabling the gate.
  assert.equal(qwenCpuGate({ load1: 20, discoveryPending: 10 }, { QWEN_MAX_LOAD1: 'bogus', QWEN_MAX_DISCOVERY_PENDING: 'bogus' } as any).allow, false);
});

test('worker records the routing decision only (no production status write in the lane)', async () => {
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
  let seenLimit: number | undefined;
  const result = await runQwenProjectorSweep({
    force: true,
    limit: 3,
    deps: {
      countActiveQwenJobs: async () => 0,
      loadParkedChannels: async (limit) => { seenLimit = limit; return ['UC-a', 'UC-b']; },
      enqueue: async (channelId) => { enqueued.push(channelId); return `job-${channelId}`; },
    },
  });
  assert.equal(seenLimit, 3);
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

test('direct decision validation rejects stale checksum, old version, and revoked stratum', async () => {
  const { validateDirectQwenRow } = await import('./worker');
  const { QWEN_PROMPT_VERSION, QWEN_MODEL_VERSION_DEFAULT } = await import('./policy');
  const matrix = { 'en|rich|education': { tcPrecision: 0.97, tcSample: 100 } };
  const currentRow = {
    status: 'TRADING_CONFIRMED', stratum_key: 'en|rich|education',
    model_version: process.env.QWEN_MODEL_VERSION || QWEN_MODEL_VERSION_DEFAULT, prompt_version: QWEN_PROMPT_VERSION,
    evidence_checksum: 'abc123',
  };
  assert.equal(validateDirectQwenRow(currentRow, { evidenceChecksum: 'abc123', matrix }), true);
  assert.equal(validateDirectQwenRow(currentRow, { evidenceChecksum: 'changed', matrix }), false);
  assert.equal(validateDirectQwenRow({ ...currentRow, prompt_version: 'qwen-classify-v2' }, { evidenceChecksum: 'abc123', matrix }), false);
  assert.equal(validateDirectQwenRow({ ...currentRow, model_version: 'stale-model' }, { evidenceChecksum: 'abc123', matrix }), false);
  assert.equal(validateDirectQwenRow(currentRow, { evidenceChecksum: 'abc123', matrix: {} }), false);
});

test('batch scheduler propagates member attempt budgets into the batched call', async () => {
  const { SemanticBatchScheduler } = await import('../evidenceEngine/semanticBatch');
  const seenBudgets: Array<{ remaining: number } | undefined> = [];
  const client = {
    batchGroup: 'test',
    classify: async (_prompt: string, _model: string, observability: any) => {
      seenBudgets.push(observability?.attemptBudget);
      if (observability?.requestMetadata?.semanticBatchSize === '2') {
        // Simulate one upstream route attempt consuming the synthetic budget.
        if (observability.attemptBudget) observability.attemptBudget.remaining -= 1;
        const member = (label: string) => ({
          label, confidence: 88, supportedLanguage: true, reasonCodes: ['TEST'],
          explanation: 'ok', concepts: [], languages: [], citations: [{ field: 'channel_title', index: 0 }],
        });
        return { results: [member('ACTIVE_TRADING'), member('UNRELATED')] } as any;
      }
      return {
        label: 'ACTIVE_TRADING', confidence: 88, supportedLanguage: true, reasonCodes: ['TEST'],
        explanation: 'ok', concepts: [], languages: [], citations: [{ field: 'channel_title', index: 0 }],
      } as any;
    },
  } as any;
  const callbacks: Array<{ handle: ReturnType<typeof setTimeout>; callback: () => void }> = [];
  const scheduler = new SemanticBatchScheduler({
    config: { enabled: true, maxSize: 8, windowMs: 1, maxPromptChars: 120_000 },
    setTimeoutFn: (callback: () => void) => {
      const handle = { unref() {} } as unknown as ReturnType<typeof setTimeout>;
      callbacks.push({ handle, callback });
      return handle;
    },
    clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => {
      const index = callbacks.findIndex(entry => entry.handle === handle);
      if (index >= 0) callbacks.splice(index, 1);
    },
  });
  const budgetA = { remaining: 3, limit: 3 };
  const budgetB = { remaining: 2, limit: 3 };
  const submissions = Promise.all([
    scheduler.submit({ client, prompt: '{"task":"CANDIDATE"}', model: 'm', observability: { attemptBudget: budgetA, requestMetadata: { channelId: 'UC-a' } } as any }),
    scheduler.submit({ client, prompt: '{"task":"CANDIDATE"}', model: 'm', observability: { attemptBudget: budgetB, requestMetadata: { channelId: 'UC-b' } } as any }),
  ]);
  while (callbacks.length) callbacks.shift()!.callback();
  const results = await submissions;
  assert.equal(results.length, 2);
  // Budget propagation lands in the scheduler's finally, which can settle
  // after the member promises resolve; let it run before asserting.
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(seenBudgets.some(budget => budget && (budget as any).limit === 3), 'batched call must receive a synthetic attempt budget');
  assert.equal(budgetA.remaining, 2);
  assert.equal(budgetB.remaining, 1);
});

test('sidecar client surfaces HTTP, network, and timeout failures distinctly', async () => {
  const { classifyWithQwenSidecar } = await import('./client');
  const okResponse = {
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '{"status":"UNCERTAIN","primaryFocus":"OTHER","financeSignals":[],"counterSignals":[],"citedRefs":[],"confidence":10}' } }], usage: { prompt_tokens: 12, completion_tokens: 5 } }),
  } as any;
  const ok = await classifyWithQwenSidecar('sys', 'user', { fetchImpl: async () => okResponse });
  assert.equal(ok.parsed?.status, 'UNCERTAIN');
  assert.equal(ok.promptTokens, 12);
  await assert.rejects(
    classifyWithQwenSidecar('sys', 'user', { fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) as any }),
    /QWEN_SIDECAR_HTTP_503/,
  );
  await assert.rejects(
    classifyWithQwenSidecar('sys', 'user', { fetchImpl: async () => { throw new Error('fetch failed'); } }),
    /QWEN_SIDECAR_UNAVAILABLE/,
  );
  // Body-read network failure (connection drops mid-body) -> UNAVAILABLE.
  await assert.rejects(
    classifyWithQwenSidecar('sys', 'user', {
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new TypeError('terminated'); } }) as any,
    }),
    /QWEN_SIDECAR_UNAVAILABLE/,
  );
  // Abort during body read -> TIMEOUT.
  await assert.rejects(
    classifyWithQwenSidecar('sys', 'user', {
      timeoutMs: 1,
      fetchImpl: async (_input: any, init: any) => ({
        ok: true, status: 200,
        json: async () => new Promise((_resolve: any, reject: any) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
      }) as any,
    }),
    /QWEN_REQUEST_TIMEOUT/,
  );
  // Non-OK response body is cancelled before throwing.
  let bodyCancelled = false;
  await assert.rejects(
    classifyWithQwenSidecar('sys', 'user', {
      fetchImpl: async () => ({ ok: false, status: 503, body: { cancel: async () => { bodyCancelled = true; } }, json: async () => ({}) }) as any,
    }),
    /QWEN_SIDECAR_HTTP_503/,
  );
  assert.equal(bodyCancelled, true);
  await assert.rejects(
    classifyWithQwenSidecar('sys', 'user', {
      timeoutMs: 1,
      fetchImpl: async (_input: any, init: any) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    }),
    /QWEN_REQUEST_TIMEOUT/,
  );
});

test('handoff retries a FAILED terminal job under a fresh key', async () => {
  const { enqueueQwenCloudHandoff } = await import('./worker');
  const keys: string[] = [];
  let calls = 0;
  const result = await enqueueQwenCloudHandoff('UC1', 'qwenjob1', {
    loadChannelRow: async () => ({
      channel_id: 'UC1', channel_name: 'Desk', youtube_url: 'https://youtube.com/@desk',
      discovery_source: 'search', quota_origin: 'NORMAL', subscriber_count: 10, channel_thumbnail_url: null,
    }),
    loadTargetCountry: async () => 'US',
    loadSnapshot: async () => rich,
    enqueueAtomic: async (_channelId: string, _payload: any, opts: any) => {
      keys.push(opts.idempotencyKey);
      calls++;
      return calls === 1
        ? { id: 'job-failed', status: 'FAILED' }
        : { id: 'job-pending', status: 'PENDING' };
    },
  });
  assert.equal(result, 'job-pending');
  assert.equal(calls, 2);
  assert.ok(keys[1].includes(':retry-'), `expected retry key, got ${keys[1]}`);
});

test('handoff propagates evidence-load failure as unavailable', async () => {
  const { enqueueQwenCloudHandoff } = await import('./worker');
  await assert.rejects(
    enqueueQwenCloudHandoff('UC1', 'qwenjob1', {
      loadChannelRow: async () => ({ channel_id: 'UC1', channel_name: 'Desk', youtube_url: '', quota_origin: 'NORMAL' }),
      loadTargetCountry: async () => 'US',
      loadSnapshot: async () => { throw new Error('db exploded'); },
      enqueueAtomic: async () => ({ id: 'never', status: 'PENDING' }),
    }),
    /QWEN_HANDOFF_UNAVAILABLE: evidence snapshot load failed: db exploded/,
  );
});

test('ladder L0: decisive short bio does not fetch titles', async () => {
  const { processQwenLadderJob } = await import('./worker');
  let titlesFetched = false;
  const records: any[] = [];
  const result = await processQwenLadderJob(
    { id: 'job-l0', payload: { channelId: 'UC1' }, attempts: 1 } as any,
    {
      loadBio: async () => ({ channelName: 'Desk', description: "I'm a stock trader.", titles: [], descriptions: [], languages: ['en'] }),
      loadTitles: async () => { titlesFetched = true; return ['x']; },
      classifyText: async () => ({ raw: '{"v":"T","s":"stocks"}', latencyMs: 10 }),
      record: async (row: any) => { records.push(row); },
      ladderMatrix: { 'ladder:L0|en|sparse': { tcPrecision: 0.99, tcSample: 200 } },
    },
  );
  assert.equal(result.action, 'DIRECT_TRADING');
  assert.equal(result.tierReached, 'L0');
  assert.equal(titlesFetched, false);
  assert.equal(records.length, 1);
});

test('ladder: ambiguous bio escalates to titles, then minimal L2 video', async () => {
  const { processQwenLadderJob } = await import('./worker');
  const texts: string[] = [];
  let titlesFetched = false;
  let call = 0;
  const result = await processQwenLadderJob(
    { id: 'job-l2', payload: { channelId: 'UC2' }, attempts: 1 } as any,
    {
      loadBio: async () => ({ channelName: 'Creator', description: 'Welcome to my channel, new videos every week about my life and hobbies and daily adventures with friends.', titles: [], descriptions: [], languages: ['en'] }),
      loadTitles: async () => { titlesFetched = true; return ['Day trading futures live', 'Morning vlog']; },
      loadMinimal: async () => ({
        channelName: 'Creator',
        description: 'Welcome to my channel, new videos every week about my life and hobbies and daily adventures with friends.',
        titles: ['Day trading futures live', 'Morning vlog'],
        descriptions: ['Live futures trading breakdown with charts', 'a day in my life'],
        playlists: ['Trading course'],
        languages: ['en'],
      }),
      classifyText: async (_sys: string, user: string) => {
        texts.push(user);
        call++;
        if (call === 1) return { raw: '{"v":"U","s":""}', latencyMs: 5 };
        if (call === 2) return { raw: '{"v":"U","s":""}', latencyMs: 5 };
        return { raw: '{"v":"T","s":"futures,trading"}', latencyMs: 5 };
      },
      record: async () => undefined,
      ladderMatrix: {},
      fullMatrix: {},
    },
  );
  assert.equal(result.tierReached, 'L2b');
  assert.equal(result.action, 'CLOUD');
  assert.equal(titlesFetched, true, 'L1 must fetch titles after L0 ambiguity');
  assert.ok(texts[1].includes('Day trading futures live'), 'L1 prompt must contain fetched titles');
  assert.ok(texts[2].includes('Live futures trading breakdown'), 'L2a must include only the selected description');
  assert.ok(!texts[2].includes('a day in my life'), 'L2a must exclude unselected descriptions');
  assert.ok(!texts[2].includes('Trading course'), 'L2a must not include playlists before L2b is needed');
});

test('ladder evidence selection picks the most informative video and playlist', async () => {
  const { selectMinimalEvidence, buildL2aUserText } = await import('./ladderEvidence');
  const snapshot: any = {
    channelName: 'X', description: 'bio',
    titles: ['Morning vlog', 'Futures trading live breakdown'],
    descriptions: ['a day in my life', 'order flow and futures trading analysis'],
    playlists: ['Daily vlogs', 'Stock trading course'],
    languages: ['en'],
  };
  const pick = selectMinimalEvidence(snapshot);
  assert.equal(pick.videoIndex, 1);
  assert.equal(pick.playlistIndex, 1);
  const text = buildL2aUserText(snapshot, pick);
  assert.ok(text.includes('order flow and futures trading analysis'));
  assert.ok(!text.includes('Stock trading course'));
});

test('ladder plan: arabic multi-topic bio is conflicting and escalates', async () => {
  const { planLadderBio } = await import('./policy');
  const plan = planLadderBio({
    channelName: 'Multi Topic',
    description: 'هذه القناة تتكلم عن: اولا الاسهم ثانيا تداول الفوركس ثالثا الاغذية رابعا السياحة خامسا انشاء المباني',
  });
  assert.equal(plan.hasNarrowSignal, true);
  assert.equal(plan.hasUnrelatedSignal, true);
  assert.equal(plan.usable, false);
  assert.ok(plan.reasons.includes('BIO_CONFLICTING'));
});

test('ladder route: TC without narrow signal in tier evidence escalates', async () => {
  const { routeLadderDecision } = await import('./policy');
  const route = routeLadderDecision({
    tier: 'L0',
    parsed: { verdict: 'TC', signals: ['investing'] },
    languageGroup: 'en', sufficiencyTier: 'medium', matrix: {},
    hasNarrowSignal: false, hasUnrelatedSignal: false,
  });
  assert.equal(route.action, 'ESCALATE');
  assert.ok(route.reasons.includes('STRUCTURAL_SIGNAL_MISSING'));
});

test('ladder route: L1 TC never finalizes even when stratum validates', async () => {
  const { routeLadderDecision } = await import('./policy');
  const route = routeLadderDecision({
    tier: 'L1',
    parsed: { verdict: 'TC', signals: ['futures'] },
    languageGroup: 'en', sufficiencyTier: 'medium',
    matrix: { 'ladder:L1|en|medium': { tcPrecision: 0.99, tcSample: 500 } },
    hasNarrowSignal: true, hasUnrelatedSignal: false,
  });
  assert.equal(route.action, 'ESCALATE');
  assert.ok(route.reasons.includes('L1_TC_NEVER_DIRECT'));
});

test('ladder plan: mixed-topic bios in supported languages conflict', async () => {
  const { planLadderBio } = await import('./policy');
  const cases = [
    { channelName: 'X', description: 'نتكلم عن تداول الأسهم والسياحة والطعام والرياضة' },
    { channelName: 'X', description: 'On parle de trading et de bourse, mais aussi de tourisme, de cuisine et de football.' },
    { channelName: 'X', description: 'Hablamos de trading y bolsa, pero también de turismo, cocina y fútbol.' },
    { channelName: 'X', description: 'Wir sprechen über Trading und Börse, aber auch über Tourismus, Kochen und Fußball.' },
    { channelName: 'X', description: '주식 투자와 트레이딩을 다루지만 여행과 요리 이야기도 합니다.' },
  ];
  for (const snapshot of cases) {
    const plan = planLadderBio(snapshot as any);
    assert.equal(plan.hasUnrelatedSignal, true, JSON.stringify(snapshot));
    assert.equal(plan.usable, false, JSON.stringify(snapshot));
  }
});

test('local lane guard: QWEN_LOCAL_LANE_DISABLED wins over QWEN_LANE_ENABLED', async () => {
  const { startQwenLane } = await import('./worker');
  const prevEnabled = process.env.QWEN_LANE_ENABLED;
  const prevDisabled = process.env.QWEN_LOCAL_LANE_DISABLED;
  process.env.QWEN_LANE_ENABLED = 'true';
  process.env.QWEN_LOCAL_LANE_ENABLED = 'true';
  process.env.QWEN_REMOTE_WORKER_ENABLED = 'false';
  process.env.QWEN_LOCAL_LANE_DISABLED = 'true';
  try {
    assert.equal(startQwenLane(), false);
  } finally {
    if (prevEnabled === undefined) delete process.env.QWEN_LANE_ENABLED; else process.env.QWEN_LANE_ENABLED = prevEnabled;
    if (prevDisabled === undefined) delete process.env.QWEN_LOCAL_LANE_DISABLED; else process.env.QWEN_LOCAL_LANE_DISABLED = prevDisabled;
    delete process.env.QWEN_LOCAL_LANE_ENABLED;
    delete process.env.QWEN_REMOTE_WORKER_ENABLED;
  }
});

test('ladder route: pooled L0 wildcard authorizes TC direct across strata', async () => {
  const { routeLadderDecision } = await import('./policy');
  const route = routeLadderDecision({
    tier: 'L0',
    parsed: { verdict: 'TC', signals: ['futures'] },
    languageGroup: 'ar', sufficiencyTier: 'medium',
    matrix: { 'ladder:L0|*|*': { tcPrecision: 0.9692, tcSample: 65 } },
    hasNarrowSignal: true, hasUnrelatedSignal: false,
  });
  assert.equal(route.action, 'DIRECT_TRADING');
  assert.equal(route.stratumKey, 'ladder:L0|ar|medium');
});

test('ladder route: L2a NT direct only in its validated exact stratum', async () => {
  const { routeLadderDecision } = await import('./policy');
  const matrix = { 'ladder:L2a|mixed|rich': { ntPrecision: 1.0, ntSample: 30 } };
  const direct = routeLadderDecision({
    tier: 'L2a',
    parsed: { verdict: 'NT', signals: ['cooking'] },
    languageGroup: 'mixed', sufficiencyTier: 'rich', matrix,
    hasNarrowSignal: false, hasUnrelatedSignal: true,
  });
  assert.equal(direct.action, 'DIRECT_NON_TRADING');
  const otherLang = routeLadderDecision({
    tier: 'L2a',
    parsed: { verdict: 'NT', signals: ['cooking'] },
    languageGroup: 'en', sufficiencyTier: 'rich', matrix,
    hasNarrowSignal: false, hasUnrelatedSignal: true,
  });
  assert.equal(otherLang.action, 'ESCALATE');
  const l2b = routeLadderDecision({
    tier: 'L2b',
    parsed: { verdict: 'NT', signals: ['cooking'] },
    languageGroup: 'mixed', sufficiencyTier: 'rich', matrix,
    hasNarrowSignal: false, hasUnrelatedSignal: true,
  });
  assert.equal(l2b.action, 'ESCALATE');
});

test('ladder route: pooled L0 wildcard never authorizes sparse evidence', async () => {
  const { routeLadderDecision } = await import('./policy');
  const route = routeLadderDecision({
    tier: 'L0',
    parsed: { verdict: 'TC', signals: ['futures'] },
    languageGroup: 'en', sufficiencyTier: 'sparse',
    matrix: { 'ladder:L0|*|*': { tcPrecision: 0.9688, tcSample: 64 } },
    hasNarrowSignal: true, hasUnrelatedSignal: false,
  });
  assert.equal(route.action, 'ESCALATE');
});

test('direct row validation reuses the pooled L0 wildcard for ladder rows', async () => {
  const { validateDirectQwenRow } = await import('./worker');
  const { QWEN_LADDER_PROMPT_VERSION, QWEN_MODEL_VERSION_DEFAULT } = await import('./policy');
  const row = {
    status: 'TRADING_CONFIRMED', stratum_key: 'ladder:L0|ar|medium',
    model_version: process.env.QWEN_MODEL_VERSION || QWEN_MODEL_VERSION_DEFAULT,
    prompt_version: QWEN_LADDER_PROMPT_VERSION, evidence_checksum: 'abc123',
  };
  const matrix = { 'ladder:L0|*|*': { tcPrecision: 0.9688, tcSample: 64 } };
  assert.equal(validateDirectQwenRow(row, { evidenceChecksum: 'abc123', matrix, promptVersion: QWEN_LADDER_PROMPT_VERSION }), true);
});

test('projector pending ceiling: zero budget enqueues nothing and never loads parked channels', async () => {
  const prevMaxPending = process.env.QWEN_PROJECTOR_MAX_PENDING;
  process.env.QWEN_PROJECTOR_MAX_PENDING = '500';
  try {
  const { runQwenProjectorSweep } = await import('./projector');
  let loadCalls = 0;
  const result = await runQwenProjectorSweep({
    force: true,
    deps: {
      countActiveQwenJobs: async () => 500,
      loadParkedChannels: async () => { loadCalls++; return ['UC1']; },
      enqueue: async () => 'job-1',
    },
  });
  assert.equal(result.enqueued, 0);
  assert.equal(loadCalls, 0);
  } finally {
    if (prevMaxPending === undefined) delete process.env.QWEN_PROJECTOR_MAX_PENDING;
    else process.env.QWEN_PROJECTOR_MAX_PENDING = prevMaxPending;
  }
});

test('projector pending ceiling: partial budget passes budget as batch size', async () => {
  const prevMaxPending = process.env.QWEN_PROJECTOR_MAX_PENDING;
  process.env.QWEN_PROJECTOR_MAX_PENDING = '500';
  try {
  const { runQwenProjectorSweep } = await import('./projector');
  const seenLimits: number[] = [];
  const result = await runQwenProjectorSweep({
    force: true,
    limit: 100,
    deps: {
      countActiveQwenJobs: async () => 490,
      loadParkedChannels: async (limit) => { seenLimits.push(limit); return ['UC1', 'UC2']; },
      enqueue: async () => 'job-x',
    },
  });
  assert.deepEqual(seenLimits, [10]);
  assert.equal(result.enqueued, 2);
  } finally {
    if (prevMaxPending === undefined) delete process.env.QWEN_PROJECTOR_MAX_PENDING;
    else process.env.QWEN_PROJECTOR_MAX_PENDING = prevMaxPending;
  }
});

test('projector max pending env parsing clamps valid values to the 100 floor', async () => {
  // Source-level guard: 0/invalid must not fall through to the 500 default
  // via `|| 500` before clamping (regression for the parse-order bug).
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./projector.ts', import.meta.url), 'utf8');
  assert.match(source, /Number\.isFinite\(parsedMaxPending\)/);
  assert.match(source, /Math\.max\(100, Math\.floor\(parsedMaxPending\)\)/);
});
