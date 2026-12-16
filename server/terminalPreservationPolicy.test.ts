import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { ChannelRecord, DiscoverySource } from '../src/types';
import { countryPolicySnapshotFromRow, countryPolicySnapshotMatches, isConfirmedTradingDowngrade, isConfirmedTradingProtectionError, machineNonTradingRediscoveryEligible, shouldPreserveResolvedCountry, shouldBypassPreservationForDiscordEvidence, shouldPreserveExistingChannel, shouldRevalidateConfirmedCountry, shouldShortCircuitConfirmedRediscovery, terminalScanStatusForConfirmedRediscovery } from './terminalPreservationPolicy';
import { discoveryEvidenceFingerprint, discoveryFingerprintsEqual, serializeDiscoveryFingerprint } from './unifiedAdmission/evidence';

const NOW = Date.parse('2026-08-16T04:00:00.000Z');

const base = (overrides: Partial<ChannelRecord> = {}): ChannelRecord => ({
  channel_id: 'channel-1',
  channel_name: 'Example',
  youtube_url: 'https://youtube.com/channel/channel-1',
  country: 'United States',
  country_status: 'CONFIRMED',
  confidence_score: 90,
  discord_status: 'NOT_FOUND',
  discord_invite: null,
  scan_status: 'COMPLETED',
  scan_attempts: 1,
  discovery_source: 'manual_search',
  first_seen: '2026-08-01T00:00:00.000Z',
  last_checked: '2026-08-16T03:00:00.000Z',
  inspection_trail: [],
  trading_status: 'TRADING_CONFIRMED',
  ...overrides
});

const source = (value: string) => value as DiscoverySource;

test('a full canonical checksum is never compared against a discovery fingerprint', () => {
  // Cross-family comparison would manufacture spurious eligibility: legacy
  // rows carrying only the full evidence checksum (which also covers the
  // fetched video sample) fail closed until a fingerprint is recorded.
  const channel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    last_checked: '2024-01-01T03:00:00.000Z',
    trading_relevance_breakdown: {
      stage_a_score: 0,
      consistency_ratio: 1,
      ai_reviewed: true,
      reasoning: [],
      evidence_checksum: 'full-canonical-checksum',
      admission_evidence_checksum: 'full-canonical-checksum',
    },
  });
  assert.equal(machineNonTradingRediscoveryEligible(channel, 'fingerprint-new'), false);
  assert.equal(shouldPreserveExistingChannel(channel, source('automated_query'), false, NOW, {
    currentEvidenceChecksum: 'fingerprint-new',
  }), true);
});

test('machine non-trading decisions without a persisted checksum stay preserved', () => {
  const channel = base({ trading_status: 'NON_TRADING', scan_status: 'SKIPPED_NON_TRADING', last_checked: '2026-08-16T03:00:00.000Z' });
  assert.equal(shouldPreserveExistingChannel(channel, source('automated_query'), false, NOW), true);
  assert.equal(machineNonTradingRediscoveryEligible(channel, 'fingerprint-any'), false);
});

test('unchanged evidence checksum preserves a machine non-trading row regardless of age', () => {
  const channel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    last_checked: '2024-01-01T03:00:00.000Z',
    trading_relevance_breakdown: {
      stage_a_score: 0,
      consistency_ratio: 1,
      ai_reviewed: true,
      reasoning: [],
      rediscovery_evidence_checksum: 'fingerprint-old',
    },
  });
  assert.equal(machineNonTradingRediscoveryEligible(channel, 'fingerprint-old'), false);
  assert.equal(shouldPreserveExistingChannel(channel, source('automated_query'), false, NOW, {
    currentEvidenceChecksum: 'fingerprint-old',
  }), true);
});

