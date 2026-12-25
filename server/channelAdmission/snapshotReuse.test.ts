import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS,
  ELIGIBLE_SNAPSHOT_REUSE_REASON_CODES,
  admissionEvidenceReuseTtlMs,
  canReuseAdmissionEvidenceSnapshot,
} from './index';
import { admissionEvidenceChecksum } from './evidence';
import type { AdmissionCandidateRow } from './store';
import type { AdmissionEvidence } from './types';

function makeEvidence(overrides: Partial<AdmissionEvidence> = {}): AdmissionEvidence {
  return {
    channelId: 'UC_REUSE_TEST_1',
    channelName: 'Price Action Lab',
    youtubeUrl: 'https://www.youtube.com/channel/UC_REUSE_TEST_1',
    description: 'Daily forex and futures trading breakdowns with risk management.',
    links: ['https://t.me/example'],
    country: 'US',
    videos: [
      { videoId: 'vid1', title: 'London Session Liquidity Sweep', description: 'Entry model and stop placement.' },
    ],
    source: 'automated_query',
    targetCountry: 'US',
    evidenceCoverage: 'COMPLETE',
    evidenceSample: 'VIDEO_SAMPLE',
    evidenceStage: 1,
    fetchedAt: '2026-12-24T12:00:00.000Z',
    ...overrides,
  };
}

function makeRow(
  overrides: Partial<Pick<AdmissionCandidateRow, 'status' | 'reason_codes' | 'evidence_snapshot' | 'evidence_hash'>> = {},
): Pick<AdmissionCandidateRow, 'status' | 'reason_codes' | 'evidence_snapshot' | 'evidence_hash'> {
  const snapshot = overrides.evidence_snapshot === undefined ? makeEvidence() : overrides.evidence_snapshot;
  const hash = overrides.evidence_hash === undefined
    ? (snapshot ? admissionEvidenceChecksum(snapshot) : null)
    : overrides.evidence_hash;
  return {
    status: 'PROVIDER_DEFERRED',
    reason_codes: ['UNIFIED_SEMANTIC_HOLD', 'GLM_BATCH_PENDING'],
    evidence_snapshot: snapshot,
    evidence_hash: hash,
    ...overrides,
  };
}

const NOW_MS = Date.parse('2026-12-25T12:00:00.000Z');

test('reuses fresh checksum-verified COMPLETE snapshots for all four eligible semantic/GLM reasons', () => {
  assert.deepEqual(
    [...ELIGIBLE_SNAPSHOT_REUSE_REASON_CODES],
    [
      'GLM_BATCH_PENDING',
      'GLM_FALLTHROUGH',
      'DECISION2_CAPACITY_EXHAUSTED',
      'UNIFIED_SEMANTIC_HOLD',
    ],
  );
  for (const reason of ELIGIBLE_SNAPSHOT_REUSE_REASON_CODES) {
    const row = makeRow({ reason_codes: [reason] });
    assert.equal(
      canReuseAdmissionEvidenceSnapshot(row, 'UC_REUSE_TEST_1', NOW_MS),
      true,
      `expected reuse for eligible reason ${reason}`,
    );
  }
});

test('refuses snapshot reuse for evidence-provider, missing-evidence, and no-creator-text reasons', () => {
  for (const blocked of ['EVIDENCE_PROVIDER_DEFERRED', 'MISSING_EVIDENCE_RETRY', 'NO_CREATOR_TEXT_AVAILABLE']) {
    const row = makeRow({ reason_codes: ['UNIFIED_SEMANTIC_HOLD', blocked] });
    assert.equal(
      canReuseAdmissionEvidenceSnapshot(row, 'UC_REUSE_TEST_1', NOW_MS),
      false,
      `expected re-fetch when blocked reason ${blocked} is present`,
    );
  }
  assert.equal(
    canReuseAdmissionEvidenceSnapshot(makeRow({ reason_codes: ['PROVIDER_RETRY_WITHOUT_ATTEMPT', 'EVIDENCE_PROVIDER_DEFERRED'] }), 'UC_REUSE_TEST_1', NOW_MS),
    false,
  );
  assert.equal(
    canReuseAdmissionEvidenceSnapshot(makeRow({ reason_codes: [] }), 'UC_REUSE_TEST_1', NOW_MS),
    false,
  );
});

test('refuses snapshot reuse when candidate status is not PROVIDER_DEFERRED', () => {
  for (const status of ['PENDING', 'WAITING_EVIDENCE', 'VERIFYING', 'ADMITTED', 'REJECTED_UNRELATED'] as const) {
    assert.equal(
      canReuseAdmissionEvidenceSnapshot(makeRow({ status }), 'UC_REUSE_TEST_1', NOW_MS),
      false,
      `expected re-fetch for status ${status}`,
    );
  }
});

