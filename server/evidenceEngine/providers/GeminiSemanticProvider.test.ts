import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MULTILINGUAL_CANDIDATE_MODEL,
  GEMINI_BATCH_OUTPUT_TOKENS_MAX,
  GeminiSemanticProvider,
  geminiBatchOutputConfig,
  geminiRotationKey,
  type SemanticModelClient
} from './GeminiSemanticProvider';
import { classifyProviderError, ProviderCallError } from '../../providerResilience';

const input = {
  channel_id: 'channel-1',
  channel_name: 'Example creator',
  description: 'Creator-level description with enough context for semantic classification.',
  video_titles: ['Example recent video', 'Another recent video'],
  video_descriptions: ['Description one', 'Description two'],
  country: 'United States'
} as any;

const unrelatedResult = {
  label: 'UNRELATED',
  confidence: 96,
  supportedLanguage: true,
  reasonCodes: ['CREATOR_FOCUS_UNRELATED'],
  explanation: 'The creator focuses on sports commentary rather than trading.',
  concepts: ['sports commentary'],
  languages: [{ language: 'en', script: 'Latin', confidence: 100, field: 'channel_bio' }],
  citations: [{ field: 'channel_bio' }]
};

function withModelOverrides(candidate: string | undefined, adjudicator: string | undefined) {
  const previousCandidate = process.env.MULTILINGUAL_CANDIDATE_MODEL;
  const previousAdjudicator = process.env.MULTILINGUAL_ADJUDICATOR_MODEL;
  if (candidate === undefined) delete process.env.MULTILINGUAL_CANDIDATE_MODEL;
  else process.env.MULTILINGUAL_CANDIDATE_MODEL = candidate;
  if (adjudicator === undefined) delete process.env.MULTILINGUAL_ADJUDICATOR_MODEL;
  else process.env.MULTILINGUAL_ADJUDICATOR_MODEL = adjudicator;
  return () => {
    if (previousCandidate === undefined) delete process.env.MULTILINGUAL_CANDIDATE_MODEL;
    else process.env.MULTILINGUAL_CANDIDATE_MODEL = previousCandidate;
    if (previousAdjudicator === undefined) delete process.env.MULTILINGUAL_ADJUDICATOR_MODEL;
    else process.env.MULTILINGUAL_ADJUDICATOR_MODEL = previousAdjudicator;
  };
}

test('candidate model 404 retries once with explicitly configured adjudicator model and preserves fallback provenance', async () => {
  const restore = withModelOverrides('gemini-unavailable-test-model', 'gemini-3.6-flash');
  try {
    const calls: string[] = [];
    const client: SemanticModelClient = {
      async classify(_prompt, model) {
        calls.push(model);
        if (calls.length === 1) throw new ProviderCallError('model unavailable', 'PERMANENT_INPUT', false, { status: 404 });
        return unrelatedResult;
      }
    };
    const provider = new GeminiSemanticProvider(client);
    const items = await provider.collectEvidence(input, {} as any);
    assert.deepEqual(calls, ['gemini-unavailable-test-model', 'gemini-3.6-flash']);
    assert.equal(items[0].polarity, 'NEGATIVE');
    assert.equal(items[0].category, 'IRRELEVANT_DOMAIN');
    assert.equal(items[0].provenance?.semantic?.modelVersion, 'gemini-3.6-flash');
    assert.ok(items[0].provenance?.semantic?.reasonCodes?.includes('SEMANTIC_CANDIDATE_MODEL_404_FALLBACK'));
  } finally {
    restore();
  }
});

test('non-404 permanent failures do not invoke fallback model', async () => {
  const restore = withModelOverrides(undefined, undefined);
  try {
    const calls: string[] = [];
    const client: SemanticModelClient = {
      async classify(_prompt, model) {
        calls.push(model);
        throw new ProviderCallError('invalid request', 'PERMANENT_INPUT', false, { status: 400 });
      }
    };
    const provider = new GeminiSemanticProvider(client);
    await assert.rejects(provider.collectEvidence(input, {} as any), (error: any) => error?.status === 400);
    assert.deepEqual(calls, [DEFAULT_MULTILINGUAL_CANDIDATE_MODEL]);
  } finally {
    restore();
  }
});