test('changed evidence checksum allows fresh autonomous rediscovery', () => {
  const channel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    last_checked: '2026-08-14T03:00:00.000Z',
    trading_relevance_breakdown: {
      stage_a_score: 0,
      consistency_ratio: 1,
      ai_reviewed: true,
      reasoning: [],
      rediscovery_evidence_checksum: 'fingerprint-old',
    },
  });
  assert.equal(machineNonTradingRediscoveryEligible(channel, 'fingerprint-new'), true);
  assert.equal(shouldPreserveExistingChannel(channel, source('automated_query'), false, NOW, {
    currentEvidenceChecksum: 'fingerprint-new',
  }), false);
});

test('structured fingerprint: truncated snippet of unchanged bio preserves, suffix change rechecks', () => {
  const longBio = 'Regional news, weather updates and community reports for the evening bulletin. '.repeat(4).trim();
  const stored = serializeDiscoveryFingerprint(discoveryEvidenceFingerprint({ channelName: 'Earth News', description: longBio })!);
  const channel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    last_checked: '2026-08-14T03:00:00.000Z',
    trading_relevance_breakdown: {
      stage_a_score: 0,
      consistency_ratio: 1,
      ai_reviewed: true,
      reasoning: [],
      rediscovery_evidence_checksum: stored,
    },
  });
  // Unchanged: search snippet is a truncation of the stored bio.
  assert.equal(machineNonTradingRediscoveryEligible(channel, null, {
    channelName: 'Earth News',
    description: `${longBio.slice(0, 150).trimEnd()}...`,
  }), false);
  // Changed after the legacy 100-char prefix, inside the snippet window.
  assert.equal(machineNonTradingRediscoveryEligible(channel, null, {
    channelName: 'Earth News',
    description: `${longBio.slice(0, 130).trimEnd()} Daily stock market analysis and technical trading education.`,
  }), true);
  // No fingerprint input on a structured row fails closed.
  assert.equal(machineNonTradingRediscoveryEligible(channel, 'anything'), false);

  // End-of-bio edit: first 100 chars identical, change near the end of the
  // complete (>400 char) hydrated bio. Detected via the complete-bio hash
  // when both surfaces are hydrated/complete...
  const endBio = 'Regional news, weather updates and community reports for the evening bulletin. '.repeat(6).trim();
  const endStored = serializeDiscoveryFingerprint(discoveryEvidenceFingerprint({ channelName: 'Earth News', description: endBio })!);
  const endChannel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    trading_relevance_breakdown: {
      stage_a_score: 0, consistency_ratio: 1, ai_reviewed: true, reasoning: [],
      rediscovery_evidence_checksum: endStored,
    },
  });
  const endEdited = `${endBio.slice(0, -60).trimEnd()} Now publishing daily technical trading analysis and risk lessons.`;
  assert.equal(machineNonTradingRediscoveryEligible(endChannel, null, { channelName: 'Earth News', description: endEdited }), true);
  // ...and when the rediscovery surface is a snippet whose observable
  // window still contains the edit (edit before the snippet cut):
  const windowBio = endBio.slice(0, 145).trimEnd();
  const windowEdited = `${windowBio.slice(0, 120).trimEnd()} Daily trading analysis lessons.`;
  const windowStored = serializeDiscoveryFingerprint(discoveryEvidenceFingerprint({ channelName: 'Earth News', description: windowBio })!);
  const windowChannel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    trading_relevance_breakdown: {
      stage_a_score: 0, consistency_ratio: 1, ai_reviewed: true, reasoning: [],
      rediscovery_evidence_checksum: windowStored,
    },
  });
  assert.equal(machineNonTradingRediscoveryEligible(windowChannel, null, { channelName: 'Earth News', description: `${windowEdited}...` }), true);
  // Honest boundary: a snippet truncated BEFORE the edit cannot observe it.
  // Unchanged-prefix snippet vs edited complete bio still reconciles equal
  // (truncation tolerance) — detection requires the edit inside the
  // observable window, which is exactly the two-surface contract.
  assert.equal(machineNonTradingRediscoveryEligible(endChannel, null, {
    channelName: 'Earth News',
    description: `${endBio.slice(0, 150).trimEnd()}...`,
  }), false);
});

