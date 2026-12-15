import assert from 'node:assert/strict';
import test from 'node:test';
import {buildCommunityRetryJobMetadata,communityAcquisitionRetryDirective,hasRetryableCommunityAcquisitionFailure,isCommunityRetryableObservation,isAttemptFreeCommunityFailure,retryAtFromUnknown,attemptFreeDiscordValidation,COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE} from './communityRetryPolicy';

test('new retry payload metadata is explicit and starts unreconciled',()=>{
  const metadata=buildCommunityRetryJobMetadata({code:'BROWSER_RUNTIME_UNAVAILABLE',retryReason:'BROWSER_RUNTIME_UNAVAILABLE',retrySource:'INSPECTION',observedAt:'2026-08-25T12:00:00.000Z'});
  assert.deepEqual(metadata,{
    retryLifecycleVersion:2,
    retryReason:'BROWSER_RUNTIME_UNAVAILABLE',
    retryCode:'BROWSER_RUNTIME_UNAVAILABLE',
    retrySource:'INSPECTION',
    retryObservedAt:'2026-08-25T12:00:00.000Z',
    reconciliationStatus:'NONE'
  });
});

test('recent-video acquisition failure is excluded from Discord community retry ownership',()=>{
  const observation={surface:'RECENT_VIDEO_DESCRIPTIONS',required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'RECENT_VIDEO_DESCRIPTION_API_FAILED',retryAt:20_000};
  assert.equal(isCommunityRetryableObservation(observation),false);
  assert.equal(communityAcquisitionRetryDirective([observation]),undefined);
});

test('genuine required community acquisition failure remains attempt-free and preserves retry time',()=>{
  const zeroEvidence = { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: 0 };
  const directive=communityAcquisitionRetryDirective([
    {surface:'CREATOR_WEBSITES',required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'BROWSER_RUNTIME_UNAVAILABLE',retryAt:20_000,telemetry:zeroEvidence},
    {surface:'CREATOR_WEBSITES',required:true,outcome:'INSPECTED_NO_MATCH',retryable:false},
    {surface:'SOCIAL_PROFILES',required:false,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'NETWORK_FAILURE'},
  ]);
  assert.deepEqual(directive,{attemptFree:true,code:'BROWSER_RUNTIME_UNAVAILABLE',retryAt:20_000,reason:'BROWSER_RUNTIME_UNAVAILABLE',retryReason:'BROWSER_RUNTIME_UNAVAILABLE'});
});