test('configured Gemini routes are ordered, non-empty, and deduplicated without exposing values',async()=>{
  const {configuredGeminiRoutes}=await import('./GeminiSemanticProvider');
  const routes=configuredGeminiRoutes({GEMINI_API_KEY:'a',GEMINI_API_KEY_2:'b',GEMINI_API_KEY_3:'a',GEMINI_API_KEY_4:'',GEMINI_API_KEY_5:'e',GEMINI_API_KEY_10:'h',GEMINI_API_KEY_20:'z'});
  assert.deepEqual(routes.map(route=>route.id),['gemini-1','gemini-2','gemini-5','gemini-10','gemini-20']);
  assert.deepEqual(routes.map(route=>route.key),['a','b','e','h','z']);
});

test('Gemini batch output allowance scales with batch size and stays bounded',()=>{
  assert.deepEqual(geminiBatchOutputConfig(),{},'single-call config must stay unchanged');
  assert.deepEqual(geminiBatchOutputConfig(1),{},'single-call config must stay unchanged');
  assert.deepEqual(geminiBatchOutputConfig(2),{maxOutputTokens:3072});
  assert.deepEqual(geminiBatchOutputConfig(10),{maxOutputTokens:GEMINI_BATCH_OUTPUT_TOKENS_MAX});
  assert.deepEqual(geminiBatchOutputConfig(0),{},'invalid sizes fall back to single-call defaults');
  assert.deepEqual(geminiBatchOutputConfig(Number.NaN),{},'invalid sizes fall back to single-call defaults');
});

test('rate-limited Gemini route failure surfaces without cross-route burst',async()=>{
  // Gemini rate limits are project-level: failing over to another key after a
  // 429 would multiply the burst, so the failover rethrows immediately and the
  // shared cooldown (not another key) absorbs the pressure.
  const {runGeminiRouteFailover}=await import('./GeminiSemanticProvider');
  const calls:string[]=[];
  const thrown=new ProviderCallError('rate pressure','RATE_LIMIT',true,{status:429});
  const caught=await runGeminiRouteFailover([{id:'gemini-1',key:'hidden-a'},{id:'gemini-2',key:'hidden-b'}],async route=>{
    calls.push(route.id);
    throw thrown;
  }).then(()=>null,(error:any)=>error);
  // Identity: the original 429 (status + provider metadata) must reach the
  // caller untouched so cooldown persistence and diagnostics keep working.
  assert.equal(caught,thrown);
  assert.equal((caught as ProviderCallError).status,429);
  assert.deepEqual(calls,['gemini-1']);
});

test('independent jobs start at different healthy Gemini accounts',async()=>{
  const {runGeminiRouteFailover}=await import('./GeminiSemanticProvider');
  const routes=[1,2,3].map(n=>({id:`gemini-${n}`,key:`hidden-${n}`,orgId:`org-${n}`}));
  const starts:string[]=[];
  for(const rotationKey of ['job-1','job-2','job-3','job-4','job-5','job-6','job-7','job-8']){
    const result=await runGeminiRouteFailover(routes,async route=>{
      starts.push(route.id);
      return route.id;
    },{rotationKey});
    assert.equal(result,starts[starts.length-1]);
  }
  assert.equal(new Set(starts).size,3,'all healthy projects must receive traffic');
});

test('shared-org sibling keys do not multiply rotation slots',async()=>{
  const {runGeminiRouteFailover}=await import('./GeminiSemanticProvider');
  const routes=[
    {id:'org-a-key-1',key:'hidden-a1',orgId:'org-a'},
    {id:'org-a-key-2',key:'hidden-a2',orgId:'org-a'},
    {id:'org-b-key-1',key:'hidden-b1',orgId:'org-b'},
  ];
  const firstKeys:string[]=[];
  for(const rotationKey of ['job-1','job-2','job-3','job-4','job-5','job-6','job-7','job-8']){
    let first='';
    await runGeminiRouteFailover(routes,async route=>{
      first=route.id;
      return route.id;
    },{rotationKey});
    firstKeys.push(first);
  }
  assert.ok(firstKeys.includes('org-a-key-1'));
  assert.ok(firstKeys.includes('org-b-key-1'));
  assert.ok(!firstKeys.includes('org-a-key-2'),'sibling key must not receive a rotation slot');
});

