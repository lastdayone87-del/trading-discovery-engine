import test from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs';
import { executeProviderCall, classifyProviderError, ProviderCallError, decideGeminiCapacity, isGeminiCapacityDeferral, isGeminiScaleGateDeferral, resolveGeminiRouteId, extractGoogleQuotaFailure, parseProviderRetryDelayMs, nextPacificMidnightMs, providerCooldownExpiryMs, acquireGeminiAccountLock, acquireGeminiCapacity, settleAbandonedGeminiCall, type ProviderCallEvent } from './providerResilience';

test('successful calls emit bounded, payload-free cost telemetry',async()=>{const events:ProviderCallEvent[]=[];const result=await executeProviderCall({context:{provider:'fake',operation:'read',actualCost:3,requestId:'r',runId:'run-1',jobId:'job-1',requestMetadata:{regionCode:'FR',relevanceLanguage:'fr'},attempt:2},timeoutMs:50,call:async()=>({secret:'not logged'}),emit:async e=>{events.push(e)}});assert.equal(result.secret,'not logged');assert.equal(events[0].status,'SUCCESS');assert.equal(events[0].actualCost,3);assert.equal(events[0].requestId,'r');assert.equal(events[0].runId,'run-1');assert.equal(events[0].jobId,'job-1');assert.deepEqual(events[0].requestMetadata,{regionCode:'FR',relevanceLanguage:'fr'});assert.equal(events[0].attempt,2);assert.equal(JSON.stringify(events).includes('not logged'),false)});
test('deadline aborts a fake provider and produces a retryable typed timeout',async()=>{const events:ProviderCallEvent[]=[];await assert.rejects(executeProviderCall({context:{provider:'fake',operation:'hang'},timeoutMs:10,call:signal=>new Promise((_r,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')))),emit:async e=>{events.push(e)}}),(e:any)=>e instanceof ProviderCallError&&e.errorClass==='TIMEOUT'&&e.retryable);assert.equal(events[0].status,'TIMEOUT')});
test('deadline settles even when the provider promise ignores its abort signal',async()=>{const events:ProviderCallEvent[]=[];let release:((value:unknown)=>void)|undefined;const hung=new Promise(resolve=>{release=resolve});const started=Date.now();await assert.rejects(executeProviderCall({context:{provider:'fake',operation:'ignores-abort'},timeoutMs:25,call:()=>hung,emit:async e=>{events.push(e)}}),(e:any)=>e instanceof ProviderCallError&&e.errorClass==='TIMEOUT'&&e.retryable);assert.ok(Date.now()-started<500,'deadline must not wait for the underlying SDK promise');assert.equal(events[0].status,'TIMEOUT');release?.({late:true});await new Promise(resolve=>setTimeout(resolve,10));});
test('a caller-supplied TIMEOUT abort keeps its class instead of collapsing to CANCELLED',async()=>{const events:ProviderCallEvent[]=[];const controller=new AbortController();await assert.rejects(executeProviderCall({context:{provider:'fake',operation:'read'},timeoutMs:500,signal:controller.signal,call:signal=>new Promise((_resolve,reject)=>{signal.addEventListener('abort',()=>reject(new Error('caller aborted')));controller.abort({errorClass:'TIMEOUT'});}),emit:async event=>{events.push(event)}}),(error:any)=>error instanceof ProviderCallError&&error.errorClass==='TIMEOUT'&&error.retryable);assert.equal(events[0].status,'TIMEOUT')});
test('rate-limit classification preserves provider diagnostics',()=>{const source=Object.assign(new Error('YouTube HTTP 429 RESOURCE_EXHAUSTED (RATE_LIMIT_EXCEEDED)'),{status:429,quotaExceeded:false,providerReasons:['RATE_LIMIT_EXCEEDED']});const error=classifyProviderError(source);assert.equal(error.status,429);assert.equal(error.quotaExceeded,false);assert.deepEqual(error.providerReasons,['RATE_LIMIT_EXCEEDED']);assert.equal(error.cause,source)});
test('permanent input classification preserves safe status metadata',()=>{const source=Object.assign(new Error('bad request'),{status:400,providerReasons:['INVALID_ARGUMENT']});const error=classifyProviderError(source);assert.equal(error.errorClass,'PERMANENT_INPUT');assert.equal(error.status,400);assert.deepEqual(error.providerReasons,['INVALID_ARGUMENT']);assert.equal(error.retryable,false)});
test('cancellation and retry classes are deterministic',()=>{assert.equal(classifyProviderError(Object.assign(new Error('x'),{status:429})).errorClass,'RATE_LIMIT');assert.equal(classifyProviderError(Object.assign(new Error('x'),{status:400})).retryable,false);assert.equal(classifyProviderError(Object.assign(new Error('x'),{status:503})).errorClass,'TRANSIENT')});

test('telemetry sink failure cannot convert provider success into failure',async()=>{const result=await executeProviderCall({context:{provider:'fake',operation:'read'},timeoutMs:50,call:async()=>({ok:true}),emit:async()=>{throw new Error('telemetry unavailable')}});assert.equal(result.ok,true)});

test('vocabulary is deferred during recent Gemini rate pressure',()=>{const now=1_000_000;const decision=decideGeminiCapacity('vocabulary-extraction',{nowMs:now,lastRateLimitAtMs:now-1_000},{globalMinIntervalMs:6_000,semanticRateLimitCooldownMs:90_000,vocabularyRateLimitSuppressionMs:900_000,vocabularySemanticQuietMs:120_000,vocabularyMinIntervalMs:30_000,maxInlineWaitMs:8_000});assert.equal(decision.action,'DEFER');assert.equal(decision.reasonCode,'VOCABULARY_DEFERRED_RATE_PRESSURE')});

test('vocabulary yields to recent semantic classification even without a rate limit',()=>{const now=1_000_000;const decision=decideGeminiCapacity('vocabulary-extraction',{nowMs:now,lastSemanticAtMs:now-30_000},{globalMinIntervalMs:6_000,semanticRateLimitCooldownMs:90_000,vocabularyRateLimitSuppressionMs:900_000,vocabularySemanticQuietMs:120_000,vocabularyMinIntervalMs:30_000,maxInlineWaitMs:8_000});assert.equal(decision.action,'DEFER');assert.equal(decision.reasonCode,'VOCABULARY_DEFERRED_SEMANTIC_PRIORITY')});

test('semantic calls defer long rate-pressure cooldowns instead of sleeping a worker',()=>{const now=1_000_000;const decision=decideGeminiCapacity('multilingual-semantic-classification',{nowMs:now,lastRateLimitAtMs:now-30_000,lastGeminiAtMs:now-2_000},{globalMinIntervalMs:6_000,semanticRateLimitCooldownMs:90_000,vocabularyRateLimitSuppressionMs:900_000,vocabularySemanticQuietMs:120_000,vocabularyMinIntervalMs:30_000,maxInlineWaitMs:8_000});assert.equal(decision.action,'DEFER');assert.equal(decision.reasonCode,'SEMANTIC_DEFERRED_RATE_PRESSURE');assert.equal(decision.waitMs,0)});

test('semantic calls may wait briefly for global spacing',()=>{const now=1_000_000;const decision=decideGeminiCapacity('multilingual-semantic-classification',{nowMs:now,lastGeminiAtMs:now-2_000},{globalMinIntervalMs:6_000,semanticRateLimitCooldownMs:90_000,vocabularyRateLimitSuppressionMs:900_000,vocabularySemanticQuietMs:120_000,vocabularyMinIntervalMs:30_000,maxInlineWaitMs:8_000});assert.equal(decision.action,'WAIT');assert.equal(decision.waitMs,4_000)});

test('vocabulary defers long capacity waits instead of occupying a worker',()=>{const now=1_000_000;const decision=decideGeminiCapacity('vocabulary-extraction',{nowMs:now,lastVocabularyAtMs:now-5_000},{globalMinIntervalMs:6_000,semanticRateLimitCooldownMs:90_000,vocabularyRateLimitSuppressionMs:900_000,vocabularySemanticQuietMs:120_000,vocabularyMinIntervalMs:30_000,maxInlineWaitMs:8_000});assert.equal(decision.action,'DEFER');assert.equal(decision.reasonCode,'VOCABULARY_DEFERRED_CAPACITY_WAIT')});

test('semantic calls run once cooldown and global spacing are clear',()=>{const now=1_000_000;const decision=decideGeminiCapacity('multilingual-semantic-classification',{nowMs:now,lastRateLimitAtMs:now-100_000,lastGeminiAtMs:now-10_000},{globalMinIntervalMs:6_000,semanticRateLimitCooldownMs:90_000,vocabularyRateLimitSuppressionMs:900_000,vocabularySemanticQuietMs:120_000,vocabularyMinIntervalMs:30_000,maxInlineWaitMs:8_000});assert.equal(decision.action,'RUN');assert.equal(decision.waitMs,0)});


test('Gemini route identifiers are normalized to machine-owned slots',()=>{
  assert.equal(resolveGeminiRouteId(undefined),'gemini-1');
  assert.equal(resolveGeminiRouteId('gemini-4'),'gemini-4');
  assert.equal(resolveGeminiRouteId('GEMINI_API_KEY_4'),'gemini-1');
  assert.equal(resolveGeminiRouteId('gemini-0'),'gemini-1');
  assert.equal(resolveGeminiRouteId('gemini-4;DROP'),'gemini-1');
});

test('Gemini capacity queries are account-scoped and never use one global lock',()=>{
  const source=readFileSync('server/providerResilience.ts','utf8');
  // Phase 4: independent Google projects must not pace each other. Pacing,
  // cooldown, and the token bucket all read strict geminiOrg tags.
  assert.match(source,/request_metadata->>'geminiOrg'=\$1/);
  assert.match(source,/request_metadata->>'geminiOrg'=\$2/);
  assert.match(source,/pg_try_advisory_lock\(\$1,hashtext\(\$2\)\)/);
  assert.doesNotMatch(source,/pg_try_advisory_lock\(\$1\) AS acquired/);
  // Every SELECT path must be scoped, not just one representative query.
  const templates=source.match(/`[^`]*provider_call_events[^`]*`/g)||[];
  const reads=templates.filter(sql=>/SELECT/i.test(sql));
  assert.ok(reads.length>=5,'expected the account-scoped ledger reads');
  for(const sql of reads)assert.match(sql,/request_metadata->>'geminiOrg'/,'unscoped Gemini ledger read');
  for(const sql of reads.filter(sql=>/COUNT\(\*\)::int AS calls|operation=\$1/.test(sql))){
    assert.match(sql,/geminiCapacityDeferral/,'pacing/bucket reads must exclude deferral echoes');
  }
  assert.doesNotMatch(source,/provider='gemini' AND status='RATE_LIMITED'\s+AND occurred_at/,'cooldown read must not span every project');
});

test('Gemini capacity tagging covers every pre-call failure, not just deferral codes',()=>{
  // Lock waits, deadline aborts, and unknown pre-lease failures never reached
  // Google and must be excluded from pacing/bucket reads.
  assert.equal(isGeminiCapacityDeferral('gemini',false),true);
  // Once the provider call starts, quota is spent even if it then fails.
  assert.equal(isGeminiCapacityDeferral('gemini',true),false);
  assert.equal(isGeminiCapacityDeferral('groq',false),false);
});

test('the scale gate excludes only reason-coded capacity deferrals',()=>{
  // A lock-wait/deadline timeout has no deferral reason. It must stay in the
  // gate denominator so higher concurrency cannot hide its own contention.
  assert.equal(isGeminiScaleGateDeferral('gemini',false,new ProviderCallError('lock wait timed out','TIMEOUT',true)),false);
  const rateDeferred=new ProviderCallError('deferred','TRANSIENT',true,{providerReasons:['SEMANTIC_DEFERRED_RATE_PRESSURE']});
  const bucketDeferred=new ProviderCallError('bucket empty','TRANSIENT',true,{providerReasons:['GEMINI_ORG_TOKEN_BUCKET_EMPTY']});
  assert.equal(isGeminiScaleGateDeferral('gemini',false,rateDeferred),true);
  assert.equal(isGeminiScaleGateDeferral('gemini',false,bucketDeferred),true);
  // A post-call failure already spent quota and is always counted.
  assert.equal(isGeminiScaleGateDeferral('gemini',true,rateDeferred),false);
  assert.equal(isGeminiScaleGateDeferral('groq',false,rateDeferred),false);
});

test('an already-aborted caller never starts a provider call',async()=>{
  let called=0;
  const controller=new AbortController(); controller.abort();
  await assert.rejects(executeProviderCall({
    context:{provider:'fake',operation:'read'},
    timeoutMs:50,
    signal:controller.signal,
    call:async()=>{called++;return {ok:true}},
    emit:async()=>undefined,
  }),(error:any)=>error instanceof ProviderCallError&&error.errorClass==='CANCELLED');
  assert.equal(called,0);
});

test('Google daily quota failures carry the provider reset window and scope', () => {
  const message = JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '61986.75s' },
      ],
    },
  });
  const now = 1_000_000;
  const error = classifyProviderError(Object.assign(new Error(message), { status: 429 }), now);
  assert.equal(error.errorClass, 'RATE_LIMIT');
  assert.equal(error.retryable, true);
  assert.equal(error.quotaScope, 'DAILY');
  assert.equal(error.retryAfterMs, 61_986_750);
  assert.equal(error.cooldownUntilMs, now + 61_986_750);
  assert.equal(error.quotaId, 'GenerateRequestsPerDayPerProjectPerModel-FreeTier');
  assert.ok(error.providerReasons?.includes('PROVIDER_QUOTA_DAILY'));
});

test('daily quota without RetryInfo falls back to the next Pacific midnight', () => {
  const message = JSON.stringify({
    error: {
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
      ],
    },
  });
  // Nov 7 2026 12:00 UTC is 04:00 PST; the next Pacific midnight is 08:00 UTC.
  const now = Date.UTC(2026, 10, 7, 12, 0, 0);
  const error = classifyProviderError(Object.assign(new Error(message), { status: 429 }), now);
  assert.equal(error.cooldownUntilMs, Date.UTC(2026, 10, 8, 8, 0, 0));
});

test('next Pacific midnight is stable across both DST transitions', () => {
  assert.equal(nextPacificMidnightMs(Date.UTC(2026, 2, 7, 12)), Date.UTC(2026, 2, 8, 8));
  assert.equal(nextPacificMidnightMs(Date.UTC(2026, 2, 8, 12)), Date.UTC(2026, 2, 9, 7));
  assert.equal(nextPacificMidnightMs(Date.UTC(2026, 9, 31, 12)), Date.UTC(2026, 10, 1, 7));
  assert.equal(nextPacificMidnightMs(Date.UTC(2026, 10, 1, 12)), Date.UTC(2026, 10, 2, 8));
});

test('retry-delay parsing accepts Google duration strings and rejects junk', () => {
  assert.equal(parseProviderRetryDelayMs('59s'), 59_000);
  assert.equal(parseProviderRetryDelayMs('61.5s'), 61_500);
  assert.equal(parseProviderRetryDelayMs(2.5), 2_500);
  assert.equal(parseProviderRetryDelayMs('soon'), undefined);
  assert.equal(parseProviderRetryDelayMs(-1), undefined);
});

test('quota extraction ignores unrelated JSON and never throws', () => {
  assert.deepEqual(extractGoogleQuotaFailure(Object.assign(new Error('plain 429'), { status: 429 })), {});
  assert.deepEqual(extractGoogleQuotaFailure({ message: '{"unrelated":true}' }), {});
  assert.deepEqual(extractGoogleQuotaFailure(null), {});
});

test('persisted cooldowns honor the longer provider-declared expiry', () => {
  const occurredAt = '2026-11-07T12:00:00.000Z';
  const occurredMs = Date.parse(occurredAt);
  assert.equal(providerCooldownExpiryMs(occurredAt, occurredMs + 3_600_000, 90_000, occurredMs + 1_000), occurredMs + 3_600_000);
  assert.equal(providerCooldownExpiryMs(occurredAt, null, 90_000, occurredMs + 1_000), occurredMs + 90_000);
  assert.equal(providerCooldownExpiryMs(occurredAt, '', 90_000, occurredMs + 120_000), undefined);
  assert.equal(providerCooldownExpiryMs(null, null, 90_000, occurredMs), undefined);
});

test('a declared daily cooldown defers semantic Gemini calls instead of pacing them', () => {
  const now = 1_000_000;
  const config = { globalMinIntervalMs: 6_000, semanticRateLimitCooldownMs: 90_000, vocabularyRateLimitSuppressionMs: 900_000, vocabularySemanticQuietMs: 120_000, vocabularyMinIntervalMs: 30_000, maxInlineWaitMs: 8_000 };
  const decision = decideGeminiCapacity('multilingual-semantic-classification', {
    nowMs: now,
    lastRateLimitAtMs: now - 200_000,
    rateLimitCooldownUntilMs: now + 3_600_000,
  }, config);
  assert.equal(decision.action, 'DEFER');
  assert.equal(decision.reasonCode, 'SEMANTIC_DEFERRED_RATE_PRESSURE');
});

test('a declared daily cooldown also suppresses vocabulary extraction', () => {
  const now = 1_000_000;
  const config = { globalMinIntervalMs: 6_000, semanticRateLimitCooldownMs: 90_000, vocabularyRateLimitSuppressionMs: 900_000, vocabularySemanticQuietMs: 120_000, vocabularyMinIntervalMs: 30_000, maxInlineWaitMs: 8_000 };
  const decision = decideGeminiCapacity('vocabulary-extraction', {
    nowMs: now,
    lastRateLimitAtMs: now - 10_000_000,
    rateLimitCooldownUntilMs: now + 3_600_000,
  }, config);
  assert.equal(decision.action, 'DEFER');
  assert.equal(decision.reasonCode, 'VOCABULARY_DEFERRED_RATE_PRESSURE');
});

test('non-quota YouTube 403 stays transient while semantic credential 403 is route-scoped', () => {
  const youtube = classifyProviderError(Object.assign(new Error('YouTube HTTP 403 forbidden'), { status: 403 }), Date.now(), 'youtube');
  assert.equal(youtube.errorClass, 'TRANSIENT');
  assert.equal(youtube.routeScoped, false);
  const gemini = classifyProviderError(Object.assign(new Error('permission denied'), { status: 403 }), Date.now(), 'gemini');
  assert.equal(gemini.errorClass, 'TRANSIENT');
  assert.equal(gemini.retryable, true);
  assert.equal(gemini.routeScoped, true);
  assert.ok(gemini.providerReasons?.includes('PROVIDER_ROUTE_UNAUTHORIZED'));
});

test('transient-looking 400/404/422 messages stay retryable', () => {
  for (const status of [400, 404, 422]) {
    const error = classifyProviderError(Object.assign(new Error('upstream is temporarily unavailable'), { status }));
    assert.equal(error.errorClass, 'TRANSIENT', `status ${status} must stay transient`);
    assert.equal(error.retryable, true);
  }
  const permanent = classifyProviderError(Object.assign(new Error('bad argument'), { status: 400 }));
  assert.equal(permanent.errorClass, 'PERMANENT_INPUT');
  assert.equal(permanent.retryable, false);
});

test('a short declared retry delay never shortens the fixed semantic cooldown', () => {
  const now = 1_000_000;
  const config = { globalMinIntervalMs: 6_000, semanticRateLimitCooldownMs: 90_000, vocabularyRateLimitSuppressionMs: 900_000, vocabularySemanticQuietMs: 120_000, vocabularyMinIntervalMs: 30_000, maxInlineWaitMs: 8_000, semanticMaxInlineWaitMs: 8_000 };
  const decision = decideGeminiCapacity('multilingual-semantic-classification', {
    nowMs: now,
    lastRateLimitAtMs: now,
    rateLimitCooldownUntilMs: now + 5_000,
  }, config);
  // The 5s declared delay is shorter than the fixed 90s window. Before the
  // fix this returned WAIT(5s); it must stay deferred for the full window.
  assert.equal(decision.action, 'DEFER');
  assert.equal(decision.reasonCode, 'SEMANTIC_DEFERRED_RATE_PRESSURE');
});

test('an expired daily quota is not extended by the generic cooldown clocks', () => {
  const now = 1_000_000;
  const config = { globalMinIntervalMs: 6_000, semanticRateLimitCooldownMs: 90_000, vocabularyRateLimitSuppressionMs: 900_000, vocabularySemanticQuietMs: 120_000, vocabularyMinIntervalMs: 30_000, maxInlineWaitMs: 8_000, semanticMaxInlineWaitMs: 8_000 };
  const semantic = decideGeminiCapacity('multilingual-semantic-classification', {
    nowMs: now,
    lastRateLimitAtMs: now - 20_000,
    rateLimitCooldownUntilMs: now - 1_000,
    rateLimitQuotaScope: 'DAILY',
  }, config);
  assert.equal(semantic.action, 'RUN');
  const vocabulary = decideGeminiCapacity('vocabulary-extraction', {
    nowMs: now,
    lastRateLimitAtMs: now - 20_000,
    rateLimitCooldownUntilMs: now - 1_000,
    rateLimitQuotaScope: 'DAILY',
  }, config);
  assert.equal(vocabulary.action, 'RUN');
});

test('a per-minute declared reset still applies when it extends past the fixed cooldown', () => {
  const now = 1_000_000;
  const config = { globalMinIntervalMs: 6_000, semanticRateLimitCooldownMs: 90_000, vocabularyRateLimitSuppressionMs: 900_000, vocabularySemanticQuietMs: 120_000, vocabularyMinIntervalMs: 30_000, maxInlineWaitMs: 8_000, semanticMaxInlineWaitMs: 8_000 };
  const decision = decideGeminiCapacity('multilingual-semantic-classification', {
    nowMs: now,
    lastRateLimitAtMs: now - 10_000,
    rateLimitCooldownUntilMs: now + 120_000,
    rateLimitQuotaScope: 'MINUTE',
  }, config);
  assert.equal(decision.action, 'DEFER');
});


test('Gemini advisory-lock polling releases pooled connections during backoff', async () => {
  let active = 0, maxActive = 0, connects = 0;
  const events: string[] = [];
  const db = {
    connect: async () => {
      connects += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      const connectionNumber = connects;
      events.push(`connect:${connectionNumber}`);
      return {
        query: async (query: any) => {
          const text = typeof query === 'string' ? query : String(query?.text || '');
          if (text.includes('pg_try_advisory_lock')) return { rows: [{ acquired: connectionNumber >= 3 }] };
          return { rows: [] };
        },
        release: (destroy?: boolean) => {
          active -= 1;
          events.push(`release:${connectionNumber}:${destroy ? 'destroy' : 'normal'}`);
        },
      };
    },
  };
  const client = await acquireGeminiAccountLock(db, 'proj-a', undefined, Date.now() + 5000, { pollMs: 1, maxPollMs: 2 });
  assert.ok(client, 'third poll should acquire the lock');
  assert.equal(connects, 3);
  assert.equal(maxActive, 1, 'a waiting caller must not pin a second pooled connection');
  assert.deepEqual(events, ['connect:1', 'release:1:normal', 'connect:2', 'release:2:normal', 'connect:3']);
  client.release();
});

test('timed-out Gemini lease stays held until the abandoned call settles and records late success', async () => {
  let resolveCall!: (value: unknown) => void;
  const abandoned = new Promise(resolve => { resolveCall = resolve; });
  let released = 0;
  let recorded: ProviderCallEvent | undefined;
  const lease = {
    recordLateCompletion: async (event: ProviderCallEvent) => { recorded = event; },
    release: async () => { released += 1; },
  };
  const timeoutEvent: ProviderCallEvent = {
    id: 'timeout-1', provider: 'gemini', operation: 'multilingual-semantic-classification',
    attempt: 1, status: 'TIMEOUT', latencyMs: 25, reservedCost: 0, actualCost: 0,
    errorClass: 'TIMEOUT', policyVersion: 'provider-resilience-v1',
    occurredAt: new Date().toISOString(), requestMetadata: { geminiOrg: 'proj-a' },
  };
  const settling = settleAbandonedGeminiCall({
    lease, abandoned, timeoutEvent, startedAtMs: Date.now() - 50,
    provider: 'gemini', actualCost: () => 7, cleanupTimeoutMs: 100,
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(released, 0, 'lease must remain held while the abandoned upstream call is pending');
  assert.equal(recorded, undefined);
  resolveCall({ late: true });
  await settling;
  assert.equal(released, 1);
  assert.equal(recorded?.status, 'TIMEOUT', 'caller-observed timeout status is preserved');
  assert.equal(recorded?.actualCost, 7, 'late token/cost usage is recorded');
  assert.equal(recorded?.requestMetadata?.lateCompletion, 'true');
  assert.equal(recorded?.requestMetadata?.lateOutcome, 'SUCCESS');
});

test('late abandoned-call failure records its error class and still releases the lease', async () => {
  let rejectCall!: (error: unknown) => void;
  const abandoned = new Promise((_resolve, reject) => { rejectCall = reject; });
  let released = 0;
  let recorded: ProviderCallEvent | undefined;
  const lease = {
    recordLateCompletion: async (event: ProviderCallEvent) => { recorded = event; },
    release: async () => { released += 1; },
  };
  const timeoutEvent: ProviderCallEvent = {
    id: 'timeout-2', provider: 'gemini', operation: 'multilingual-semantic-classification',
    attempt: 1, status: 'TIMEOUT', latencyMs: 25, reservedCost: 0, actualCost: 0,
    errorClass: 'TIMEOUT', policyVersion: 'provider-resilience-v1',
    occurredAt: new Date().toISOString(), requestMetadata: { geminiOrg: 'proj-a' },
  };
  const settling = settleAbandonedGeminiCall({
    lease, abandoned, timeoutEvent, startedAtMs: Date.now() - 50,
    provider: 'gemini', actualCost: () => 9, cleanupTimeoutMs: 100,
  });
  rejectCall(Object.assign(new Error('upstream unavailable'), { status: 503 }));
  await settling;
  assert.equal(released, 1);
  assert.equal(recorded?.status, 'TIMEOUT');
  assert.equal(recorded?.actualCost, 0, 'failed abandoned call consumes no recorded actual cost');
  assert.equal(recorded?.requestMetadata?.lateOutcome, 'ERROR');
  assert.equal(recorded?.requestMetadata?.lateErrorClass, 'TRANSIENT');
});

test('late outcome persistence failure still releases the Gemini lease', async () => {
  let recorded = 0, released = 0;
  const settling = settleAbandonedGeminiCall({
    lease: {
      recordLateCompletion: async () => { recorded += 1; throw new Error('ledger unavailable'); },
      release: async () => { released += 1; },
    },
    abandoned: Promise.resolve('late'),
    timeoutEvent: {
      id: 'timeout-3', provider: 'gemini', operation: 'read', attempt: 1, status: 'TIMEOUT',
      latencyMs: 1, reservedCost: 0, actualCost: 0, errorClass: 'TIMEOUT',
      policyVersion: 'provider-resilience-v1', occurredAt: new Date().toISOString(),
    },
    startedAtMs: Date.now(), provider: 'gemini', actualCost: () => 0, cleanupTimeoutMs: 50,
  });
  await settling;
  assert.equal(recorded, 1);
  assert.equal(released, 1);
});

test('an abandoned Gemini call that never settles releases the lease at the hard bound', async () => {
  let recorded = 0, released = 0;
  const neverSettles = new Promise(() => undefined);
  const startedAt = Date.now();
  await settleAbandonedGeminiCall({
    lease: {
      recordLateCompletion: async () => { recorded += 1; },
      release: async () => { released += 1; },
    },
    abandoned: neverSettles,
    timeoutEvent: {
      id: 'timeout-4', provider: 'gemini', operation: 'read', attempt: 1, status: 'TIMEOUT',
      latencyMs: 1, reservedCost: 0, actualCost: 0, errorClass: 'TIMEOUT',
      policyVersion: 'provider-resilience-v1', occurredAt: new Date().toISOString(),
    },
    startedAtMs: startedAt, provider: 'gemini', actualCost: () => 0,
    cleanupTimeoutMs: 50, maxLeaseHoldMs: 25,
  });
  assert.equal(released, 1, 'lease must be released even if the SDK promise hangs forever');
  assert.equal(recorded, 0, 'no late completion exists to record');
  assert.ok(Date.now() - startedAt < 1000, 'hard bound must end the hold promptly');
});

test('failed initial Gemini timeout insert keeps the lock, records late completion on a fresh connection, and destroys the unsafe session', async () => {
  const lockSession = {
    queries: [] as string[],
    releaseArgs: [] as Array<boolean | undefined>,
    async query(input: any) {
      const text = typeof input === 'string' ? input : String(input?.text || '');
      this.queries.push(text);
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      if (text.includes('pg_advisory_unlock')) return { rows: [] };
      if (text.includes('INSERT INTO provider_call_events')) {
        // Simulate the deadline aborting the initial timeout-event insert while
        // its query may still be running on the lock-holding session.
        const error = new Error('persistence deadline exceeded');
        error.name = 'AbortError';
        throw error;
      }
      return { rows: [] };
    },
    release(destroy?: boolean) { this.releaseArgs.push(destroy); },
  };
  const lateRows: unknown[][] = [];
  const telemetrySession = {
    releaseArgs: [] as Array<boolean | undefined>,
    async query(input: any) {
      const text = typeof input === 'string' ? input : String(input?.text || '');
      if (text.includes('INSERT INTO provider_call_events')) {
        lateRows.push(input?.values ?? []);
        return { rows: [] };
      }
      return { rows: [] };
    },
    release(destroy?: boolean) { this.releaseArgs.push(destroy); },
  };
  const connections = [lockSession];
  let primaryConnects = 0;
  let recoveryConnects = 0;
  const fakeDb = {
    connect: async () => {
      primaryConnects += 1;
      return connections.shift();
    },
  };
  const recoveryDb = {
    connect: async () => {
      recoveryConnects += 1;
      return telemetrySession;
    },
  };
  let resolveAbandoned!: (value: unknown) => void;
  const events: ProviderCallEvent[] = [];
  await assert.rejects(
    executeProviderCall({
      context: {
        provider: 'gemini',
        operation: 'multilingual-semantic-classification',
        requestMetadata: { geminiOrg: 'proj-a' },
      },
      timeoutMs: 25,
      capacityLeaseFactory: (context, signal, deadline) =>
        acquireGeminiCapacity(context, signal, deadline, {
          getDb: async () => fakeDb,
          getRecoveryDb: async () => recoveryDb,
        }),
      call: () => new Promise(resolve => { resolveAbandoned = resolve; }),
      emit: async event => { events.push(event); },
    }),
    (error: any) => error instanceof ProviderCallError && error.errorClass === 'TIMEOUT',
  );
  assert.equal(events[0].status, 'TIMEOUT');
  assert.equal(lockSession.releaseArgs.length, 0, 'the lock session must stay held while upstream is pending');
  assert.equal(lateRows.length, 0, 'no late row exists until the abandoned call settles');
  resolveAbandoned({ late: true });
  const deadline = Date.now() + 1000;
  while (lockSession.releaseArgs.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(lateRows.length, 1, 'late completion must be recorded after the DB recovers');
  assert.equal(lateRows[0][0], events[0].id);
  assert.match(String(lateRows[0][6]), /"lateCompletion":"true"/);
  assert.equal(telemetrySession.releaseArgs.length, 1);
  assert.notEqual(telemetrySession.releaseArgs[0], true, 'the recovery connection is healthy and returned');
  assert.equal(primaryConnects, 1, 'late telemetry must not check out from the pool holding the lock session');
  assert.equal(recoveryConnects, 1, 'late telemetry must use the dedicated recovery pool');
  assert.deepEqual(lockSession.releaseArgs, [true], 'the unsafe lock-holding session must never return to the pool');
  assert.ok(!lockSession.queries.some(text => text.includes('pg_advisory_unlock')),
    'an unsafe session must be destroyed rather than reused for unlock');
});

test('a persistOutcome after an unsafe-session failure uses the recovery pool instead of silently dropping the row', async () => {
  const lockSession = {
    queries: [] as string[],
    releaseArgs: [] as Array<boolean | undefined>,
    async query(input: any) {
      const text = typeof input === 'string' ? input : String(input?.text || '');
      this.queries.push(text);
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      if (text.includes('pg_advisory_unlock')) return { rows: [] };
      if (text.includes('INSERT INTO provider_call_events')) {
        const error = new Error('persistence deadline exceeded');
        error.name = 'AbortError';
        throw error;
      }
      return { rows: [] };
    },
    release(destroy?: boolean) { this.releaseArgs.push(destroy); },
  };
  const recoveryRows: unknown[][] = [];
  const telemetrySession = {
    releaseArgs: [] as Array<boolean | undefined>,
    async query(input: any) {
      const text = typeof input === 'string' ? input : String(input?.text || '');
      if (text.includes('INSERT INTO provider_call_events')) {
        recoveryRows.push(input?.values ?? []);
        return { rows: [] };
      }
      return { rows: [] };
    },
    release(destroy?: boolean) { this.releaseArgs.push(destroy); },
  };
  let primaryConnects = 0;
  let recoveryConnects = 0;
  const primaryDb = { connect: async () => { primaryConnects += 1; return lockSession; } };
  const recoveryDb = { connect: async () => { recoveryConnects += 1; return telemetrySession; } };
  const lease = await acquireGeminiCapacity({
    provider: 'gemini',
    operation: 'multilingual-semantic-classification',
    requestMetadata: { geminiOrg: 'proj-a' },
  }, undefined, undefined, {
    getDb: async () => primaryDb,
    getRecoveryDb: async () => recoveryDb,
  });
  assert.ok(lease, 'capacity lease must be acquired');
  const event = (id: string): ProviderCallEvent => ({
    id, provider: 'gemini', operation: 'multilingual-semantic-classification', attempt: 1,
    status: 'SUCCESS', latencyMs: 10, reservedCost: 0, actualCost: 0,
    policyVersion: 'provider-resilience-v1', occurredAt: new Date().toISOString(),
    requestMetadata: { geminiOrg: 'proj-a' },
  });
  const first = event('outcome-1');
  const second = event('outcome-2');
  await assert.rejects(lease!.persistOutcome(first));
  await lease!.persistOutcome(second);
  assert.equal(primaryConnects, 1);
  assert.equal(recoveryConnects, 1, 'later non-late outcome must use the dedicated recovery pool');
  assert.equal(recoveryRows.length, 1);
  assert.equal(recoveryRows[0][0], second.id);
  assert.equal(lockSession.queries.filter(query => query.includes('INSERT INTO provider_call_events')).length, 1,
    'the unsafe lock session must not be reused for the second insert');
  assert.equal(telemetrySession.releaseArgs.length, 1);
  assert.notEqual(telemetrySession.releaseArgs[0], true, 'the healthy recovery connection is returned normally');
  await lease!.release();
  assert.deepEqual(lockSession.releaseArgs, [true], 'the unsafe lock session must be destroyed on release');
  assert.ok(!lockSession.queries.some(query => query.includes('pg_advisory_unlock')));
});

test('a Gemini call that settles during timeout persistence still records late completion and releases once', async () => {
  let resolveCall!: (value: unknown) => void;
  let resolvePersist!: () => void;
  const persistStarted = new Promise<void>(resolve => { resolvePersist = resolve; });
  let persistCalls = 0;
  let late: ProviderCallEvent | undefined;
  let releases = 0;
  let resolvePersistGate!: () => void;
  const persistGate = new Promise<void>(resolve => { resolvePersistGate = resolve; });
  const lease = {
    persistOutcome: async (event: ProviderCallEvent) => {
      persistCalls += 1;
      assert.equal(event.status, 'TIMEOUT');
      resolvePersist();
      await persistGate;
    },
    recordLateCompletion: async (event: ProviderCallEvent) => { late = event; },
    release: async () => { releases += 1; },
  };
  const emitted: ProviderCallEvent[] = [];
  const call = executeProviderCall({
    context: {
      provider: 'gemini',
      operation: 'multilingual-semantic-classification',
      requestMetadata: { geminiOrg: 'proj-a' },
      actualCost: 11,
    },
    timeoutMs: 25,
    capacityLeaseFactory: async () => lease,
    call: () => new Promise(resolve => { resolveCall = resolve; }),
    emit: async event => { emitted.push(event); },
  });
  const rejection = assert.rejects(call,
    (error: any) => error instanceof ProviderCallError && error.errorClass === 'TIMEOUT');
  await persistStarted;
  assert.equal(persistCalls, 1);
  resolveCall({ content: 'settled during persistence' });
  // Let pendingCallSettled flip before the timeout insert returns; the old
  // post-persist check would then skip settleAbandonedGeminiCall entirely.
  await new Promise(resolve => setTimeout(resolve, 10));
  resolvePersistGate();
  await rejection;
  const deadline = Date.now() + 1000;
  while ((late === undefined || releases === 0) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(releases, 1, 'the lease must be released exactly once');
  assert.equal(late?.status, 'TIMEOUT', 'caller-visible timeout status is preserved');
  assert.equal(late?.requestMetadata?.lateCompletion, 'true');
  assert.equal(late?.requestMetadata?.lateOutcome, 'SUCCESS');
  assert.equal(late?.actualCost, 11, 'late actual cost is merged into the timeout row');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].status, 'TIMEOUT');
});

test('abandoned Gemini timeout returns without awaiting a telemetry pool checkout while the lease is retained', async () => {
  let released = 0;
  let emitStarted = 0;
  const blockedEmit = new Promise<void>(() => undefined);
  let resolveAbandoned!: (value: unknown) => void;
  const lease = {
    persistOutcome: async () => undefined,
    recordLateCompletion: async () => undefined,
    release: async () => { released += 1; },
  };
  const started = Date.now();
  await assert.rejects(
    executeProviderCall({
      context: {
        provider: 'gemini',
        operation: 'multilingual-semantic-classification',
        requestMetadata: { geminiOrg: 'proj-a' },
      },
      timeoutMs: 25,
      capacityLeaseFactory: async () => lease,
      call: () => new Promise(resolve => { resolveAbandoned = resolve; }),
      emit: () => { emitStarted += 1; return blockedEmit; },
    }),
    (error: any) => error instanceof ProviderCallError && error.errorClass === 'TIMEOUT',
  );
  assert.ok(Date.now() - started < 500,
    'TIMEOUT must not wait for another DB checkout while the lease holds the pool');
  assert.equal(emitStarted, 1, 'timeout telemetry is still dispatched in the background');
  assert.equal(released, 0, 'the lease stays held until the abandoned call settles');
  resolveAbandoned({ late: true });
  const deadline = Date.now() + 1000;
  while (released === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(released, 1);
});
