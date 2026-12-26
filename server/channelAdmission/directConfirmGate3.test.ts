import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDirectAdmissionConfirmedChannel, isUsableAdmissionEvidenceSnapshot } from './index';
import {
  COMMUNITY_ACQUISITION_FRESH_PRIORITY,
  COMMUNITY_ACQUISITION_RETRY_PRIORITY,
  boundCommunityCachedRawDetails,
  communityAcquisitionRetryKey,
  rawDetailsFromCommunityRetryPayload,
} from '../communityRetryPolicy';
import type { AdmissionEvidence } from './types';
import type { DiscoveredChannelRaw } from '../youtube';
import type { ChannelRecord } from '../../src/types';

function makeEvidence(overrides: Partial<AdmissionEvidence> = {}): AdmissionEvidence {
  return {
    channelId: 'UCdirect000000000000001',
    channelName: 'Direct Futures Lab',
    youtubeUrl: 'https://www.youtube.com/channel/UCdirect000000000000001',
    description: 'Daily ES futures and options trading setups with live order flow.',
    links: ['https://example.com/trading'],
    country: 'United States',
    subscriberCount: '12,400',
    videos: [
      { videoId: 'vid1', title: 'ES futures order flow setup', description: 'Entry and stop plan for ES.' },
    ],
    playlists: [{ id: 'pl1', name: 'Futures Basics', description: 'Intro to ES trading' }],
    source: 'automated_query',
    targetCountry: 'United States',
    evidenceCoverage: 'COMPLETE',
    evidenceSample: 'VIDEO_SAMPLE',
    evidenceStage: 1,
    fetchedAt: '2026-12-26T10:00:00.000Z',
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<DiscoveredChannelRaw> = {}): DiscoveredChannelRaw {
  return {
    channelId: 'UCdirect000000000000001',
    channelName: 'Direct Futures Lab',
    youtubeUrl: 'https://www.youtube.com/channel/UCdirect000000000000001',
    description: 'Daily ES futures and options trading setups with live order flow.',
    videoTitles: ['ES futures order flow setup'],
    videoDescriptions: ['Entry and stop plan for ES.'],
    videoDescriptionsAuthoritative: true,
    videos: [{ id: 'vid1', title: 'ES futures order flow setup', description: 'Entry and stop plan for ES.' }],
    channelLinks: ['https://example.com/trading'],
    playlists: [{ id: 'pl1', name: 'Futures Basics', description: 'Intro to ES trading' }],
    locationTag: 'United States',
    subscriberCount: '12,400',
    latestUploadAt: '2026-12-25T12:00:00.000Z',
    uploadsLast30Days: 4,
    activityBand: 'ACTIVE',
    admissionDecisionId: '00000000-0000-4000-8000-000000000401',
    admissionStatus: 'ADMITTED',
    admissionDecisionSource: 'CLASSIFIER_V13',
    admissionConfirmedTrading: true,
    admissionTradingConfidence: 96,
    admissionModel: 'classifier-v13-int8',
    admissionProvider: undefined,
    admissionCitations: [{ field: 'bio', quote: 'Daily ES futures and options trading setups', supports: 'TRADING' }],
    admissionCategory: 'General Trading',
    ...overrides,
  };
}

test('buildDirectAdmissionConfirmedChannel confirms fresh ADMITTED channel directly with activity metadata', () => {
  const now = '2026-12-26T11:00:00.000Z';
  const built = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence(),
    candidate: makeCandidate(),
    existing: null,
    decisionId: '00000000-0000-4000-8000-000000000401',
    source: 'automated_query',
    countryStatus: 'CONFIRMED',
    countryScore: 95,
    detectedCreatorCountry: 'United States',
    now,
  });
  assert.equal(built.skippedForRejectedCountry, false);
  assert.equal(built.shouldEnqueueGate3, true);
  assert.equal(built.channel.trading_status, 'TRADING_CONFIRMED');
  assert.equal(built.channel.scan_status, 'PENDING');
  assert.equal(built.channel.country_status, 'CONFIRMED');
  assert.equal(built.channel.country, 'United States');
  assert.equal(built.channel.admission_status, 'ADMITTED');
  assert.equal(built.channel.admission_decision_id, '00000000-0000-4000-8000-000000000401');
  assert.equal(built.channel.admitted_at, now);
  assert.equal(built.channel.latest_upload_at, '2026-12-25T12:00:00.000Z');
  assert.equal(built.channel.uploads_last_30_days, 4);
  assert.equal(built.channel.activity_band, 'ACTIVE');
  assert.equal(built.channel.trading_relevance_breakdown?.ai_reviewed, false);
  assert.equal(built.channel.trading_relevance_breakdown?.classification_method, 'CLASSIFIER_V13_DIRECT');
  assert.equal(built.channel.trading_relevance_breakdown?.admission_source, 'CLASSIFIER_V13');
  assert.ok(built.channel.trading_relevance_breakdown?.rediscovery_evidence_checksum);
});

