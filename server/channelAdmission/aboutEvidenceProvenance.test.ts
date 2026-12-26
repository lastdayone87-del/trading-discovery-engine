import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS,
  boundCommunityCachedRawDetails,
  isFreshAuthoritativeAboutEvidence,
  rawDetailsFromCommunityRetryPayload,
} from '../communityRetryPolicy';
import { runChannelInspection } from '../inspector';

test('isFreshAuthoritativeAboutEvidence enforces authority, valid timestamp, and 24h freshness window', () => {
  const nowMs = Date.parse('2026-12-26T12:00:00.000Z');
  const fresh = new Date(nowMs - 60_000).toISOString();
  const boundary = new Date(nowMs - ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS).toISOString();
  const stale = new Date(nowMs - ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS - 1).toISOString();
  const future = new Date(nowMs + 60_000).toISOString();

  assert.equal(isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: fresh, nowMs }), true);
  assert.equal(isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: boundary, nowMs }), true);
  assert.equal(isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: false, aboutEvidenceObservedAt: fresh, nowMs }), false);
  assert.equal(isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: undefined, aboutEvidenceObservedAt: fresh, nowMs }), false);
  assert.equal(isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: undefined, nowMs }), false);
  assert.equal(isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: 'not-a-date', nowMs }), false);
  assert.equal(isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: stale, nowMs }), false);
  assert.equal(isFreshAuthoritativeAboutEvidence({ aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: future, nowMs }), false);
});

test('boundCommunityCachedRawDetails clears About authority when bio or links are truncated or timestamp is invalid', () => {
  const observedAt = '2026-12-26T11:30:00.000Z';
  const ok = boundCommunityCachedRawDetails({
    channelName: 'Orderflow Lab',
    description: 'ES futures education and risk management.',
    channelLinks: ['https://example.com/community'],
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: observedAt,
  });
  assert.equal(ok.aboutEvidenceAuthoritative, true);
  assert.equal(ok.aboutEvidenceObservedAt, observedAt);

  const truncatedBio = boundCommunityCachedRawDetails({
    description: 'x'.repeat(4_001),
    channelLinks: ['https://example.com/a'],
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: observedAt,
  });
  assert.equal(truncatedBio.aboutEvidenceAuthoritative, undefined);
  assert.equal(truncatedBio.aboutEvidenceObservedAt, undefined);

  const truncatedLinksList = boundCommunityCachedRawDetails({
    description: 'Short bio with lots of links.',
    channelLinks: Array.from({ length: 31 }, (_, i) => `https://example.com/link-${i}`),
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: observedAt,
  });
  assert.equal(truncatedLinksList.aboutEvidenceAuthoritative, undefined);
  assert.equal(truncatedLinksList.aboutEvidenceObservedAt, undefined);

  const droppedOversizedLink = boundCommunityCachedRawDetails({
    description: 'Short bio with oversized link.',
    channelLinks: [`https://example.com/${'a'.repeat(500)}`],
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: observedAt,
  });
  assert.equal(droppedOversizedLink.aboutEvidenceAuthoritative, undefined);
  assert.equal(droppedOversizedLink.aboutEvidenceObservedAt, undefined);

  const badTimestamp = boundCommunityCachedRawDetails({
    description: 'Short bio.',
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: 'invalid-iso',
  });
  assert.equal(badTimestamp.aboutEvidenceAuthoritative, undefined);
  assert.equal(badTimestamp.aboutEvidenceObservedAt, undefined);

  const channel = { channel_id: 'UCabout001', channel_name: 'Orderflow Lab', youtube_url: 'https://www.youtube.com/channel/UCabout001' };
  const restored = rawDetailsFromCommunityRetryPayload(channel, { cachedMetadata: ok });
  assert.equal(restored?.aboutEvidenceAuthoritative, true);
  assert.equal(restored?.aboutEvidenceObservedAt, observedAt);

  const forgedOversized = rawDetailsFromCommunityRetryPayload(channel, {
    cachedMetadata: {
      description: 'x'.repeat(4_001),
      aboutEvidenceAuthoritative: true,
      aboutEvidenceObservedAt: observedAt,
    },
  });
  assert.equal(forgedOversized?.aboutEvidenceAuthoritative, undefined);
  assert.equal(forgedOversized?.aboutEvidenceObservedAt, undefined);
});

