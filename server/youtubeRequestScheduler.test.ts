import test from 'node:test';
import assert from 'node:assert/strict';
import { YouTubeRequestScheduler } from './youtubeRequestScheduler';
import { isYouTubeRateLimited } from './youtube';
import { currentOfficialYouTubeQuotaOrigin, runWithOfficialYouTubeQuotaOrigin } from './officialYouTubeQuotaFence';
import { ProbeQuotaExceededError } from './quotaKeyCapShadow';
import { ProviderCallError } from './providerResilience';
import fs from 'node:fs';

test('serializes concurrent outbound calls and spaces their starts', async () => {
  let now = 0;
  const starts: number[] = [];
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 100,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    now: () => now,
    sleep: async ms => { now += ms; }
  });
  await Promise.all([
    scheduler.run(async () => { starts.push(now); }),
    scheduler.run(async () => { starts.push(now); }),
    scheduler.run(async () => { starts.push(now); })
  ]);
  assert.deepEqual(starts, [0, 100, 200]);
});

test('serves queued work by priority while preserving the active request', async () => {
  const order: string[] = [];
  let releaseActive!: () => void;
  const active = new Promise<void>(resolve => { releaseActive = resolve; });
  const scheduler = new YouTubeRequestScheduler({ minIntervalMs: 0, initialRateLimitBackoffMs: 500, maxRateLimitBackoffMs: 2_000 });
  const running = scheduler.run(async () => { await active; order.push('active'); }, undefined, 'enrichment');
  const recovery = scheduler.run(async () => { order.push('recovery'); }, undefined, 'incident-recovery');
  const enrichment = scheduler.run(async () => { order.push('enrichment'); }, undefined, 'enrichment');
  const autonomous = scheduler.run(async () => { order.push('autonomous'); }, undefined, 'autonomous');
  const manual = scheduler.run(async () => { order.push('manual'); }, undefined, 'manual');
  releaseActive();
  await Promise.all([running, recovery, enrichment, autonomous, manual]);
  assert.deepEqual(order, ['active', 'manual', 'autonomous', 'enrichment', 'recovery']);
});

test('aged enrichment cannot starve behind a continuous autonomous queue', async () => {
  let now = 0;
  const order: string[] = [];
  let releaseActive!: () => void;
  const active = new Promise<void>(resolve => { releaseActive = resolve; });
  const scheduler = new YouTubeRequestScheduler({ minIntervalMs: 1_000, initialRateLimitBackoffMs: 500, maxRateLimitBackoffMs: 2_000, starvationMs: 1_500, now: () => now, sleep: async ms => { now += ms; } });
  const running = scheduler.run(async () => { await active; order.push('active'); }, undefined, 'enrichment');
  const enrichment = scheduler.run(async () => { order.push('enrichment'); }, undefined, 'enrichment');
  const autonomous1 = scheduler.run(async () => { order.push('autonomous-1'); }, undefined, 'autonomous');
  const autonomous2 = scheduler.run(async () => { order.push('autonomous-2'); }, undefined, 'autonomous');
  const autonomous3 = scheduler.run(async () => { order.push('autonomous-3'); }, undefined, 'autonomous');
  releaseActive();
  await Promise.all([running, enrichment, autonomous1, autonomous2, autonomous3]);
  assert.deepEqual(order, ['active', 'autonomous-1', 'enrichment', 'autonomous-2', 'autonomous-3']);
});

test('starvation is re-evaluated after shared pacing delay before the next call starts', async () => {
  let now = 0;
  const order: string[] = [];
  let releaseActive!: () => void;
  const active = new Promise<void>(resolve => { releaseActive = resolve; });
  const scheduler = new YouTubeRequestScheduler({ minIntervalMs: 1_000, initialRateLimitBackoffMs: 500, maxRateLimitBackoffMs: 2_000, starvationMs: 500, now: () => now, sleep: async ms => { now += ms; } });
  const running = scheduler.run(async () => { await active; order.push('active'); }, undefined, 'enrichment');
  const enrichment = scheduler.run(async () => { order.push('enrichment'); }, undefined, 'enrichment');
  const autonomous = scheduler.run(async () => { order.push('autonomous'); }, undefined, 'autonomous');
  releaseActive();
  await Promise.all([running, enrichment, autonomous]);
  assert.deepEqual(order, ['active', 'enrichment', 'autonomous']);
});