test('one-token no-space-script bio is fingerprinted and change-detectable', () => {
  const bioA = '毎日のテクニカル分析とトレード戦略、リスク管理';
  // Genuine edit (not a verbatim append, which truncation tolerance treats
  // as unchanged): risk-management wording replaced mid-bio.
  const bioB = '毎日のテクニカル分析とトレード入門、株価チャートの読み方';
  const stored = serializeDiscoveryFingerprint(discoveryEvidenceFingerprint({ channelName: '日本株トレード', description: bioA })!);
  const channel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    trading_relevance_breakdown: {
      stage_a_score: 0, consistency_ratio: 1, ai_reviewed: true, reasoning: [],
      rediscovery_evidence_checksum: stored,
    },
  });
  assert.equal(machineNonTradingRediscoveryEligible(channel, null, { channelName: '日本株トレード', description: bioA }), false);
  assert.equal(machineNonTradingRediscoveryEligible(channel, null, { channelName: '日本株トレード', description: bioB }), true);
  // Bare Latin keyword bios still fail closed (no fingerprint).
  assert.equal(discoveryFingerprintsEqual(
    discoveryEvidenceFingerprint({ channelName: 'X', description: 'crypto' }),
    discoveryEvidenceFingerprint({ channelName: 'X', description: 'crypto' }),
  ), false);
});

test('legacy autonomous source alias receives the same checksum-change behavior', () => {
  const channel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    last_checked: '2026-08-14T03:00:00.000Z',
    trading_relevance_breakdown: {
      stage_a_score: 0,
      consistency_ratio: 1,
      ai_reviewed: true,
      reasoning: [],
      rediscovery_evidence_checksum: 'fingerprint-old',
    },
  });
  assert.equal(shouldPreserveExistingChannel(channel, source('autonomous'), false, NOW, {
    currentEvidenceChecksum: 'fingerprint-new',
  }), false);
});

test('ordinary manual search still preserves machine non-trading channels', () => {
  const channel = base({
    trading_status: 'NON_TRADING',
    scan_status: 'SKIPPED_NON_TRADING',
    last_checked: '2026-08-14T03:00:00.000Z',
    trading_relevance_breakdown: {
      stage_a_score: 0,
      consistency_ratio: 1,
      ai_reviewed: true,
      reasoning: [],
      rediscovery_evidence_checksum: 'fingerprint-old',
    },
  });
  assert.equal(shouldPreserveExistingChannel(channel, source('manual_search'), true, NOW, {
    currentEvidenceChecksum: 'fingerprint-new',
  }), true);
});

test('human rejected rows remain terminal even when old', () => {
  const channel = base({ trading_status: 'HUMAN_REJECTED', last_checked: '2026-01-01T00:00:00.000Z' });
  assert.equal(machineNonTradingRediscoveryEligible(channel, 'fingerprint-any'), false);
  assert.equal(shouldPreserveExistingChannel(channel, source('automated_query'), false, NOW), true);
});

test('machine-deferred evidence states wait for the bounded recovery sweep', () => {
  for (const status of ['INTAKE_DEFERRED', 'PROVIDER_DEFERRED'] as const) {
    const deferred = base({ trading_status: 'UNCERTAIN', scan_status: status, last_checked: '2026-08-16T03:00:00.000Z' });
    assert.equal(shouldPreserveExistingChannel(deferred, source('automated_query'), false, NOW), true);
    assert.equal(shouldPreserveExistingChannel(deferred, source('autonomous'), false, NOW), true);
    assert.equal(shouldPreserveExistingChannel(deferred, source('manual_search'), true, NOW), false, 'operator scan may retry immediately');
    assert.equal(shouldPreserveExistingChannel(deferred, source('manual_search'), false, NOW), false, 'manual-search source is enough to retry');
    assert.equal(shouldPreserveExistingChannel(deferred, source('recheck'), true, NOW), false);
  }
  const unresolvedCountry = base({ trading_status: 'UNCERTAIN', scan_status: 'INTAKE_DEFERRED', country_status: 'UNCERTAIN', country: '' });
  assert.equal(
    shouldPreserveExistingChannel(unresolvedCountry, source('automated_query'), false, NOW),
    false,
    'fresh country evidence must still reach Gate 1 for an unresolved deferred row',
  );
});