test('non-browser community acquisition failure receives a community-owned retry reason',()=>{
  const directive=communityAcquisitionRetryDirective([{surface:'LINKED_WEBSITES',required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'NETWORK_FAILURE'}]);
  assert.equal(directive?.retryReason,'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
});
test('optional external/social failure alone does not create a retry directive',()=>{
  assert.equal(communityAcquisitionRetryDirective([{required:false,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'NETWORK_FAILURE'}]),undefined);
});

test('global browser runtime failure is separately classified and remains attempt-free',()=>{
  const zeroEvidence = { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: 0 };
  const directive=communityAcquisitionRetryDirective([{required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'BROWSER_BINARY_MISSING',telemetry:zeroEvidence}]);
  assert.equal(directive?.code,'BROWSER_RUNTIME_UNAVAILABLE');
  assert.equal(directive?.retryReason,'BROWSER_RUNTIME_UNAVAILABLE');
  assert.equal(isAttemptFreeCommunityFailure(Object.assign(new Error('browser unavailable'),{code:'BROWSER_RUNTIME_UNAVAILABLE',retryable:true})),true);
});

test('YouTube About acquisition failure is not a community retry',()=>{
  assert.equal(communityAcquisitionRetryDirective([
    {surface:'YOUTUBE_ABOUT',required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'YOUTUBE_ABOUT_ACQUISITION_FAILED'}
  ]),undefined);
});

test('no required retryable community acquisition failure produces no retry directive',()=>{
  assert.equal(communityAcquisitionRetryDirective([
    {surface:'CREATOR_WEBSITES',required:true,outcome:'INSPECTED_NO_MATCH',retryable:false},
    {surface:'SOCIAL_PROFILES',required:false,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'NETWORK_FAILURE'}
  ]),undefined);
});

test('non-page and malformed observations own no retry, while legitimate pages keep retrying',()=>{
  const failure=(requestedUrl:string)=>({requestedUrl,surface:'CREATOR_WEBSITES',required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'NETWORK_FAILURE'});
  for(const requestedUrl of [
    'https://takeprofittrader.com/%7B%7Blink%7D%7D',
    'https://www.tradingview.com/social-network/%22%22;',
    'https://fundednext.com/images/join-community/discord-card.png&w=1920&q=75%22/',
    'https://res.cloudinary.com/demo/image/upload/sample.jpg',
  ]) assert.equal(isCommunityRetryableObservation(failure(requestedUrl) as never),false,requestedUrl);
  assert.equal(isCommunityRetryableObservation(failure('https://creator.example.com/community/join') as never),true);
  // An asset-like path name alone can be a real page, so it keeps retry
  // ownership instead of being dropped by the directory name.
  for (const requestedUrl of [
    'https://linktr.ee/images',
    'https://linktr.ee/images/',
    'https://linktr.ee/images/community',
    'https://bit.ly/icons',
  ]) assert.equal(isCommunityRetryableObservation(failure(requestedUrl) as never),true,requestedUrl);
});

test('provider capacity errors are attempt-free while invalid observation remains meaningful',()=>{
  const cooldown=Object.assign(new Error('providers cooling'),{code:'YOUTUBE_PROVIDERS_COOLING_DOWN',retryable:true,retryAt:123_000});
  assert.equal(isAttemptFreeCommunityFailure(cooldown),true);
  assert.equal(retryAtFromUnknown(cooldown),123_000);
  assert.equal(attemptFreeDiscordValidation('RATE_LIMITED',true),true);
  assert.equal(attemptFreeDiscordValidation('INVALID_OBSERVED',true),false);
});

test('new community retry metadata carries the current lifecycle version',()=>{
  const metadata=buildCommunityRetryJobMetadata({code:'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE',retryReason:'COMMUNITY_REQUIRED_ACQUISITION_FAILURE',retrySource:'INSPECTION',observedAt:'2026-08-25T12:00:00.000Z'});
  assert.equal(metadata.retryLifecycleVersion,2);
});

test('community retry metadata carries only non-empty click-window progress',()=>{
  const empty=buildCommunityRetryJobMetadata({code:'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE',retryReason:'COMMUNITY_REQUIRED_ACQUISITION_FAILURE',clickOffsets:{}});
  assert.equal('clickOffsets' in empty,false,'empty progress is omitted rather than persisted as a reset');
  const progressed=buildCommunityRetryJobMetadata({code:'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE',retryReason:'COMMUNITY_REQUIRED_ACQUISITION_FAILURE',clickOffsets:{'https://creator.test':4}});
  assert.deepEqual(progressed.clickOffsets,{'https://creator.test':4});
});

test('redirect-limit observations never own retry even when a legacy row is retryable',()=>{
  // The 20-hop redirect budget is fixed, so the same URL fails identically on
  // refetch. Backlog rows persisted before REDIRECT_LIMIT became non-retryable
  // must not spend another community attempt.
  const legacy={surface:'CREATOR_WEBSITES',required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'REDIRECT_LIMIT',requestedUrl:'https://example.com/page'};
  assert.equal(isCommunityRetryableObservation(legacy),false);
  assert.equal(hasRetryableCommunityAcquisitionFailure([legacy]),false);
  assert.equal(communityAcquisitionRetryDirective([legacy]),undefined);
  // Control: an otherwise identical transient failure still owns retry.
  assert.equal(isCommunityRetryableObservation({...legacy,failureClass:'NETWORK_FAILURE'}),true);
});

test('required partial coverage preserves retry ownership as recoverable',()=>{
  const partial={surface:'CREATOR_WEBSITES',required:true,outcome:'PARTIALLY_INSPECTED',retryable:true,failureClass:'RENDERED_BUDGET_EXPIRED'};
  assert.equal(isCommunityRetryableObservation(partial),true);
  const directive=communityAcquisitionRetryDirective([partial]);
  assert.equal(directive?.retryReason,'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
  assert.equal(directive?.attemptFree,true);
});

test('non-retryable partial coverage owns no retry',()=>{
  assert.equal(isCommunityRetryableObservation({surface:'CREATOR_WEBSITES',required:true,outcome:'PARTIALLY_INSPECTED',retryable:false}),false);
});

test('partial-only required acquisition follows RETRY_PENDING via the shared boundary',()=>{
  const partialOnly=[
    {surface:'CREATOR_WEBSITES',required:true,outcome:'PARTIALLY_INSPECTED',retryable:true,failureClass:'RENDERED_BUDGET_EXPIRED'},
  ];
  assert.equal(hasRetryableCommunityAcquisitionFailure(partialOnly),true);
  // Definitive failures keep their behavior.
  assert.equal(hasRetryableCommunityAcquisitionFailure([
    {surface:'CREATOR_WEBSITES',required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'NO_PAGE_PROCESSED'},
  ]),true);
  // Non-retryable partials must not claim retry ownership.
  assert.equal(hasRetryableCommunityAcquisitionFailure([
    {surface:'CREATOR_WEBSITES',required:true,outcome:'PARTIALLY_INSPECTED',retryable:false},
  ]),false);
  // YouTube exclusions remain unchanged.
  assert.equal(hasRetryableCommunityAcquisitionFailure([
    {surface:'YOUTUBE_ABOUT',required:true,outcome:'PARTIALLY_INSPECTED',retryable:true},
    {surface:'RECENT_VIDEO_DESCRIPTIONS',required:true,outcome:'ACQUISITION_FAILED',retryable:true},
  ]),false);
  // Successful/FOUND outcomes remain unaffected (no retry ownership).
  assert.equal(hasRetryableCommunityAcquisitionFailure([
    {surface:'CREATOR_WEBSITES',required:true,outcome:'FOUND',retryable:false},
    {surface:'CREATOR_WEBSITES',required:true,outcome:'INSPECTED_NO_MATCH',retryable:false},
  ]),false);
});

test('provider-requested retry delays are bounded by the queue backoff ceiling',async()=>{
  const {clampRetryAtTimestamp,MAX_COMMUNITY_RETRY_DELAY_MS}=await import('./communityRetryPolicy');
  const now=Date.now();
  assert.equal(MAX_COMMUNITY_RETRY_DELAY_MS,900000);
  // Absurd Retry-After values (legal HTTP, e.g. one year) cannot park a retry
  // job beyond the queue's own maximum backoff horizon.
  assert.equal(clampRetryAtTimestamp(now+31_536_000_000,now),now+900000);
  assert.equal(clampRetryAtTimestamp(now+3_600_000,now),now+900000);
  // Normal delays pass through untouched; due/overdue stays due.
  assert.equal(clampRetryAtTimestamp(now+60_000,now),now+60_000);
  assert.equal(clampRetryAtTimestamp(now-1000,now),now-1000);
  assert.equal(clampRetryAtTimestamp(undefined,now),undefined);
  assert.equal(clampRetryAtTimestamp(NaN,now),undefined);
});

test('retryAtFromUnknown never yields an unbounded future timestamp',async()=>{
  const {retryAtFromUnknown}=await import('./communityRetryPolicy');
  const now=Date.now();
  assert.ok((retryAtFromUnknown({retryAfterMs:31_536_000_000},now) as number)<=now+900000);
  assert.ok((retryAtFromUnknown({retryAt:now+31_536_000_000},now) as number)<=now+900000);
  assert.equal(retryAtFromUnknown({retryAfterMs:5000},now),now+5000);
});

test('directive retryAt honors the same bound',async()=>{
  const {communityAcquisitionRetryDirective}=await import('./communityRetryPolicy');
  const directive=communityAcquisitionRetryDirective([
    {surface:'CREATOR_WEBSITES',required:true,outcome:'ACQUISITION_FAILED',retryable:true,failureClass:'TRANSIENT',retryAt:Date.now()+31_536_000_000},
  ]);
  assert.ok(directive?.retryAt!==undefined&&(directive?.retryAt as number)<=Date.now()+900000);
});

test('unbounded Infinity retry delay collapses to the ceiling instead of undefined', async () => {
  const { clampRetryAtTimestamp } = await import('./communityRetryPolicy');
  const now = Date.now();
  assert.equal(clampRetryAtTimestamp(Infinity, now), now + 900000);
  assert.equal(clampRetryAtTimestamp(-Infinity, now), undefined);
});

test('browser-runtime-only failures classify as capacity without consuming attempts', async () => {
  const { communityAcquisitionRetryDirective } = await import('./communityRetryPolicy');
  const zeroEvidence = { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: 0 };
  const directive = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'BROWSER_LAUNCH_FAILED', telemetry: zeroEvidence },
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'BROWSER_RUNTIME_UNAVAILABLE', telemetry: zeroEvidence },
  ]);
  assert.equal(directive?.retryReason, 'BROWSER_RUNTIME_UNAVAILABLE');
  assert.equal(directive?.code, 'BROWSER_RUNTIME_UNAVAILABLE');
});