test('legacy failover keeps configured order for shared-org keys',async()=>{
  const {runGeminiRouteFailover}=await import('./GeminiSemanticProvider');
  const routes=[
    {id:'org-a-key-1',key:'hidden-a1',orgId:'org-a'},
    {id:'org-b-key-1',key:'hidden-b1',orgId:'org-b'},
    {id:'org-a-key-2',key:'hidden-a2',orgId:'org-a'},
  ];
  const calls:string[]=[];
  const result=await runGeminiRouteFailover(routes,async route=>{
    calls.push(route.id);
    if(route.id==='org-a-key-1')throw new ProviderCallError('connection reset','TRANSIENT',true);
    return route.id;
  });
  assert.equal(result,'org-b-key-1');
  assert.deepEqual(calls,['org-a-key-1','org-b-key-1']);
});

test('mixed batches keep a stable rotation key', () => {
  assert.equal(geminiRotationKey({ jobId: 'job-1' }), 'job-1');
  assert.equal(geminiRotationKey({ requestMetadata: { semanticBatchJobIds: 'job-1,job-2' } }), 'job-1,job-2');
  assert.equal(geminiRotationKey({ requestMetadata: { semanticBatchChannelIds: 'channel-1,channel-2' } }), 'channel-1,channel-2');
  assert.equal(geminiRotationKey(undefined), undefined);
});

test('transient transport failure still advances to the next authorized route',async()=>{
  const {runGeminiRouteFailover}=await import('./GeminiSemanticProvider');
  const calls:string[]=[];
  const result=await runGeminiRouteFailover([{id:'gemini-1',key:'hidden-a'},{id:'gemini-2',key:'hidden-b'}],async route=>{
    calls.push(route.id);
    if(route.id==='gemini-1')throw new ProviderCallError('connection reset','TRANSIENT',true);
    return {route:route.id};
  });
  assert.deepEqual(calls,['gemini-1','gemini-2']);
  assert.deepEqual(result,{route:'gemini-2'});
});

test('non-retryable Gemini route failure does not spill into another route',async()=>{
  const {runGeminiRouteFailover}=await import('./GeminiSemanticProvider');
  const calls:string[]=[];
  await assert.rejects(runGeminiRouteFailover([{id:'gemini-1',key:'hidden-a'},{id:'gemini-2',key:'hidden-b'}],async route=>{
    calls.push(route.id);
    throw new ProviderCallError('invalid request','PERMANENT_INPUT',false,{status:400});
  }), (error:any)=>error?.status===400);
  assert.deepEqual(calls,['gemini-1']);
});

test('gemini account labels default to slot-unique accounts; explicit labels honored', async () => {
  const { configuredGeminiRoutes, geminiOrgIdForSlot, geminiRouteOrg } = await import('./GeminiSemanticProvider');
  assert.equal(geminiOrgIdForSlot({} as any, 1), 'slot-1');
  assert.equal(geminiOrgIdForSlot({} as any, 2), 'slot-2');
  assert.equal(geminiOrgIdForSlot({ GEMINI_ORG_ID: 'proj-a' } as any, 1), 'proj-a');
  assert.equal(geminiOrgIdForSlot({ GEMINI_ORG_ID_3: 'proj-a' } as any, 3), 'proj-a');
  const routes = configuredGeminiRoutes({ GEMINI_API_KEY: 'a', GEMINI_API_KEY_2: 'b' } as any);
  assert.deepEqual(routes.map(route => route.orgId), ['slot-1', 'slot-2']);
  const shared = configuredGeminiRoutes({ GEMINI_API_KEY: 'a', GEMINI_API_KEY_2: 'b', GEMINI_ORG_ID: 'p', GEMINI_ORG_ID_2: 'p' } as any);
  assert.deepEqual(shared.map(route => route.orgId), ['p', 'p']);
  assert.equal(geminiRouteOrg({}), 'shared');
  assert.equal(geminiRouteOrg({ orgId: 'p' }), 'p');
});