test('provider rate limiting does not impose shared exponential cooldown', async () => {
  let now = 0;
  const starts: number[] = [];
  const scheduler = new YouTubeRequestScheduler({ minIntervalMs: 100, initialRateLimitBackoffMs: 500, maxRateLimitBackoffMs: 800, now: () => now, sleep: async ms => { now += ms; } });
  const rateLimit = () => Object.assign(new Error('YouTube HTTP 429 RESOURCE_EXHAUSTED (rateLimitExceeded)'), { status: 429, providerReasons: ['rateLimitExceeded'], quotaExceeded: false });
  await assert.rejects(scheduler.run(async () => { starts.push(now); throw rateLimit(); }));
  await assert.rejects(scheduler.run(async () => { starts.push(now); throw rateLimit(); }));
  await scheduler.run(async () => { starts.push(now); });
  assert.deepEqual(starts, [0, 100, 200]);
  assert.equal(scheduler.isRateLimited(), false);
});

test('pre-dispatch shared cooling is absorbed and retries the same logical request', async () => {
  let now = 0;
  let attempts = 0;
  const sleeps: number[] = [];
  const traces: string[] = [];
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 100,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    now: () => now,
    sleep: async ms => { sleeps.push(ms); now += ms; }
  });

  const result = await scheduler.run(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw Object.assign(new Error('Every configured YouTube provider is cooling down'), {
        code: 'YOUTUBE_PROVIDERS_COOLING_DOWN',
        retryable: true,
        errorClass: 'RATE_LIMIT',
        retryAfterMs: 750
      });
    }
    return 'ok';
  }, stage => traces.push(stage));

  assert.equal(result, 'ok');
  assert.equal(attempts, 2);
  assert.deepEqual(sleeps, [750]);
  assert.ok(traces.includes('shared-runtime-cooling-wait 750ms'));
  assert.ok(traces.includes('shared-runtime-cooling-retry'));
});

test('raw provider 429 still escapes to provider failover instead of being scheduler-retried', async () => {
  let attempts = 0;
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    sleep: async () => undefined
  });
  const rateLimit = Object.assign(new Error('Provider rate limit reached.'), {
    errorClass: 'RATE_LIMIT',
    retryable: true,
    status: 429,
    providerReasons: ['rateLimitExceeded'],
    quotaExceeded: false
  });

  await assert.rejects(scheduler.run(async () => {
    attempts += 1;
    throw rateLimit;
  }), rateLimit);
  assert.equal(attempts, 1);
});

test('a quota-reserved 429 is surfaced without scheduler replay', async () => {
  let attempts = 0;
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    maxRuntimeRateLimitRetries: 30,
    sleep: async () => undefined
  });
  const rateLimit = Object.assign(new Error('YouTube HTTP 429 RESOURCE_EXHAUSTED (rateLimitExceeded)'), {
    status: 429,
    providerReasons: ['rateLimitExceeded'],
    quotaExceeded: false,
    youtubeQuotaReservationRetryBounded: true
  });

  await assert.rejects(scheduler.run(async () => {
    attempts += 1;
    throw Object.assign(new Error('Provider rate limit reached.'), {
      errorClass: 'RATE_LIMIT',
      retryable: true,
      cause: rateLimit
    });
  }), /Provider rate limit reached/);
  assert.equal(attempts, 1, 'the dispatch closure is not replayed after a reserved 429');
});

test('a plain 429 still uses the configured bounded scheduler retry budget', async () => {
  let attempts = 0;
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    maxRuntimeRateLimitRetries: 2,
    sleep: async () => undefined
  });
  const rateLimit = Object.assign(new Error('YouTube HTTP 429 RESOURCE_EXHAUSTED (rateLimitExceeded)'), {
    status: 429,
    providerReasons: ['rateLimitExceeded'],
    quotaExceeded: false
  });

  await assert.rejects(scheduler.run(async () => {
    attempts += 1;
    throw rateLimit;
  }), rateLimit);
  assert.equal(attempts, 3, 'initial dispatch plus two bounded retries');
});