test('browser-runtime failure WITH processed pages consumes an attempt', async () => {
  const { communityAcquisitionRetryDirective } = await import('./communityRetryPolicy');
  // A browser crash after useful work is executed work: the class alone must
  // never grant attempt-free behavior once pages were processed.
  const directive = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'BROWSER_LAUNCH_FAILED', telemetry: { pagesInspected: 2, requestsStarted: 3, redirectsFollowed: 0 } },
  ]);
  assert.equal(directive?.retryReason, 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
  assert.equal(directive?.code, 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE');
});

test('browser-runtime class without telemetry cannot prove no-start and consumes', async () => {
  const { communityAcquisitionRetryDirective } = await import('./communityRetryPolicy');
  // Absence of telemetry is not evidence of absence: legacy/telemetry-less
  // rows count as evidenced and consume, matching collapse accounting.
  const directive = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'BROWSER_BINARY_MISSING' },
  ]);
  assert.equal(directive?.retryReason, 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
});

test('mixed capacity plus processed browser failure consumes an attempt', async () => {
  const { communityAcquisitionRetryDirective } = await import('./communityRetryPolicy');
  const zeroEvidence = { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: 0 };
  const directive = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'RENDERED_FALLBACK_SATURATED', telemetry: zeroEvidence },
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'BROWSER_LAUNCH_FAILED', telemetry: { pagesInspected: 1, requestsStarted: 2, redirectsFollowed: 0 } },
  ]);
  assert.equal(directive?.retryReason, 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
});