test('429 on one gemini account fails over to the next healthy account', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const calls: string[] = [];
  const result = await runGeminiRouteFailover(
    [
      { id: 'gemini-1', key: 'hidden-a', orgId: 'slot-1' },
      { id: 'gemini-2', key: 'hidden-b', orgId: 'slot-2' },
    ],
    async route => {
      calls.push(route.id);
      if (route.id === 'gemini-1') throw new ProviderCallError('rate pressure', 'RATE_LIMIT', true, { status: 429 });
      return { route: route.id };
    },
  );
  assert.deepEqual(calls, ['gemini-1', 'gemini-2']);
  assert.deepEqual(result, { route: 'gemini-2' });
});

test('same-account gemini 429 never spills into the shared pool', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const calls: string[] = [];
  const thrown = new ProviderCallError('rate pressure', 'RATE_LIMIT', true, { status: 429 });
  const caught = await runGeminiRouteFailover(
    [
      { id: 'gemini-1', key: 'hidden-a', orgId: 'proj-a' },
      { id: 'gemini-2', key: 'hidden-b', orgId: 'proj-a' },
    ],
    async route => {
      calls.push(route.id);
      throw thrown;
    },
  ).then(() => null, (error: any) => error);
  assert.equal(caught, thrown);
  assert.deepEqual(calls, ['gemini-1']);
});

test('gemini 429 carries its route for per-account retry scheduling', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const calls: string[] = [];
  const caught = await runGeminiRouteFailover(
    [{ id: 'gemini-2', key: 'hidden-b', orgId: 'slot-2' }],
    async route => {
      calls.push(route.id);
      throw Object.assign(new ProviderCallError('rate pressure', 'RATE_LIMIT', true, { status: 429 }), { geminiRoute: route.id });
    },
  ).then(() => null, (error: any) => error);
  assert.equal((caught as any)?.geminiRoute, 'gemini-2');
  assert.deepEqual(calls, ['gemini-2']);
});

test('A1 → A2 → B never retries the exhausted same-account sibling', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const calls: string[] = [];
  const result = await runGeminiRouteFailover(
    [
      { id: 'gemini-1', key: 'hidden-a', orgId: 'proj-a' },
      { id: 'gemini-2', key: 'hidden-b', orgId: 'proj-a' },
      { id: 'gemini-3', key: 'hidden-c', orgId: 'proj-b' },
    ],
    async route => {
      calls.push(route.id);
      if (route.id !== 'gemini-3') throw new ProviderCallError('rate pressure', 'RATE_LIMIT', true, { status: 429 });
      return { route: route.id };
    },
  );
  assert.deepEqual(calls, ['gemini-1', 'gemini-3']);
  assert.deepEqual(result, { route: 'gemini-3' });
});

test('error-carried account identity skips that account even from another route', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const calls: string[] = [];
  const thrown = Object.assign(new ProviderCallError('rate pressure', 'RATE_LIMIT', true, { status: 429 }), { geminiOrg: 'proj-b' });
  const caught = await runGeminiRouteFailover(
    [
      { id: 'gemini-1', key: 'hidden-a', orgId: 'proj-a' },
      { id: 'gemini-2', key: 'hidden-b', orgId: 'proj-b' },
    ],
    async route => {
      calls.push(route.id);
      if (route.id === 'gemini-1') throw thrown;
      return { route: route.id };
    },
  ).then(() => null, (error: any) => error);
  // The sidecar blames proj-b while gemini-1 is already tried: no eligible
  // account remains, so the original error surfaces without spending a fetch
  // against the blamed account.
  assert.equal(caught, thrown);
  assert.deepEqual(calls, ['gemini-1']);
});