test('country rejected rows remain terminal even when old', () => {
  const channel = base({ country_status: 'REJECTED', trading_status: 'NON_TRADING', scan_status: 'SKIPPED_EXCLUDED', last_checked: '2026-01-01T00:00:00.000Z' });
  assert.equal(machineNonTradingRediscoveryEligible(channel, 'fingerprint-any'), false);
  assert.equal(shouldPreserveExistingChannel(channel, source('automated_query'), false, NOW), true);
});

test('explicit recheck remains immediate terminal override lane', () => {
  const channel = base({ trading_status: 'NON_TRADING', scan_status: 'SKIPPED_NON_TRADING' });
  assert.equal(shouldPreserveExistingChannel(channel, source('recheck'), true, NOW), false);
});

test('manual search can still refresh a non-terminal stable trading row', () => {
  assert.equal(shouldPreserveExistingChannel(base(), source('manual_search'), true, NOW), false);
});

test('TRADING_CONFIRMED is preserved under ordinary rediscovery even with uncertain country', () => {
  const confirmed = base({ trading_status: 'TRADING_CONFIRMED', country_status: 'UNCERTAIN', country: '' });
  assert.equal(shouldShortCircuitConfirmedRediscovery(confirmed, false), true);
  assert.equal(shouldPreserveExistingChannel(confirmed, source('automated_query'), false, NOW), true);
  assert.equal(shouldShortCircuitConfirmedRediscovery(confirmed, true), false);
});

test('an active enrichment marker on a confirmed row is projected COMPLETED on rediscovery', () => {
  assert.equal(terminalScanStatusForConfirmedRediscovery('ENRICHMENT_PENDING', false), 'COMPLETED');
  assert.equal(terminalScanStatusForConfirmedRediscovery('ENRICHING', false), 'COMPLETED');
  assert.equal(terminalScanStatusForConfirmedRediscovery('LOCKED', false), 'LOCKED');
  assert.equal(terminalScanStatusForConfirmedRediscovery('ENRICHING', true), 'ENRICHING', 'a live job owns the marker');
  assert.equal(terminalScanStatusForConfirmedRediscovery('NEEDS_REVIEW', false), 'NEEDS_REVIEW');
  assert.equal(terminalScanStatusForConfirmedRediscovery('FAILED', false), 'FAILED');
});

test('confirmed rows with unresolved country get only the deterministic country pass', () => {
  const confirmedUnknown = base({ trading_status: 'TRADING_CONFIRMED', country_status: 'UNCERTAIN', country: '' });
  assert.equal(shouldRevalidateConfirmedCountry(confirmedUnknown, false), true);
  assert.equal(shouldRevalidateConfirmedCountry(confirmedUnknown, true), false);
  assert.equal(shouldRevalidateConfirmedCountry(base(), false), false);
  assert.equal(shouldRevalidateConfirmedCountry(base({ trading_status: 'UNCERTAIN', country_status: 'UNCERTAIN' }), false), false);
});