test('all-saturated zero-evidence failures defer attempt-free as capacity', async () => {
  const { communityAcquisitionRetryDirective } = await import('./communityRetryPolicy');
  const zeroEvidence = { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: 0 };
  const directive = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'RENDERED_FALLBACK_SATURATED', telemetry: zeroEvidence },
    { surface: 'SOCIAL_PROFILES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'RENDERED_FALLBACK_SATURATED', telemetry: zeroEvidence },
  ]);
  assert.equal(directive?.retryReason, 'BROWSER_RUNTIME_UNAVAILABLE');
  assert.equal(directive?.code, 'BROWSER_RUNTIME_UNAVAILABLE');
});

test('genuine acquisition failure consumes an attempt even without capacity signals', async () => {
  const { communityAcquisitionRetryDirective } = await import('./communityRetryPolicy');
  const directive = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'NO_PAGE_PROCESSED' },
  ]);
  assert.equal(directive?.retryReason, 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
});

test('mixed browser-runtime + genuine failure MUST NOT classify as attempt-free capacity', async () => {
  const { communityAcquisitionRetryDirective } = await import('./communityRetryPolicy');
  // One capacity row must never launder genuine executed work: real inspection
  // ran for the TIMEOUT root, so the retry consumes a bounded attempt. The
  // browser row carries zero-evidence telemetry (proven unstarted) to isolate
  // the unanimity semantic: unanimity fails because of the genuine row alone.
  const zeroEvidence = { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: 0 };
  const directive = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'BROWSER_RUNTIME_UNAVAILABLE', telemetry: zeroEvidence },
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'TIMEOUT', telemetry: { pagesInspected: 0, requestsStarted: 1, redirectsFollowed: 0 } },
  ]);
  assert.equal(directive?.retryReason, 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
  assert.equal(directive?.code, 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE');
  // And symmetrically regardless of observation order.
  const reversed = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'PARTIALLY_INSPECTED', retryable: true, failureClass: 'RENDERED_BUDGET_EXPIRED', telemetry: { pagesInspected: 3, requestsStarted: 4, redirectsFollowed: 0 } },
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'BROWSER_BINARY_MISSING', telemetry: zeroEvidence },
  ]);
  assert.equal(reversed?.retryReason, 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
});