test('paid semantic defaults are the production 3.5-flash-lite models on every route', async () => {
  const { DEFAULT_MULTILINGUAL_CANDIDATE_MODEL, DEFAULT_MULTILINGUAL_ADJUDICATOR_MODEL } = await import('./GeminiSemanticProvider');
  assert.equal(DEFAULT_MULTILINGUAL_CANDIDATE_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(DEFAULT_MULTILINGUAL_ADJUDICATOR_MODEL, 'gemini-3.5-flash-lite');
});

test('candidate classification uses the 3.5-flash-lite default when no model env is set', async () => {
  const restore = withModelOverrides(undefined, undefined);
  const savedAdjudication = process.env.MULTILINGUAL_ADJUDICATION_ENABLED;
  delete process.env.MULTILINGUAL_ADJUDICATION_ENABLED;
  try {
    const models: string[] = [];
    const client: SemanticModelClient = { classify: async (_prompt, model) => { models.push(model); return unrelatedResult; } };
    const provider = new GeminiSemanticProvider(client);
    await provider.collectEvidence(input, {} as any);
    assert.deepEqual(models, ['gemini-3.5-flash-lite']);
  } finally {
    restore();
    if (savedAdjudication === undefined) delete process.env.MULTILINGUAL_ADJUDICATION_ENABLED;
    else process.env.MULTILINGUAL_ADJUDICATION_ENABLED = savedAdjudication;
  }
});

test('explicit model env still wins; the key never determines the model', async () => {
  const restore = withModelOverrides('custom-candidate', 'custom-adjudicator');
  try {
    const models: string[] = [];
    const client: SemanticModelClient = { classify: async (_prompt, model) => { models.push(model); return unrelatedResult; } };
    const provider = new GeminiSemanticProvider(client);
    await provider.collectEvidence(input, {} as any);
    assert.deepEqual(models, ['custom-candidate']);
  } finally {
    restore();
  }
});

test('adjudication second pass uses the configured adjudicator model', async () => {
  const restore = withModelOverrides(undefined, 'custom-adjudicator');
  process.env.MULTILINGUAL_ADJUDICATION_ENABLED = 'true';
  try {
    const models: string[] = [];
    const low = { ...unrelatedResult, confidence: 10 };
    const client: SemanticModelClient = { classify: async (_prompt, model) => { models.push(model); return low; } };
    const provider = new GeminiSemanticProvider(client);
    await provider.collectEvidence(input, {} as any);
    assert.deepEqual(models, ['gemini-3.5-flash-lite', 'custom-adjudicator']);
  } finally {
    restore();
    delete process.env.MULTILINGUAL_ADJUDICATION_ENABLED;
  }
});

test('key failover threads one model value across routes', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const seen: Array<[string, string]> = [];
  const model = 'gemini-2.5-flash-lite';
  const result = await runGeminiRouteFailover(
    [
      { id: 'gemini-1', key: 'hidden-a', orgId: 'slot-1' },
      { id: 'gemini-2', key: 'hidden-b', orgId: 'slot-2' },
    ],
    async route => {
      seen.push([route.id, model]);
      if (route.id === 'gemini-1') throw new ProviderCallError('connection reset', 'TRANSIENT', true);
      return { route: route.id, model };
    },
  );
  assert.deepEqual(seen, [['gemini-1', model], ['gemini-2', model]]);
  assert.deepEqual(result, { route: 'gemini-2', model });
});

test('cooling shared account is skipped before any API path: A1/A2 cooling, B served', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const calls: string[] = [];
  const result = await runGeminiRouteFailover(
    [
      { id: 'gemini-1', key: 'hidden-a', orgId: 'proj-a' },
      { id: 'gemini-2', key: 'hidden-b', orgId: 'proj-a' },
      { id: 'gemini-3', key: 'hidden-c', orgId: 'proj-b' },
    ],
    async route => {
      calls.push(route.id);
      return { route: route.id };
    },
    { isOrgCooling: orgId => orgId === 'proj-a' },
  );
  assert.deepEqual(calls, ['gemini-3']);
  assert.deepEqual(result, { route: 'gemini-3' });
});