test('confirmed trading is protected from every non-confirmed write', () => {
  assert.equal(isConfirmedTradingDowngrade({ lockedTradingStatus: 'TRADING_CONFIRMED', incomingTradingStatus: 'UNCERTAIN' }), true);
  assert.equal(isConfirmedTradingDowngrade({ lockedTradingStatus: 'TRADING_CONFIRMED', incomingTradingStatus: 'NEEDS_REVIEW' }), true);
  assert.equal(isConfirmedTradingDowngrade({ lockedTradingStatus: 'TRADING_CONFIRMED', incomingTradingStatus: 'NON_TRADING' }), true);
  assert.equal(isConfirmedTradingDowngrade({ lockedTradingStatus: 'TRADING_CONFIRMED', incomingTradingStatus: 'HUMAN_REJECTED' }), true);
  assert.equal(isConfirmedTradingDowngrade({ lockedTradingStatus: 'TRADING_CONFIRMED', incomingTradingStatus: undefined }), true);
  assert.equal(isConfirmedTradingDowngrade({ lockedTradingStatus: 'TRADING_CONFIRMED', incomingTradingStatus: 'TRADING_CONFIRMED' }), false);
  assert.equal(isConfirmedTradingDowngrade({ lockedTradingStatus: 'UNCERTAIN', incomingTradingStatus: 'NEEDS_REVIEW' }), false);
  assert.equal(isConfirmedTradingDowngrade({ lockedTradingStatus: null, incomingTradingStatus: 'UNCERTAIN' }), false);
});

test('the database refusal is recognized as a preserved write race', () => {
  assert.equal(isConfirmedTradingProtectionError({ code: '23514', message: 'confirmed trading channel requires an audited review rescan' }), true);
  assert.equal(isConfirmedTradingProtectionError({ code: '23514', message: 'other check violation' }), false);
  assert.equal(isConfirmedTradingProtectionError({ code: '23505', message: 'confirmed trading channel requires an audited review rescan' }), false);
  assert.equal(isConfirmedTradingProtectionError(new Error('confirmed trading channel requires an audited review rescan')), false);
  assert.equal(isConfirmedTradingProtectionError(null), false);
});