test('distinguishes runtime rate limiting from project quota exhaustion through wrapped errors', () => {
  const rateLimit = Object.assign(new Error('YouTube HTTP 429 RESOURCE_EXHAUSTED (rateLimitExceeded)'), { status: 429, providerReasons: ['rateLimitExceeded'], quotaExceeded: false });
  assert.equal(isYouTubeRateLimited(Object.assign(new Error('Provider rate limit reached.'), { cause: rateLimit })), true);
  assert.equal(isYouTubeRateLimited(Object.assign(new Error('YouTube HTTP 403 (quotaExceeded)'), { status: 403, providerReasons: ['quotaExceeded'], quotaExceeded: true })), false);
});

test('youtubeFetch always bounds the scheduler head request', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('/** Preserve both legacy'));
  assert.match(youtubeFetch, /timeout=Number\.isFinite\(configuredTimeout\)&&configuredTimeout>0\?configuredTimeout:30_000/);
  assert.match(youtubeFetch, /timeoutMs:timeout,enabled:true/);
  assert.doesNotMatch(youtubeFetch, /provider_deadlines_enabled|PROVIDER_DEADLINES_ENABLED/);
});

test('youtubeFetch starts shadow accounting before the fetch and joins it with a bounded abort', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('export type YouTubeAdditionalQuotaCallback'));
  const shadowStart = youtubeFetch.indexOf('shadowObservation=(async()=>{');
  const fetchStart = youtubeFetch.indexOf('response=await fetch(dispatchedUrl,{signal})');
  const shadowJoin = youtubeFetch.indexOf('await joinShadowObservation(');
  assert.ok(shadowStart >= 0, 'shadow observation starts in the dispatch callback');
  assert.ok(fetchStart > shadowStart, 'shadow observation is started without gating the fetch');
  assert.ok(shadowJoin > fetchStart, 'shadow observation is joined only after the provider call completes');
  assert.match(youtubeFetch, /shadowAbort=new AbortController\(\)/);
  assert.match(youtubeFetch, /signal:observationController\.signal/);
  assert.match(youtubeFetch, /youtubeResponseShadowOperations\.set\(response, shadowOperationId\)/);
  const helper = source.slice(source.indexOf('async function joinShadowObservation'), source.indexOf('async function youtubeFetch'));
  assert.match(helper, /Promise\.race\(/);
  assert.match(helper, /controller\.abort\(\)/);
  assert.match(helper, /SHADOW_OBSERVATION_BUDGET_MS/);
  assert.doesNotMatch(youtubeFetch, /await recordShadowDispatchSafe\(\s*\{readSetting:getAppSetting,pool:await getDb\(\)\}/);
  assert.doesNotMatch(youtubeFetch, /await shadowObservation/);
});

test('youtubeFetch reselects from the live provider pool at dispatch and clears the actual provider history on success', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('export type YouTubeAdditionalQuotaCallback'));
  assert.match(youtubeFetch, /const livePool=getYouTubeKeyPool\(\)/);
  assert.match(youtubeFetch, /selectYouTubeDispatchProviderIndex\(livePool,providerKey\)/);
  assert.match(youtubeFetch, /rebuiltUrl\.searchParams\.set\('key',dispatchedProviderKey\)/);
  assert.match(youtubeFetch, /fetch\(dispatchedUrl,\{signal\}\)/);
  assert.match(youtubeFetch, /dispatchFailureGeneration=dispatchedProviderKey\?youtubeProviderCooldown\.failureGeneration\(dispatchedProviderKey\):undefined[\s\S]*fetch\(dispatchedUrl,\{signal\}\)[\s\S]*youtubeResponseProviderContext\.set\(response,\{providerKey:dispatchedProviderKey,acquisition,providerFailureGeneration:dispatchFailureGeneration,keyCapReservation:capReservation \?\? undefined,probeQuotaReservation:probeReservation \?\? undefined\}\)/);
  assert.match(youtubeFetch, /Object\.assign\(error,\{providerKey:dispatchedProviderKey/);
});