test('community retry directives that own durable work are identified', async () => {
  const { communityRetryDirectiveOwnsDurableWork } = await import('./communityRetryPolicy');
  assert.equal(communityRetryDirectiveOwnsDurableWork({ retryReason: 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE' }), true);
  assert.equal(communityRetryDirectiveOwnsDurableWork({ retryReason: 'BROWSER_RUNTIME_UNAVAILABLE' }), true);
  assert.equal(communityRetryDirectiveOwnsDurableWork({ retryReason: 'NO_SURFACE' }), false);
  assert.equal(communityRetryDirectiveOwnsDurableWork({ retryReason: 'UPSTREAM_REQUIRED_ACQUISITION_FAILURE' }), false);
  assert.equal(communityRetryDirectiveOwnsDurableWork(undefined), false);
});

test('remote-browser-only deferral preserves REMOTE_BROWSER_UNAVAILABLE while keeping attempt-free retryReason', async () => {
  const { communityAcquisitionRetryDirective, isAttemptFreeCommunityFailure } = await import('./communityRetryPolicy');
  const zeroEvidence = { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: 0 };
  const directive = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'REMOTE_BROWSER_UNAVAILABLE', telemetry: zeroEvidence },
  ]);
  assert.deepEqual(directive, {
    attemptFree: true,
    code: 'REMOTE_BROWSER_UNAVAILABLE',
    retryAt: undefined,
    reason: 'REMOTE_BROWSER_UNAVAILABLE',
    retryReason: 'BROWSER_RUNTIME_UNAVAILABLE',
  });
  assert.equal(isAttemptFreeCommunityFailure(Object.assign(new Error('remote deferred'), { code: 'REMOTE_BROWSER_UNAVAILABLE', retryable: true })), true);

  const mixed = communityAcquisitionRetryDirective([
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'REMOTE_BROWSER_UNAVAILABLE', telemetry: zeroEvidence },
    { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'BROWSER_RUNTIME_UNAVAILABLE', telemetry: zeroEvidence },
  ]);
  assert.equal(mixed?.retryReason, 'BROWSER_RUNTIME_UNAVAILABLE');
  assert.equal(mixed?.code, 'BROWSER_RUNTIME_UNAVAILABLE');
});