test('buildDirectAdmissionConfirmedChannel handles rejected country without enqueueing Gate 3', () => {
  const built = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence({ country: 'Nigeria' }),
    candidate: makeCandidate({ locationTag: 'Nigeria' }),
    existing: null,
    decisionId: '00000000-0000-4000-8000-000000000402',
    source: 'automated_query',
    countryStatus: 'REJECTED',
    countryScore: 90,
    detectedCreatorCountry: 'Nigeria',
    now: '2026-12-26T11:00:00.000Z',
  });
  assert.equal(built.skippedForRejectedCountry, true);
  assert.equal(built.shouldEnqueueGate3, false);
  assert.equal(built.channel.country_status, 'REJECTED');
  assert.equal(built.channel.scan_status, 'SKIPPED_EXCLUDED');
});

test('buildDirectAdmissionConfirmedChannel preserves existing country rejection and terminal trading states', () => {
  const base: ChannelRecord = {
    channel_id: 'UCdirect000000000000001',
    channel_name: 'Direct Futures Lab',
    youtube_url: 'https://www.youtube.com/channel/UCdirect000000000000001',
    country: 'Nigeria',
    country_status: 'REJECTED',
    confidence_score: 95,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'COMPLETED',
    scan_attempts: 1,
    discovery_source: 'automated_query',
    first_seen: '2026-12-01T00:00:00.000Z',
    last_checked: '2026-12-01T00:00:00.000Z',
    inspection_trail: [],
    trading_status: 'UNCERTAIN',
    trading_confidence_score: 0,
    trading_category: 'General Trading',
  };
  const rejectedCountry = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence(),
    candidate: makeCandidate(),
    existing: base,
    decisionId: '00000000-0000-4000-8000-000000000405',
    source: 'automated_query',
    countryStatus: 'UNCERTAIN',
    countryScore: 20,
    detectedCreatorCountry: null,
    now: '2026-12-26T11:00:00.000Z',
  });
  assert.equal(rejectedCountry.shouldEnqueueGate3, false);
  assert.equal(rejectedCountry.skippedForRejectedCountry, true);
  assert.equal(rejectedCountry.channel.country_status, 'REJECTED');

  for (const override of [
    { country_status: 'CONFIRMED' as const, trading_status: 'NON_TRADING' as const, scan_status: 'COMPLETED' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'HUMAN_REJECTED' as const, scan_status: 'COMPLETED' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'UNCERTAIN' as const, scan_status: 'SKIPPED_LOW_AUDIENCE' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'TRADING_CONFIRMED' as const, scan_status: 'COMPLETED' as const, discord_status: 'ACTIVE' as const, discord_invite: 'https://discord.gg/abc123' },
  ]) {
    const built = buildDirectAdmissionConfirmedChannel({
      evidence: makeEvidence(),
      candidate: makeCandidate(),
      existing: { ...base, ...override },
      decisionId: '00000000-0000-4000-8000-000000000406',
      source: 'automated_query',
      countryStatus: 'LIKELY',
      countryScore: 70,
      detectedCreatorCountry: 'United States',
      now: '2026-12-26T11:00:00.000Z',
    });
    assert.equal(built.shouldEnqueueGate3, false, `must not re-enqueue Gate 3 for ${JSON.stringify(override)}`);
    assert.equal(built.channel.trading_status, override.trading_status);
  }

  // Existing terminal row must stay terminal even if direct re-evaluation degrades to UNCERTAIN.
  const uncertainCandidate = makeCandidate({
    admissionDecisionSource: 'SEMANTIC',
    admissionTradingConfidence: 20,
    admissionCitations: [],
    admissionModel: 'gemini-2.5-flash',
  });
  for (const override of [
    { country_status: 'REJECTED' as const, trading_status: 'UNCERTAIN' as const, scan_status: 'COMPLETED' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'NON_TRADING' as const, scan_status: 'COMPLETED' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'HUMAN_REJECTED' as const, scan_status: 'COMPLETED' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'UNCERTAIN' as const, scan_status: 'SKIPPED_LOW_AUDIENCE' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'TRADING_CONFIRMED' as const, scan_status: 'COMPLETED' as const, discord_status: 'ACTIVE' as const, discord_invite: 'https://discord.gg/abc123' },
  ]) {
    const built = buildDirectAdmissionConfirmedChannel({
      evidence: makeEvidence(),
      candidate: uncertainCandidate,
      existing: { ...base, ...override },
      decisionId: '00000000-0000-4000-8000-000000000407',
      source: 'automated_query',
      countryStatus: 'LIKELY',
      countryScore: 70,
      detectedCreatorCountry: 'United States',
      now: '2026-12-26T11:00:00.000Z',
    });
    assert.equal(built.fallbackToClassify, undefined, `must not route terminal row to CLASSIFY for ${JSON.stringify(override)}`);
    assert.equal(built.shouldEnqueueGate3, false);
    assert.equal(built.channel.trading_status, override.trading_status);
    assert.equal(built.channel.country_status, override.country_status);
  }

  // Existing non-terminal row updates observed activity and country metadata fields.
  const updatedActivity = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence(),
    candidate: makeCandidate({
      latestUploadAt: '2026-12-25T10:00:00.000Z',
      uploadsLast30Days: 9,
      uploadsLast90Days: 24,
      uploadsLast365Days: 80,
      activityBand: 'ACTIVE',
      activityScore: 91,
      activityObservedAt: '2026-12-26T10:30:00.000Z',
      countryMetadataStatus: 'AVAILABLE_DECLARED',
    }),
    existing: {
      ...base,
      country: 'United States',
      country_status: 'LIKELY',
      trading_status: 'UNCERTAIN',
      scan_status: 'PENDING',
      latest_upload_at: '2026-01-01T00:00:00.000Z',
      uploads_last_30_days: 0,
      activity_band: 'DORMANT',
      country_metadata_status: 'UNAVAILABLE',
    },
    decisionId: '00000000-0000-4000-8000-000000000408',
    source: 'automated_query',
    countryStatus: 'CONFIRMED',
    countryScore: 90,
    detectedCreatorCountry: 'United States',
    now: '2026-12-26T11:00:00.000Z',
  });
  assert.equal(updatedActivity.shouldEnqueueGate3, true);
  assert.equal(updatedActivity.channel.latest_upload_at, '2026-12-25T10:00:00.000Z');
  assert.equal(updatedActivity.channel.uploads_last_30_days, 9);
  assert.equal(updatedActivity.channel.uploads_last_90_days, 24);
  assert.equal(updatedActivity.channel.uploads_last_365_days, 80);
  assert.equal(updatedActivity.channel.activity_band, 'ACTIVE');
  assert.equal(updatedActivity.channel.activity_score, 91);
  assert.equal(updatedActivity.channel.activity_observed_at, '2026-12-26T10:30:00.000Z');
  assert.equal(updatedActivity.channel.country_metadata_status, 'AVAILABLE_DECLARED');
});