test('youtubeFetch records the actual provider failure before scheduler release and prevents duplicate outer accounting', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('export type YouTubeAdditionalQuotaCallback'));
  const failureBranch = youtubeFetch.slice(youtubeFetch.indexOf('if(!response.ok)'), youtubeFetch.indexOf('youtubeResponseProviderContext.set'));
  assert.match(failureBranch, /youtubeProviderCooldown\.failed\(dispatchedProviderKey,'DAILY_QUOTA_EXHAUSTED'\)/);
  assert.match(failureBranch, /youtubeProviderCooldown\.failed\(dispatchedProviderKey,'RATE_LIMITED'\)/);
  assert.match(failureBranch, /providerFailureRecorded:true/);
  assert.ok(failureBranch.indexOf('youtubeProviderCooldown.failed') < failureBranch.indexOf('throw error'));
  const recorder = source.slice(source.indexOf('function recordProviderFailure'), source.indexOf('export function selectYouTubeDispatchProviderIndex'));
  assert.match(recorder, /providerFailureRecorded === true\) return/);
  assert.match(recorder, /if \(isYouTubeRateLimited\(error\)\)[\s\S]*youtubeProviderCooldown\.failed\(dispatchedKey, 'RATE_LIMITED'\)[\s\S]*return/);
  assert.doesNotMatch(recorder, /if \(isYouTubeRateLimited\(error\)\)[\s\S]*throw error/);
});

test('youtubeFetch preserves the already-recorded provider failure marker through ProviderCallError wrapping', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('export type YouTubeAdditionalQuotaCallback'));
  assert.match(youtubeFetch, /const wrappedCause=\(error as any\)\.cause/);
  assert.match(youtubeFetch, /providerFailureRecorded=.*wrappedCause/);
  assert.match(youtubeFetch, /providerFailureRecorded:true/);
});

test('dispatch-time fallback failure is excluded when another healthy provider becomes available', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('export type YouTubeAdditionalQuotaCallback'));
  assert.match(source, /failedDispatchProvidersByAcquisition = new WeakMap<object, Set<string>>/);
  assert.match(youtubeFetch, /!failedProviders\?\.has\(key\)/);
  assert.match(youtubeFetch, /if\(dispatchIndex<0\) dispatchIndex=selectYouTubeDispatchProviderIndex\(livePool,providerKey\)/);
  assert.match(youtubeFetch, /failedDispatchProviders\(acquisition\)\?\.add\(dispatchedProviderKey\)/);
});

test('transport failures record the actual dispatched provider before leaving youtubeFetch', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('export type YouTubeAdditionalQuotaCallback'));
  const transportBranch = youtubeFetch.slice(youtubeFetch.indexOf('response=await fetch(dispatchedUrl,{signal})'), youtubeFetch.indexOf('trace(`after HTTP fetch'));
  assert.match(transportBranch, /catch \(error\)/);
  assert.match(transportBranch, /failedDispatchProviders\(acquisition\)\?\.add\(dispatchedProviderKey\)/);
  assert.match(transportBranch, /Object\.assign\(error,\{providerKey:dispatchedProviderKey\}\)/);
  assert.ok(transportBranch.indexOf('failedDispatchProviders') < transportBranch.indexOf('throw error'));
});

test('post-response validation failures preserve the actual dispatched provider identity', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('export type YouTubeAdditionalQuotaCallback'));
  const reader = source.slice(source.indexOf('export async function readYouTubeJsonObject'), source.indexOf('/** A request-rate limit'));
  assert.match(source, /youtubeResponseProviderContext = new WeakMap<Response/);
  assert.match(youtubeFetch, /youtubeResponseProviderContext\.set\(response,\{providerKey:dispatchedProviderKey,acquisition,providerFailureGeneration:dispatchFailureGeneration,keyCapReservation:capReservation \?\? undefined,probeQuotaReservation:probeReservation \?\? undefined\}\)/);
  assert.doesNotMatch(youtubeFetch, /youtubeProviderCooldown\.succeeded\(dispatchedProviderKey\)/);
  assert.match(reader, /const context = youtubeResponseProviderContext\.get\(response\)/);
  assert.match(reader, /failedDispatchProviders\(context\.acquisition\)\?\.add\(context\.providerKey\)/);
  assert.match(reader, /Object\.assign\(error,\{providerKey:context\.providerKey\}\)/);
  assert.match(reader, /youtubeProviderCooldown\.succeeded\(context\.providerKey,context\.providerFailureGeneration\)/);
  assert.match(reader, /context\?\.acquisition\?\.providerSucceeded\(\)/);
});