test('runChannelInspection skips live About fetch only for fresh authoritative untruncated evidence and preserves observations', async () => {
  const freshAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const staleAt = new Date(Date.now() - ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS - 60_000).toISOString();
  const ytUrl = 'https://www.youtube.com/channel/UCabouttest000000000001';

  let liveCalls = 0;
  const liveChannelDataLoader = async () => {
    liveCalls += 1;
    return { bio: 'Live fetched bio with trading details', channelLinks: [] };
  };
  const recentVideoDescriptionsLoader = async () => [];
  const eightVideos = Array.from({ length: 8 }, (_, i) => ({
    videoId: `vid-${i}`,
    description: `Daily ES futures recap #${i}`,
  }));

  // 1. Fresh + authoritative + untruncated + forceLiveFetch=false skips live About even when creatorLikelyTrading=true,
  // and resolves a no-invite scan to INSPECTED_NO_MATCH (never PARTIALLY_INSPECTED / FAILED_OPERATIONAL).
  const reused = await runChannelInspection({
    channelId: 'UCabouttest000000000001',
    channelName: 'Orderflow Lab',
    channelBio: 'Cached authoritative trading creator bio.',
    channelLinks: [],
    videoDescriptions: eightVideos.map(v => v.description),
    recentVideoDescriptions: eightVideos,
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: freshAt,
    youtubeUrl: ytUrl,
    forceLiveFetch: false,
    creatorLikelyTrading: true,
    liveChannelDataLoader,
    recentVideoDescriptionsLoader,
    urlFailureHistoryLoader: async () => [],
  });
  assert.equal(liveCalls, 0, 'fresh authoritative About evidence must skip live About fetch');
  assert.equal(reused.acquisitionStatus, 'INSPECTED_NO_MATCH', 'cached no-invite scan must remain definitive INSPECTED_NO_MATCH');
  const extObs = reused.acquisitionOutcomes?.find(o => o.surface === 'CHANNEL_EXTERNAL_LINKS');
  const aboutObs = reused.acquisitionOutcomes?.find(o => o.surface === 'YOUTUBE_ABOUT');
  assert.equal(extObs?.outcome, 'INSPECTED_NO_MATCH');
  assert.equal(extObs?.observedAt, freshAt);
  assert.equal(extObs?.telemetry?.pagesInspected, 0);
  assert.ok(extObs?.sharedEvidenceFrom?.startsWith('admission-about:UCabouttest000000000001:'));
  assert.equal(aboutObs?.outcome, 'INSPECTED_NO_MATCH');
  assert.equal(aboutObs?.observedAt, freshAt);

  // 1b. Direct-bio FOUND observation from cached authoritative About also retains original observedAt.
  const reusedFound = await runChannelInspection({
    channelId: 'UCabouttest000000000001',
    channelName: 'Orderflow Lab',
    channelBio: 'Cached authoritative bio with https://discord.gg/alpha123 invite.',
    channelLinks: [],
    videoDescriptions: eightVideos.map(v => v.description),
    recentVideoDescriptions: eightVideos,
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: freshAt,
    youtubeUrl: ytUrl,
    forceLiveFetch: false,
    creatorLikelyTrading: true,
    liveChannelDataLoader,
    recentVideoDescriptionsLoader,
    urlFailureHistoryLoader: async () => [],
  });
  assert.equal(liveCalls, 0);
  const foundObs = reusedFound.acquisitionOutcomes?.find(o => o.surface === 'YOUTUBE_ABOUT' && o.outcome === 'FOUND');
  assert.equal(foundObs?.observedAt, freshAt);

  // 2. Stale timestamp still fetches live About.
  await runChannelInspection({
    channelId: 'UCabouttest000000000001',
    channelName: 'Orderflow Lab',
    channelBio: 'Cached stale trading creator bio.',
    channelLinks: [],
    videoDescriptions: eightVideos.map(v => v.description),
    recentVideoDescriptions: eightVideos,
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: staleAt,
    youtubeUrl: ytUrl,
    forceLiveFetch: false,
    creatorLikelyTrading: true,
    liveChannelDataLoader,
    recentVideoDescriptionsLoader,
    urlFailureHistoryLoader: async () => [],
  });
  assert.equal(liveCalls, 1, 'stale About evidence must trigger live About fetch');

  // 3. Non-authoritative (e.g. Data API regex-only links) still fetches live About.
  await runChannelInspection({
    channelId: 'UCabouttest000000000001',
    channelName: 'Orderflow Lab',
    channelBio: 'Regex-only bio with https://example.com link.',
    channelLinks: ['https://example.com'],
    videoDescriptions: eightVideos.map(v => v.description),
    recentVideoDescriptions: eightVideos,
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: false,
    aboutEvidenceObservedAt: freshAt,
    youtubeUrl: ytUrl,
    forceLiveFetch: false,
    creatorLikelyTrading: true,
    liveChannelDataLoader,
    recentVideoDescriptionsLoader,
    externalFetchImpl: async () => new Response('<html><body>no invite</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    destinationResolver: async () => ['93.184.216.1'],
    urlFailureHistoryLoader: async () => [],
  });
  assert.equal(liveCalls, 2, 'non-authoritative About evidence must trigger live About fetch');

  // 4. forceLiveFetch=true always fetches live About.
  await runChannelInspection({
    channelId: 'UCabouttest000000000001',
    channelName: 'Orderflow Lab',
    channelBio: 'Manual scan overrides cached About.',
    channelLinks: [],
    videoDescriptions: eightVideos.map(v => v.description),
    recentVideoDescriptions: eightVideos,
    videoDescriptionsAuthoritative: true,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: freshAt,
    youtubeUrl: ytUrl,
    forceLiveFetch: true,
    creatorLikelyTrading: true,
    liveChannelDataLoader,
    recentVideoDescriptionsLoader,
    urlFailureHistoryLoader: async () => [],
  });
  assert.equal(liveCalls, 3, 'forceLiveFetch=true must always fetch live About');
});