test('buildDirectAdmissionConfirmedChannel falls back to CLASSIFY when confirmed admission degrades to UNCERTAIN', () => {
  const built = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence(),
    candidate: makeCandidate({
      admissionDecisionSource: 'SEMANTIC',
      admissionTradingConfidence: 20,
      admissionCitations: [],
      admissionModel: 'gemini-2.5-flash',
    }),
    existing: null,
    decisionId: '00000000-0000-4000-8000-000000000404',
    source: 'automated_query',
    countryStatus: 'CONFIRMED',
    countryScore: 95,
    detectedCreatorCountry: 'United States',
    now: '2026-12-26T11:00:00.000Z',
  });
  assert.equal(built.fallbackToClassify, true);
  assert.equal(built.shouldEnqueueGate3, false);
  assert.equal(built.channel.trading_status, 'UNCERTAIN');
  assert.equal(built.channel.scan_status, 'CLASSIFICATION_PENDING');
});

test('bounded cached metadata prioritizes community links, clears authoritative on truncation, bounds scalars, and validates shapes', () => {
  const links = [
    ...Array.from({ length: 35 }, (_, i) => `https://blog.example.com/${i}`),
    'https://discord.gg/alpha123',
    'https://whop.com/trading-club',
  ];
  const bounded = boundCommunityCachedRawDetails({
    channelName: 'Lab',
    youtubeUrl: 'https://youtube.com/channel/UC1?' + 'a'.repeat(2_000),
    description: 'x'.repeat(10_000),
    videoTitles: Array.from({ length: 30 }, (_, i) => `Title ${i}`),
    videoDescriptions: ['short desc'],
    videoDescriptionsAuthoritative: true,
    videos: [{ id: 'v1', title: 'T1', description: 'z'.repeat(2_500) }],
    channelLinks: links,
    playlists: Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, name: `PL${i}`, description: 'd'.repeat(500) })),
    detectedLanguages: Array.from({ length: 10 }, (_, i) => ({ language: 'en-' + 'x'.repeat(80), confidence: i, source: 's'.repeat(100) })),
    channelThumbnailUrl: 'https://img.example.com/' + 't'.repeat(2_000),
    countryMetadataStatus: 'c'.repeat(200),
    queryRunId: 'r'.repeat(300),
    queryPageNumber: 2,
  });
  assert.equal(bounded.description?.length, 4_000);
  assert.equal(bounded.youtubeUrl?.length, 1_000);
  assert.equal(bounded.channelThumbnailUrl?.length, 1_000);
  assert.equal(bounded.countryMetadataStatus?.length, 80);
  assert.equal(bounded.queryRunId?.length, 120);
  assert.equal(bounded.detectedLanguages?.length, 5);
  assert.equal(bounded.detectedLanguages?.[0].language.length, 40);
  assert.equal(bounded.detectedLanguages?.[0].source?.length, 60);
  assert.equal(bounded.videoTitles?.length, 15);
  assert.equal(bounded.channelLinks?.length, 30);
  assert.ok(bounded.channelLinks?.includes('https://discord.gg/alpha123'));
  assert.ok(bounded.channelLinks?.includes('https://whop.com/trading-club'));
  // Truncated video description must NOT stay marked authoritative.
  assert.equal(bounded.videoDescriptionsAuthoritative, undefined);

  // Untruncated authoritative descriptions keep the flag.
  const untruncated = boundCommunityCachedRawDetails({
    channelName: 'Lab',
    videoDescriptionsAuthoritative: true,
    videos: [{ id: 'v1', title: 'T1', description: 'Complete short description with https://discord.gg/ok' }],
    videoDescriptions: ['Complete short description with https://discord.gg/ok'],
  });
  assert.equal(untruncated.videoDescriptionsAuthoritative, true);

  // Malformed JSONB shapes never throw and drop invalid entries.
  const channel = { channel_id: 'UC1', channel_name: 'Lab', youtube_url: 'https://youtube.com/channel/UC1' };
  assert.equal(rawDetailsFromCommunityRetryPayload(channel, {}), undefined);
  assert.equal(rawDetailsFromCommunityRetryPayload(channel, { cachedMetadata: 'corrupt' }), undefined);
  const restored = rawDetailsFromCommunityRetryPayload(channel, {
    cachedMetadata: {
      channelName: 123,
      videoTitles: ['valid title', 42, null, ''],
      videoDescriptions: ['valid desc', {}],
      channelLinks: ['https://discord.gg/ok', 99],
      videos: [null, 'bad', { id: 'v1', title: 'ok', description: 'desc' }],
      playlists: [null, { name: '' }, { name: 'Valid PL' }],
      detectedLanguages: ['bad', { language: 'en', confidence: 'nope' }],
    },
  });
  assert.ok(restored);
  assert.equal(restored?.channelName, 'Lab');
  assert.deepEqual(restored?.videoTitles, ['valid title']);
  assert.deepEqual(restored?.videoDescriptions, ['valid desc']);
  assert.deepEqual(restored?.channelLinks, ['https://discord.gg/ok']);
  assert.deepEqual(restored?.videos, [{ id: 'v1', title: 'ok', description: 'desc' }]);
  assert.deepEqual(restored?.playlists, [{ name: 'Valid PL' }]);
  assert.deepEqual(restored?.detectedLanguages, [{ language: 'en' }]);
});