test('country metadata does not overwrite validated dispatched provider pin', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const start = source.indexOf('export async function fetchYouTubeChannelCountryMetadata');
  const end = source.indexOf('}', start);
  const block = source.slice(start, source.indexOf('\n}', start)+2);
  assert.doesNotMatch(block, /activeKeyIndex\s*=\s*index/);
});

test('preferred YouTube provider advances at dispatch in per-key mode and after validated success in serial mode', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const youtubeFetch = source.slice(source.indexOf('async function youtubeFetch'), source.indexOf('export type YouTubeAdditionalQuotaCallback'));
  const reader = source.slice(source.indexOf('export async function readYouTubeJsonObject'), source.indexOf('/** A request-rate limit'));
  assert.doesNotMatch(youtubeFetch, /activeKeyIndex=dispatchIndex/);
  assert.match(youtubeFetch, /activeKeyIndex = advanceYouTubeRotation\(livePool\.length, dispatchIndex\)/);
  assert.match(reader, /providerSuccessIsCurrent=youtubeProviderCooldown\.succeeded\(context\.providerKey,context\.providerFailureGeneration\)/);
  assert.match(reader, /if\(providerSuccessIsCurrent\)/);
  assert.match(reader, /const validatedPool=getYouTubeKeyPool\(\)/);
  assert.match(reader, /const validatedIndex=validatedPool\.indexOf\(context\.providerKey\)/);
  assert.match(reader, /if\(validatedIndex>=0 && !isYouTubeSchedulerPerKeyEnabled\(\)\)activeKeyIndex=advanceYouTubeRotation\(validatedPool\.length,validatedIndex\)/);
});

test('provider-loop requests carry the selected API key into scheduler dispatch', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  assert.match(source, /youtubeFetch\(searchUrl,'search',100,attempt\+1,acquisition,priority,apiKey(?:,lifecycle)?\)/);
  // channel-uploads resolves through the 1-unit uploads playlist (channels.list
  // contentDetails + playlistItems.list), never a 100-unit search.list.
  assert.match(source, /youtubeFetch\(buildYouTubeApiUrl\('playlistItems',apiKey,\{part:'snippet,contentDetails',playlistId:String\(uploadsPlaylistId\),maxResults:10\}\),'channel-uploads',1,attempt\+1,acquisition,priority,apiKey\)/);
  assert.match(source, /youtubeFetch\(channelUrl,'channel-details',1,attempt\+1,acquisition,priority,apiKey\)/);
});

test('search provider loop retains key failover after a rate-limited attempt', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const search = source.slice(source.indexOf('export async function searchYouTubeChannelPage'), source.indexOf('/**\n * Fetches recent video titles'));
  assert.match(search, /const providerIndexes = await availableKeyIndexes\(keyPool, 100\)/);
  assert.match(search, /for \(let attempt = 0; attempt < providerIndexes\.length; attempt\+\+\)/);
  assert.match(search, /recordProviderFailure\(apiKey, e\)/);
  assert.doesNotMatch(search, /isYouTubeRateLimited\(e\)[\s\S]*?throw e/);
});

test('search propagates the earliest retry when its final eligible provider enters cooldown', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const search = source.slice(source.indexOf('export async function searchYouTubeChannelPage'), source.indexOf('/**\n * Fetches recent video titles'));
  assert.match(search, /recordProviderFailure\(apiKey, e\)[\s\S]*throwIfAllProvidersCoolingDown\(keyPool\)/);
});

test('recent-video description provider exhaustion propagates all-provider cooldown', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const recent = source.slice(source.indexOf('export async function fetchRecentVideoDescriptionsFromAPI'), source.indexOf('/**\n * Fetches richer official channel metadata'));
  assert.match(recent, /acquisition\.providerFailed\([\s\S]*throwIfAllProvidersCoolingDown\(keyPool\)/);
});