test('the confirmed-trading database trigger is installed with an audited escape only', () => {
  const migration = readFileSync(new URL('./db/migrations/204_protect_confirmed_trading.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE OR REPLACE FUNCTION protect_trading_confirmation/);
  assert.match(migration, /CREATE TRIGGER channels_protect_trading_confirmation/);
  assert.match(migration, /IF OLD\.trading_status = 'TRADING_CONFIRMED'[\s\S]*?AND NEW\.trading_status <> 'TRADING_CONFIRMED'[\s\S]*?AND COALESCE\(current_setting\('app\.force_review_rescan', true\), ''\) <> 'on' THEN/);
  assert.match(migration, /ERRCODE = '23514'/);
});

test('Discord bypass never reopens country-terminal or confirmed rows', () => {
  const completed = base({ trading_status: 'UNCERTAIN', scan_status: 'COMPLETED', country_status: 'CONFIRMED' });
  assert.equal(shouldBypassPreservationForDiscordEvidence(completed, true), true);
  assert.equal(shouldBypassPreservationForDiscordEvidence(base({ trading_status: 'TRADING_CONFIRMED', scan_status: 'COMPLETED' }), true), false);
  assert.equal(shouldBypassPreservationForDiscordEvidence(base({ trading_status: 'UNCERTAIN', scan_status: 'COMPLETED', country_status: 'REJECTED' }), true), false);
  assert.equal(shouldBypassPreservationForDiscordEvidence(base({ trading_status: 'UNCERTAIN', scan_status: 'SKIPPED_EXCLUDED' }), true), false);
  assert.equal(shouldBypassPreservationForDiscordEvidence(completed, false), false);
});

test('a slow country pass cannot overwrite a concurrent rejection or confirmation', () => {
  const unconfirmed = { countryStatus: 'UNCERTAIN', country: '' };
  assert.equal(countryPolicySnapshotMatches(unconfirmed, unconfirmed), true);
  assert.equal(countryPolicySnapshotMatches({ countryStatus: 'REJECTED', country: 'Netherlands' }, unconfirmed), false);
  assert.equal(countryPolicySnapshotMatches({ countryStatus: 'CONFIRMED', country: 'Netherlands' }, unconfirmed), false);
  assert.equal(countryPolicySnapshotMatches({ countryStatus: 'UNCERTAIN', country: 'Belgium' }, unconfirmed), false);
  assert.equal(countryPolicySnapshotMatches(null, unconfirmed), false);
  const policy = { countryStatus: 'UNCERTAIN', country: '', tradingStatus: 'TRADING_CONFIRMED', scanStatus: 'COMPLETED' };
  assert.equal(countryPolicySnapshotMatches({ ...policy }, policy), true);
  assert.equal(countryPolicySnapshotMatches({ ...policy, tradingStatus: 'NON_TRADING' }, policy), false);
  assert.equal(countryPolicySnapshotMatches({ ...policy, scanStatus: 'ENRICHMENT_PENDING' }, policy), false);
});

test('raw channel rows map snake_case country columns before comparison', () => {
  const row = { country_status: 'UNCERTAIN', country: '' };
  assert.deepEqual(countryPolicySnapshotFromRow(row), { countryStatus: 'UNCERTAIN', country: '' });
  assert.equal(countryPolicySnapshotMatches(countryPolicySnapshotFromRow(row), { countryStatus: 'UNCERTAIN', country: '' }), true);
  assert.equal(countryPolicySnapshotMatches(countryPolicySnapshotFromRow({ country_status: 'REJECTED', country: 'Germany' }), { countryStatus: 'UNCERTAIN', country: '' }), false);
  assert.equal(countryPolicySnapshotFromRow(null), null);
  assert.deepEqual(
    countryPolicySnapshotFromRow({ country_status: 'UNCERTAIN', country: '', trading_status: 'TRADING_CONFIRMED', scan_status: 'COMPLETED' }),
    { countryStatus: 'UNCERTAIN', country: '', tradingStatus: 'TRADING_CONFIRMED', scanStatus: 'COMPLETED' },
  );
});

test('a country-only pass never downgrades a resolved country to uncertain', () => {
  assert.equal(shouldPreserveResolvedCountry('CONFIRMED', 'UNCERTAIN'), true);
  assert.equal(shouldPreserveResolvedCountry('LIKELY', 'UNCERTAIN'), true);
  assert.equal(shouldPreserveResolvedCountry('REJECTED', 'UNCERTAIN'), true);
  assert.equal(shouldPreserveResolvedCountry('CONFIRMED', 'LIKELY'), false);
  assert.equal(shouldPreserveResolvedCountry('UNCERTAIN', 'UNCERTAIN'), false);
  assert.equal(shouldPreserveResolvedCountry(undefined, 'UNCERTAIN'), false);
});

test('a live enrichment job classifies an uncertain row even when a stale projection marked it completed', () => {
  const completedUncertain = base({ trading_status: 'UNCERTAIN', scan_status: 'COMPLETED', country_status: 'CONFIRMED' });
  assert.equal(shouldPreserveExistingChannel(completedUncertain, 'automated_query', false), true);
  assert.equal(shouldPreserveExistingChannel(completedUncertain, 'automated_query', false, Date.now(), { allowActiveEnrichmentClassification: true }), false);
  // The active-job exception never reopens confirmed, country-terminal, or non-trading rows.
  assert.equal(shouldPreserveExistingChannel(base({ trading_status: 'TRADING_CONFIRMED', scan_status: 'COMPLETED' }), 'automated_query', false, Date.now(), { allowActiveEnrichmentClassification: true }), true);
  assert.equal(shouldPreserveExistingChannel(base({ country_status: 'REJECTED', scan_status: 'COMPLETED' }), 'automated_query', false, Date.now(), { allowActiveEnrichmentClassification: true }), true);
  assert.equal(shouldPreserveExistingChannel(base({ trading_status: 'NON_TRADING', scan_status: 'SKIPPED_NON_TRADING', last_checked: new Date().toISOString() }), 'automated_query', false, Date.now(), { allowActiveEnrichmentClassification: true }), true);

});