test('buildDirectAdmissionConfirmedChannel preserves existing CONFIRMED country against REJECTED and preserves COMPLETED UNCERTAIN rows', () => {
  const baseConfirmed: ChannelRecord = {
    channel_id: 'UCdirect000000000000001',
    channel_name: 'Direct Futures Lab',
    youtube_url: 'https://www.youtube.com/channel/UCdirect000000000000001',
    country: 'United States',
    country_status: 'CONFIRMED',
    confidence_score: 95,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'PENDING',
    scan_attempts: 1,
    discovery_source: 'automated_query',
    first_seen: '2026-12-01T00:00:00.000Z',
    last_checked: '2026-12-01T00:00:00.000Z',
    inspection_trail: [],
    trading_status: 'UNCERTAIN',
    trading_confidence_score: 0,
    trading_category: 'General Trading',
  };

  // Existing CONFIRMED country must never be downgraded to REJECTED/SKIPPED_EXCLUDED.
  const preservedCountry = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence({ country: 'Nigeria' }),
    candidate: makeCandidate({ locationTag: 'Nigeria' }),
    existing: baseConfirmed,
    decisionId: '00000000-0000-4000-8000-000000000410',
    source: 'automated_query',
    countryStatus: 'REJECTED',
    countryScore: 90,
    detectedCreatorCountry: 'Nigeria',
    now: '2026-12-26T11:00:00.000Z',
  });
  assert.equal(preservedCountry.skippedForRejectedCountry, false);
  assert.equal(preservedCountry.channel.country_status, 'CONFIRMED');
  assert.equal(preservedCountry.channel.country, 'United States');
  assert.notEqual(preservedCountry.channel.scan_status, 'SKIPPED_EXCLUDED');

  // Existing COMPLETED + non-CONFIRMED row must stay COMPLETED unchanged when countryStatus is REJECTED.
  const completedLikelyRejected = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence({ country: 'Nigeria' }),
    candidate: makeCandidate({ locationTag: 'Nigeria' }),
    existing: { ...baseConfirmed, country_status: 'LIKELY', country: 'United Kingdom', scan_status: 'COMPLETED', trading_status: 'UNCERTAIN' },
    decisionId: '00000000-0000-4000-8000-000000000413',
    source: 'automated_query',
    countryStatus: 'REJECTED',
    countryScore: 90,
    detectedCreatorCountry: 'Nigeria',
    now: '2026-12-26T11:00:00.000Z',
  });
  assert.equal(completedLikelyRejected.skippedForRejectedCountry, false);
  assert.equal(completedLikelyRejected.shouldEnqueueGate3, false);
  assert.equal(completedLikelyRejected.fallbackToClassify, undefined);
  assert.equal(completedLikelyRejected.channel.scan_status, 'COMPLETED');
  assert.equal(completedLikelyRejected.channel.country_status, 'LIKELY');
  assert.equal(completedLikelyRejected.channel.country, 'United Kingdom');

  // Existing COMPLETED + UNCERTAIN row must remain COMPLETED without re-enqueueing Gate 3 or falling back to CLASSIFY.
  const completedUncertain = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence(),
    candidate: makeCandidate({
      admissionDecisionSource: 'SEMANTIC',
      admissionTradingConfidence: 20,
      admissionCitations: [],
      admissionModel: 'gemini-2.5-flash',
    }),
    existing: { ...baseConfirmed, scan_status: 'COMPLETED', trading_status: 'UNCERTAIN' },
    decisionId: '00000000-0000-4000-8000-000000000411',
    source: 'automated_query',
    countryStatus: 'CONFIRMED',
    countryScore: 95,
    detectedCreatorCountry: 'United States',
    now: '2026-12-26T11:00:00.000Z',
  });
  assert.equal(completedUncertain.shouldEnqueueGate3, false);
  assert.equal(completedUncertain.fallbackToClassify, undefined);
  assert.equal(completedUncertain.channel.scan_status, 'COMPLETED');
  assert.equal(completedUncertain.channel.trading_status, 'UNCERTAIN');

  // When direct evaluation confirms TRADING_CONFIRMED on a COMPLETED + UNCERTAIN row, upgrade verdict while keeping scan_status COMPLETED and skipping Gate 3.
  const completedUncertainConfirmed = buildDirectAdmissionConfirmedChannel({
    evidence: makeEvidence(),
    candidate: makeCandidate(),
    existing: { ...baseConfirmed, scan_status: 'COMPLETED', trading_status: 'UNCERTAIN' },
    decisionId: '00000000-0000-4000-8000-000000000412',
    source: 'automated_query',
    countryStatus: 'CONFIRMED',
    countryScore: 95,
    detectedCreatorCountry: 'United States',
    now: '2026-12-26T11:00:00.000Z',
  });
  assert.equal(completedUncertainConfirmed.shouldEnqueueGate3, false);
  assert.equal(completedUncertainConfirmed.channel.scan_status, 'COMPLETED');
  assert.equal(completedUncertainConfirmed.channel.trading_status, 'TRADING_CONFIRMED');
  assert.equal(completedUncertainConfirmed.channel.admission_status, 'ADMITTED');
});