test('resolveCoolingGeminiOrgs maps persisted windows to a cooling set, failing open', async () => {
  const { resolveCoolingGeminiOrgs } = await import('./GeminiSemanticProvider');
  const now = Date.now();
  assert.deepEqual(
    [...await resolveCoolingGeminiOrgs(['proj-a', 'proj-b'], async org => (org === 'proj-a' ? now + 60_000 : undefined), now)],
    ['proj-a']
  );
  assert.deepEqual(
    [...await resolveCoolingGeminiOrgs(['proj-a'], async () => { throw new Error('ledger down'); }, now)],
    []
  );
});

test('production defaults adjudicate low-confidence results with two 3.5-flash-lite calls', async () => {
  const restore = withModelOverrides(undefined, undefined);
  process.env.MULTILINGUAL_ADJUDICATION_ENABLED = 'true';
  try {
    const calls: Array<{ prompt: string; model: string }> = [];
    const low = { ...unrelatedResult, confidence: 10 };
    const client: SemanticModelClient = { classify: async (prompt, model) => { calls.push({ prompt, model }); return low; } };
    const provider = new GeminiSemanticProvider(client);
    await provider.collectEvidence(input, {} as any);
    assert.equal(calls.length, 2, 'candidate + adjudication passes must both run on identical defaults');
    assert.ok(calls[0].prompt.includes('"task":"CANDIDATE"'));
    assert.ok(calls[1].prompt.includes('"task":"ADJUDICATION"'));
    assert.deepEqual(calls.map(call => call.model), ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
  } finally {
    restore();
    delete process.env.MULTILINGUAL_ADJUDICATION_ENABLED;
  }
});

test('404 fallback to the adjudicator model still skips a redundant second pass', async () => {
  const restore = withModelOverrides('gone-model', 'other-model');
  process.env.MULTILINGUAL_ADJUDICATION_ENABLED = 'true';
  try {
    const models: string[] = [];
    const low = { ...unrelatedResult, confidence: 10 };
    const client: SemanticModelClient = {
      classify: async (_prompt, model) => {
        models.push(model);
        if (models.length === 1) throw new ProviderCallError('model unavailable', 'PERMANENT_INPUT', false, { status: 404 });
        return low;
      },
    };
    const provider = new GeminiSemanticProvider(client);
    await provider.collectEvidence(input, {} as any);
    assert.deepEqual(models, ['gone-model', 'other-model']);
  } finally {
    restore();
    delete process.env.MULTILINGUAL_ADJUDICATION_ENABLED;
  }
});

test('caller cancellation stops Gemini route failover before another route', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const controller = new AbortController();
  const calls: string[] = [];
  await assert.rejects(runGeminiRouteFailover(
    [{ id: 'gemini-1', key: 'hidden-a' }, { id: 'gemini-2', key: 'hidden-b' }],
    async route => {
      calls.push(route.id);
      controller.abort();
      throw new ProviderCallError('cancelled', 'CANCELLED', true);
    },
    { signal: controller.signal },
  ), (error: any) => error instanceof ProviderCallError && error.errorClass === 'CANCELLED');
  assert.deepEqual(calls, ['gemini-1']);
});

test('an already-aborted Gemini caller starts no route', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  let calls = 0;
  await assert.rejects(runGeminiRouteFailover(
    [{ id: 'gemini-1', key: 'hidden-a' }, { id: 'gemini-2', key: 'hidden-b' }],
    async () => { calls++; return {}; },
    { signal: AbortSignal.abort() },
  ), (error: any) => error instanceof ProviderCallError && error.errorClass === 'CANCELLED');
  assert.equal(calls, 0);
});

test('an already-expired Gemini caller is a TIMEOUT, not a cancellation', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  let calls = 0;
  const deadline = Object.assign(new Error('deadline'), { errorClass: 'TIMEOUT', retryable: true });
  await assert.rejects(runGeminiRouteFailover(
    [{ id: 'gemini-1', key: 'hidden-a' }, { id: 'gemini-2', key: 'hidden-b' }],
    async () => { calls++; return {}; },
    { signal: AbortSignal.abort(deadline) },
  ), (error: any) => error instanceof ProviderCallError && error.errorClass === 'TIMEOUT');
  assert.equal(calls, 0);
});