test('unstarted capacity proof requires explicit finite numeric zeros in every counter', async () => {
  const { isProvenUnstartedCapacityObservation } = await import('./communityRetryPolicy');
  const base = { surface: 'CREATOR_WEBSITES', required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'REMOTE_BROWSER_UNAVAILABLE' };
  assert.equal(isProvenUnstartedCapacityObservation({ ...base, telemetry: { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: 0 } }), true);
  for (const telemetry of [
    undefined,
    {},
    { pagesInspected: 0, requestsStarted: 0 },
    { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: '0' as never },
    { pagesInspected: 0, requestsStarted: null as never, redirectsFollowed: 0 },
    { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: NaN },
    { pagesInspected: 0, requestsStarted: 0, redirectsFollowed: Infinity },
    { pagesInspected: 1, requestsStarted: 0, redirectsFollowed: 0 },
  ]) {
    assert.equal(isProvenUnstartedCapacityObservation({ ...base, telemetry }), false, JSON.stringify(telemetry));
  }
  const directive = communityAcquisitionRetryDirective([
    { ...base, telemetry: { pagesInspected: 0, requestsStarted: 0 } },
  ]);
  assert.equal(directive?.code, 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE');
  assert.equal(directive?.retryReason, 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE');
});

test('persisted retryAt is validated and clamped to the fifteen-minute ceiling', async () => {
  const { clampPersistedRetryAt } = await import('./communityRetryPolicy');
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  assert.equal(clampPersistedRetryAt(undefined, now), undefined);
  assert.equal(clampPersistedRetryAt(null, now), undefined);
  assert.equal(clampPersistedRetryAt('not-a-date', now), undefined);
  assert.equal(clampPersistedRetryAt('', now), undefined);
  assert.equal(clampPersistedRetryAt(Number.NaN, now), undefined);
  assert.equal(clampPersistedRetryAt(0, now), undefined);
  assert.equal(clampPersistedRetryAt(-5, now), undefined);
  assert.equal(clampPersistedRetryAt(1e300, now), undefined);
  assert.equal(clampPersistedRetryAt(now + 60_000, now), new Date(now + 60_000).toISOString());
  assert.equal(clampPersistedRetryAt(new Date(now + 60_000).toISOString(), now), new Date(now + 60_000).toISOString());
  assert.equal(clampPersistedRetryAt(now + 31_536_000_000, now), new Date(now + 900_000).toISOString());
  assert.equal(clampPersistedRetryAt(new Date(now + 31_536_000_000).toISOString(), now), new Date(now + 900_000).toISOString());
  assert.equal(clampPersistedRetryAt(now - 1000, now), new Date(now - 1000).toISOString());
});

test('community deferral code preserves remote unavailability from error or cause', async () => {
  const { communityDeferralCodeForError, COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE } = await import('./communityRetryPolicy');
  assert.equal(communityDeferralCodeForError({ code: 'REMOTE_BROWSER_UNAVAILABLE' }), 'REMOTE_BROWSER_UNAVAILABLE');
  assert.equal(communityDeferralCodeForError({ code: ' remote_browser_unavailable ' }), 'REMOTE_BROWSER_UNAVAILABLE');
  assert.equal(communityDeferralCodeForError({ cause: { code: 'remote_browser_unavailable' } }), 'REMOTE_BROWSER_UNAVAILABLE');
  assert.equal(communityDeferralCodeForError({ code: 'BROWSER_RUNTIME_UNAVAILABLE' }), COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE);
  assert.equal(communityDeferralCodeForError(new Error('plain')), COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE);
  assert.equal(communityDeferralCodeForError(null), COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE);
  assert.equal(
    communityDeferralCodeForError({ code: 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE', cause: { code: 'REMOTE_BROWSER_UNAVAILABLE' } }),
    'REMOTE_BROWSER_UNAVAILABLE',
    'a generic wrapper code must not mask remote capacity in the cause',
  );
});

test('wrapped remote errors retain browser-runtime retry attribution and attempt-free status', async () => {
  const { retryReasonFromError, isAttemptFreeCommunityFailure } = await import('./communityRetryPolicy');
  const wrapped = {
    code: 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE',
    cause: { code: 'REMOTE_BROWSER_UNAVAILABLE' },
    retryable: true,
  };
  assert.equal(retryReasonFromError(wrapped), 'BROWSER_RUNTIME_UNAVAILABLE');
  assert.equal(isAttemptFreeCommunityFailure(wrapped), true, 'the remote cause is still attempt-free');

  const genericClassWrapper = {
    code: 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE',
    errorClass: 'TIMEOUT',
    cause: { errorClass: 'REMOTE_BROWSER_UNAVAILABLE' },
    retryable: true,
  };
  assert.equal(retryReasonFromError(genericClassWrapper), 'BROWSER_RUNTIME_UNAVAILABLE');
});