test('isUsableAdmissionEvidenceSnapshot rejects malformed video and link entries', () => {
  const valid = makeEvidence();
  assert.equal(isUsableAdmissionEvidenceSnapshot(valid, valid.channelId), true);
  assert.equal(isUsableAdmissionEvidenceSnapshot(valid, 'UCother'), false);
  assert.equal(isUsableAdmissionEvidenceSnapshot({
    ...valid,
    videos: [null as unknown as AdmissionEvidence['videos'][number]],
  }, valid.channelId), false);
  assert.equal(isUsableAdmissionEvidenceSnapshot({
    ...valid,
    videos: [{ videoId: 'v1', title: 'Valid title', description: 123 as unknown as string }],
  }, valid.channelId), false);
  assert.equal(isUsableAdmissionEvidenceSnapshot({
    ...valid,
    links: ['https://example.com', 42 as unknown as string],
  }, valid.channelId), false);
});

test('fresh confirmation priority, enqueue wiring, insert conflict reload, sticky quotaOrigin, and ledger settlement contracts hold', () => {
  assert.equal(COMMUNITY_ACQUISITION_RETRY_PRIORITY, 15);
  assert.equal(COMMUNITY_ACQUISITION_FRESH_PRIORITY, 20);
  assert.ok(COMMUNITY_ACQUISITION_FRESH_PRIORITY > COMMUNITY_ACQUISITION_RETRY_PRIORITY);
  assert.ok(COMMUNITY_ACQUISITION_FRESH_PRIORITY < 25);
  assert.equal(communityAcquisitionRetryKey('UCabc'), 'community-acquisition-retry:UCabc');

  const admission = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const enqueueStart = admission.indexOf('export async function enqueuePostAdmissionGate3Crawl(');
  const enqueueEnd = admission.indexOf('export function isUsableAdmissionEvidenceSnapshot(', enqueueStart);
  assert.ok(enqueueStart !== -1 && enqueueEnd > enqueueStart, 'enqueuePostAdmissionGate3Crawl boundaries must exist');
  const enqueueBlock = admission.slice(enqueueStart, enqueueEnd);
  assert.match(enqueueBlock, /priority:\s*COMMUNITY_ACQUISITION_FRESH_PRIORITY/);
  assert.match(enqueueBlock, /GREATEST\(priority, \$2\)/);
  assert.match(enqueueBlock, /'quotaOrigin', CASE WHEN payload->>'quotaOrigin' = 'PROBE'/);
  assert.match(enqueueBlock, /WHEN \$5::jsonb \? 'aboutEvidenceAuthoritative' THEN \$5::jsonb/);
  assert.match(enqueueBlock, /payload->'cachedMetadata'[\s\S]*?\|\| \$5::jsonb/);
  assert.match(enqueueBlock, /THEN 'aboutEvidenceAuthoritative'/);
  assert.match(enqueueBlock, /THEN 'videoDescriptionsAuthoritative'/);
  assert.match(enqueueBlock, /if \(!updateRes\.rowCount\) \{[\s\S]*?postAdmissionSettled === true[\s\S]*?return true;[\s\S]*?return false;/);

  const confirmStart = admission.indexOf('async function confirmAdmittedChannelDirectly(');
  const confirmEnd = admission.indexOf('async function enqueueClassificationAfterAdmission(', confirmStart);
  assert.ok(confirmStart !== -1 && confirmEnd > confirmStart, 'confirmAdmittedChannelDirectly boundaries must exist');
  const confirmBlock = admission.slice(confirmStart, confirmEnd);
  assert.match(confirmBlock, /if \(projection\.skippedForRejectedCountry\) \{[\s\S]*?applied = true;[\s\S]*?\} else \{[\s\S]*?const inserted = await insertChannelIfAbsent\(projection\.channel\);[\s\S]*?if \(inserted\)[\s\S]*?else \{[\s\S]*?currentExisting = await getChannelById/);
  assert.equal((confirmBlock.match(/country:\s*currentExisting\.country,/g) || []).length, 2, 'both requireStatusSnapshot guards must include country');
  assert.match(confirmBlock, /currentExisting\.country_status !== 'REJECTED'\s*&& currentExisting\.country_status !== 'CONFIRMED'\s*&& currentExisting\.scan_status !== 'COMPLETED'/);
  assert.match(confirmBlock, /upgradesCompletedUncertain/);
  assert.match(confirmBlock, /deferSightingReconciliation:\s*!\(projection\.fallbackToClassify\s*&&\s*applied\)/);
  assert.match(confirmBlock, /includeAdmissionUncertain:\s*skippedForRejectedCountry\s*&&\s*authoritative\.country_status === 'REJECTED'/);
  // Gate 3 must be enqueued BEFORE both admission sighting reconciliation and classification sighting reconciliation.
  const gate3Idx = confirmBlock.indexOf('enqueuePostAdmissionGate3Crawl(');
  const admissionReconcileIdx = confirmBlock.indexOf('await reconcileDeferredAdmissionSightings(');
  const reconcileIdx = confirmBlock.indexOf('await reconcileClassificationSighting(');
  assert.ok(
    gate3Idx !== -1 && admissionReconcileIdx !== -1 && reconcileIdx !== -1
    && gate3Idx < admissionReconcileIdx && gate3Idx < reconcileIdx,
    'Gate 3 enqueue must run before both admission and classification sighting reconciliation',
  );
  assert.doesNotMatch(confirmBlock, /admission_direct_sighting_reconcile_failed/);

  assert.match(admission, /isUsableAdmissionEvidenceSnapshot\(evidence, row\.channel_id\)/);
  assert.match(admission, /query: input\.query,[\s\S]*?queryId: input\.queryId,[\s\S]*?discoveryJobId: input\.discoveryJobId/);

  // Verify ADMITTED_AMBIGUOUS stays on enqueueClassificationAfterAdmission inside verifyAdmissionCandidate.
  const verifyStart = admission.indexOf('export async function verifyAdmissionCandidate(');
  const verifyEnd = admission.indexOf('\nexport ', verifyStart + 10);
  const verifyBlock = admission.slice(verifyStart, verifyEnd === -1 ? admission.length : verifyEnd);
  const policyAdmittedStart = verifyBlock.indexOf('if (policy.admitted) {');
  assert.ok(policyAdmittedStart !== -1, 'if (policy.admitted) block must exist inside verifyAdmissionCandidate');
  const policyAdmittedBlock = verifyBlock.slice(policyAdmittedStart);
  assert.match(policyAdmittedBlock, /if \(admissionStatus === 'ADMITTED'\) \{[\s\S]*?confirmAdmittedChannelDirectly\(/);
  assert.match(policyAdmittedBlock, /status: 'ADMITTED_AMBIGUOUS'[\s\S]*?enqueueClassificationAfterAdmission\(/);

  const qm = readFileSync(new URL('../queueManager.ts', import.meta.url), 'utf8');
  const dbCore = readFileSync(new URL('../dbCore.ts', import.meta.url), 'utf8');
  assert.equal((qm.match(/await settlePostAdmissionCommunityJob\(/g) || []).length, 5, 'must settle on settlement-only retry, both ledger completions, and both legacy completions');
  assert.match(qm, /if \(job\.payload\?\.gate3CrawlCompleted === true\)/);
  assert.match(qm, /postAdmissionSettleFailed/);
  assert.match(qm, /admission_post_settlement_exhausted/);
  assert.match(qm, /admission_post_settlement_marker_write_failed/);
  assert.match(qm, /SELECT payload->>'gate3CrawlCompleted' AS done FROM jobs WHERE id = \$1/);
  assert.match(qm, /gate3CrawlCompleted = true;/);
  const settleStart = qm.indexOf('export async function settlePostAdmissionCommunityJob(');
  const settleEnd = qm.indexOf('\nexport ', settleStart + 10);
  const settleBlock = qm.slice(settleStart, settleEnd === -1 ? qm.length : settleEnd);
  const preFlagIdx = settleBlock.indexOf(`status = 'PROCESSING' AND COALESCE(reopen_generation, 0) = $2 AND COALESCE(payload->>'postAdmissionSettle','') = 'true' AND COALESCE(payload->>'postAdmissionSettled','') <> 'true'`);
  const selectPayloadIdx = settleBlock.indexOf('SELECT payload FROM jobs WHERE id = $1');
  assert.ok(preFlagIdx !== -1 && selectPayloadIdx !== -1 && preFlagIdx < selectPayloadIdx, 'gate3CrawlCompleted must be persisted before first payload read for postAdmissionSettle jobs');
  assert.match(qm, /await updateChannelQuality\(finalChannel\.channel_id, qualityResult\.score, qualityResult\.breakdown\);/);
  assert.match(dbCore, /export async function updateChannelQuality\([\s\S]*?refreshCountryNativeProjectionsForCreator/);
  assert.match(dbCore, /includeAdmissionUncertain\?: boolean;/);
  assert.match(dbCore, /jobs\.type='RETRY_COMMUNITY_ACQUISITION' AND jobs\.status='FAILED' AND COALESCE\(jobs\.payload->>'gate3CrawlCompleted',''\)='true' AND COALESCE\(excluded\.payload->>'postAdmissionSettle',''\)='true'/);
  assert.match(qm, /if \(await runCommunityLedgerRetrySlice\(channel, job, rawDetails\)\) return true;/);
  assert.match(qm, /CDL extraction settings read failed; deferring settlement marker[\s\S]{0,80}throw error;/);
  assert.match(qm, /POST_ADMISSION_SETTLE_FAILED/);
  assert.doesNotMatch(qm, /UPDATE jobs SET payload = payload \|\| '\{"postAdmissionSettled":true\}'::jsonb, updated_at = now\(\) WHERE id = \$1",\s*\[job\.id\],\s*\)\.catch/);
  assert.match(qm, /priority:COMMUNITY_ACQUISITION_RETRY_PRIORITY/);
});