test('expired Gemini keys ahead of the healthy route do not exhaust the route budget', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const routes = [
    { id: 'gemini-1', key: 'dead-1', orgId: 'proj-1' },
    { id: 'gemini-2', key: 'dead-2', orgId: 'proj-2' },
    { id: 'gemini-3', key: 'dead-3', orgId: 'proj-3' },
    { id: 'gemini-4', key: 'dead-4', orgId: 'proj-4' },
    { id: 'gemini-5', key: 'live-key', orgId: 'proj-5' },
  ];
  const budget = { remaining: 3, limit: 3, providerAttempts: {} as Record<string, number> };
  const order: string[] = [];
  const result = await runGeminiRouteFailover(routes, async route => {
    order.push(route.id);
    if (route.id !== 'gemini-5') throw classifyProviderError(Object.assign(new Error('unauthorized'), { status: 401 }));
    return { route: route.id };
  }, { budget });
  assert.deepEqual(result, { route: 'gemini-5' });
  assert.deepEqual(order, ['gemini-1', 'gemini-2', 'gemini-3', 'gemini-4', 'gemini-5']);
  assert.equal(budget.remaining, 2);
  assert.equal(budget.providerAttempts.gemini, 1);
});

test('route-scoped credential failure retries sibling keys and independent accounts', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const calls: string[] = [];
  const result = await runGeminiRouteFailover(
    [
      { id: 'gemini-1', key: 'hidden-a', orgId: 'proj-a' },
      { id: 'gemini-2', key: 'hidden-b', orgId: 'proj-a' },
      { id: 'gemini-3', key: 'hidden-c', orgId: 'proj-b' },
    ],
    async route => {
      calls.push(route.id);
      if (route.id === 'gemini-1') throw classifyProviderError(Object.assign(new Error('unauthorized'), { status: 401 }));
      return { route: route.id };
    },
  );
  // A rejected credential invalidates only that key; its sibling is still
  // valid and must serve instead of being suppressed by the shared label.
  assert.deepEqual(calls, ['gemini-1', 'gemini-2']);
  assert.deepEqual(result, { route: 'gemini-2' });
});

test('mixed dead-key and transient Gemini failures do not arm the credential park', async () => {
  const { runGeminiRouteFailover } = await import('./GeminiSemanticProvider');
  const calls: string[] = [];
  const routes = [
    { id: 'gemini-1', key: 'dead-a', orgId: 'proj-a' },
    { id: 'gemini-2', key: 'dead-b', orgId: 'proj-b' },
    { id: 'gemini-3', key: 'transient-a', orgId: 'proj-c' },
    { id: 'gemini-4', key: 'transient-b', orgId: 'proj-d' },
    { id: 'gemini-5', key: 'healthy', orgId: 'proj-e' },
  ];
  await assert.rejects(runGeminiRouteFailover(routes, async route => {
    calls.push(route.id);
    if (route.id === 'gemini-1' || route.id === 'gemini-2') {
      throw classifyProviderError(Object.assign(new Error('unauthorized'), { status: 401 }));
    }
    throw classifyProviderError(Object.assign(new Error('upstream unavailable'), { status: 503 }));
  }, { maxAttempts: 2 }), (error: any) => {
    const typed = error as any;
    assert.ok(error instanceof ProviderCallError);
    assert.equal(typed.providerReasons?.includes('SEMANTIC_PROVIDER_ATTEMPT_BUDGET_EXHAUSTED'), true);
    assert.notEqual(typed.providerCapacityExhausted, true, 'transient failures must not park credentials');
    assert.equal(typed.retryAt, undefined);
    return true;
  });
  assert.deepEqual(calls, ['gemini-1', 'gemini-2', 'gemini-3', 'gemini-4'],
    'the healthy route is not started after the attempt budget is consumed');
});