test('refuses snapshot reuse for incomplete, missing, malformed, mismatched, stale, future, or tampered snapshots', () => {
  // Incomplete snapshot
  const partial = makeEvidence({ evidenceCoverage: 'PARTIAL', failureReason: 'TIMEOUT' });
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: partial }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // Missing snapshot
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: null }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // Malformed links, playlists, or country must return false instead of throwing
  const base = makeEvidence();
  const validHash = admissionEvidenceChecksum(base);
  const badLinks = { ...base, links: null } as unknown as AdmissionEvidence;
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: badLinks, evidence_hash: validHash }), 'UC_REUSE_TEST_1', NOW_MS), false);
  const badPlaylists = { ...base, playlists: 'oops' } as unknown as AdmissionEvidence;
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: badPlaylists, evidence_hash: validHash }), 'UC_REUSE_TEST_1', NOW_MS), false);
  const badCountry = { ...base, country: 42 } as unknown as AdmissionEvidence;
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: badCountry, evidence_hash: validHash }), 'UC_REUSE_TEST_1', NOW_MS), false);
  const badVideos = { ...base, videos: [null, ...base.videos] } as unknown as AdmissionEvidence;
  assert.equal(admissionEvidenceChecksum(badVideos), validHash, 'canonical projection drops null video entry');
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: badVideos, evidence_hash: validHash }), 'UC_REUSE_TEST_1', NOW_MS), false);
  const badLinkEntry = { ...base, links: [123] } as unknown as AdmissionEvidence;
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: badLinkEntry, evidence_hash: validHash }), 'UC_REUSE_TEST_1', NOW_MS), false);
  const badPlaylistEntry = { ...base, playlists: [{ name: 42 }] } as unknown as AdmissionEvidence;
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: badPlaylistEntry, evidence_hash: validHash }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // Channel ID mismatch
  const wrongChannel = makeEvidence({ channelId: 'UC_OTHER' });
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: wrongChannel }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // Stale fetchedAt past TTL
  const stale = makeEvidence({ fetchedAt: new Date(NOW_MS - DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS - 1_000).toISOString() });
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: stale }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // Missing or invalid fetchedAt
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: makeEvidence({ fetchedAt: '' }) }), 'UC_REUSE_TEST_1', NOW_MS), false);
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: makeEvidence({ fetchedAt: 'not-a-date' }) }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // Implausibly far future fetchedAt
  const future = makeEvidence({ fetchedAt: new Date(NOW_MS + 5 * 60 * 1000).toISOString() });
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_snapshot: future }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // Missing persisted checksum
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_hash: null }), 'UC_REUSE_TEST_1', NOW_MS), false);
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_hash: '   ' }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // Checksum mismatch (corrupted or tampered snapshot)
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow({ evidence_hash: 'sha256:deadbeef' }), 'UC_REUSE_TEST_1', NOW_MS), false);

  // TTL=0 disables reuse cleanly
  assert.equal(canReuseAdmissionEvidenceSnapshot(makeRow(), 'UC_REUSE_TEST_1', NOW_MS, 0), false);
});

test('preserves evidenceHash checksum equality when reusing a snapshot', () => {
  const snapshot = makeEvidence();
  const persistedHash = admissionEvidenceChecksum(snapshot);
  const row = makeRow({ evidence_snapshot: snapshot, evidence_hash: persistedHash });
  assert.equal(canReuseAdmissionEvidenceSnapshot(row, snapshot.channelId, NOW_MS), true);
  assert.equal(admissionEvidenceChecksum(row.evidence_snapshot!), persistedHash);
});

test('admissionEvidenceReuseTtlMs defaults safely and honors explicit env override including 0', () => {
  const previous = process.env.ADMISSION_EVIDENCE_REUSE_TTL_MS;
  try {
    delete process.env.ADMISSION_EVIDENCE_REUSE_TTL_MS;
    assert.equal(admissionEvidenceReuseTtlMs(undefined), DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS);
  } finally {
    if (previous === undefined) delete process.env.ADMISSION_EVIDENCE_REUSE_TTL_MS;
    else process.env.ADMISSION_EVIDENCE_REUSE_TTL_MS = previous;
  }
  assert.equal(admissionEvidenceReuseTtlMs(''), DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS);
  assert.equal(admissionEvidenceReuseTtlMs('invalid'), DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS);
  assert.equal(admissionEvidenceReuseTtlMs('-100'), DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS);
  assert.equal(admissionEvidenceReuseTtlMs('0'), 0);
  assert.equal(admissionEvidenceReuseTtlMs('3600000'), 3_600_000);
});