test('scheduler restores the enqueue-time origin instead of the shared drain context', async () => {
  const seen: string[] = [];
  let releaseNormal!: () => void;
  const normalHeld = new Promise<void>(resolve => { releaseNormal = resolve; });
  const normalDrain = new YouTubeRequestScheduler({ minIntervalMs: 0, initialRateLimitBackoffMs: 500, maxRateLimitBackoffMs: 2_000 });
  const normalFirst = normalDrain.run(async () => {
    await normalHeld;
    seen.push(`normal-first:${currentOfficialYouTubeQuotaOrigin()}`);
  });
  const probeSecond = runWithOfficialYouTubeQuotaOrigin('PROBE', 'test-enqueue-probe', () =>
    normalDrain.run(async () => { seen.push(`probe-second:${currentOfficialYouTubeQuotaOrigin()}`); }));
  releaseNormal();
  await Promise.all([normalFirst, probeSecond]);

  let releaseProbe!: () => void;
  const probeHeld = new Promise<void>(resolve => { releaseProbe = resolve; });
  const probeDrain = new YouTubeRequestScheduler({ minIntervalMs: 0, initialRateLimitBackoffMs: 500, maxRateLimitBackoffMs: 2_000 });
  const probeFirst = runWithOfficialYouTubeQuotaOrigin('PROBE', 'test-drain-probe', () =>
    probeDrain.run(async () => {
      await probeHeld;
      seen.push(`probe-first:${currentOfficialYouTubeQuotaOrigin()}`);
    }));
  const normalSecond = probeDrain.run(async () => {
    seen.push(`normal-second:${currentOfficialYouTubeQuotaOrigin()}`);
  });
  releaseProbe();
  await Promise.all([probeFirst, normalSecond]);

  assert.deepEqual(seen, [
    'normal-first:NORMAL',
    'probe-second:PROBE',
    'probe-first:PROBE',
    'normal-second:NORMAL',
  ]);
});

test('scheduler rejects a wrapped probe control error without pacing or retry', async () => {
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    maxRuntimeRateLimitRetries: 30,
  });
  let calls = 0;
  const control = new ProbeQuotaExceededError('2026-10-20', 100, 1, 100);
  await assert.rejects(
    scheduler.run(async () => {
      calls += 1;
      // executeProviderCall classifies "quota" in the message as RATE_LIMIT and
      // wraps the original policy error as cause.
      throw new ProviderCallError('Provider rate limit reached (quota).', 'RATE_LIMIT', true, { cause: control });
    }),
    (error: unknown) => error instanceof ProviderCallError && (error as ProviderCallError).cause === control,
  );
  assert.equal(calls, 1, 'a probe policy refusal must not replay the admission check');
  assert.equal(scheduler.getRatePressureSnapshot().recent429s, 0, 'a policy refusal is not shared runtime pressure');
});

test('every provider loop rethrows a probe allocation refusal before key failover', () => {
  const source = fs.readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  const blocks: Array<[string, number, number]> = [
    ['featured channels',
      source.indexOf('export async function fetchYouTubeFeaturedChannels'),
      source.indexOf('/** One bounded playlistItems call')],
    ['playlist inspection',
      source.indexOf('export async function fetchYouTubePlaylistChannels'),
      source.indexOf('/**\n * Retrieves all valid YouTube API keys')],
    ['locator resolution',
      source.indexOf('export async function resolveYouTubeLocatorAuthoritatively'),
      source.indexOf('export interface YouTubeChannelPage')],
    ['channel search',
      source.indexOf('export async function searchYouTubeChannelPage'),
      source.indexOf('/**\n * Fetches recent video titles')],
    ['recent videos',
      source.indexOf('export async function fetchRecentVideoDescriptionsFromAPI'),
      source.indexOf('/**\n * Fetches richer official channel metadata')],
    ['channel enrichment',
      source.indexOf('export async function fetchYouTubeChannelEnrichment'),
      source.indexOf('/** One-unit basic metadata hydration')],
    ['country metadata',
      source.indexOf('export async function fetchYouTubeChannelCountryMetadata'),
      source.length],
  ];
  for (const [name, start, end] of blocks) {
    assert.ok(start >= 0 && end > start, `${name} source block exists`);
    const block = source.slice(start, end);
    const rethrow = block.indexOf('isProbeQuotaControlError');
    assert.ok(rethrow >= 0, `${name} recognizes probe quota refusals`);
    const record = block.indexOf('recordProviderFailure');
    assert.ok(record < 0 || rethrow < record, `${name} rethrows before recording a key failure`);
  }
});
