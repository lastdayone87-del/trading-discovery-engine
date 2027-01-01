import { randomUUID } from 'node:crypto';
import type { ChannelRecord, DiscoverySource } from '../../src/types';
import { enqueueJob, getDb, getChannelById, hasActiveClassificationJob, insertChannelIfAbsent, upsertChannel, upsertChannelWithResult } from '../db';
import { CLASSIFICATION_JOB_TYPE, UNIFIED_VERIFIED_ADMISSION_SOURCES, buildClassificationJobPayload, classificationHandoffPriority, classificationQueryScopeKey, enrichmentJobIdempotencyKey, resolveClassificationDecouplingConfig } from '../classificationDecoupling';
import { enqueueClassificationJobAtomic, reconcileClassificationSighting } from '../dbCore';
import { mapClassificationOutcomeToFunnelOutcome } from '../classificationDecoupling';
import { validateChannelCountry } from '../countryValidator';
import { assertCountryAllowed } from '../countryExclusion';
import { evaluateLowAudienceGate, sanitizeSubscriberCountText } from '../lowAudienceGate';
import { resolveScopeEligibility } from '../scopeEligibility';
import { buildAdmissionConfirmedClassification } from './confirmedTrading';
import {
  COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE,
  COMMUNITY_ACQUISITION_FRESH_PRIORITY,
  COMMUNITY_RETRY_REASON,
  boundCommunityCachedRawDetails,
  buildCommunityRetryJobMetadata,
  communityAcquisitionRetryKey,
} from '../communityRetryPolicy';
import { admissionEvidenceChecksum, fetchAdmissionEvidence, isProviderEvidenceFailure } from './evidence';
import { ADMISSION_POLICY_VERSION, DEFAULT_AMBIGUOUS_RATE_CAP, independentCitationCount } from './policy';
import { classifyTradingRelevanceDetailed } from '../tradingRelevanceClassifier';
import { buildQwenDirectClassification } from '../qwenLane/directClassification';
import { buildDirectLookupCandidates, directDecisionFromRow, dominantScriptLanguage, getLatestQwenResultRow } from '../qwenLane/worker';
import { buildClassifierV13DirectClassification } from '../classifierV13/directClassification';
import { admissionEvidenceToSnapshot, evaluatePreSemanticGate, withAdmissionEvidenceFields } from './preSemanticGate';
import { hasMeaningfulCreatorFields } from '../evidenceEngine/creatorText';
import { recordProductionClassification } from '../classificationDiagnostics';
import type { RawChannelInput, VerificationDecision } from '../evidenceEngine/types';
import { evaluateDeterministicAdmission, evidenceToInput, tradingCitations, unrelatedCitations, categoryFallbackCitations } from './deterministic';
import {
  enqueueAdmissionVerification,
  findAdmissionCandidate,
  getAdmissionAmbiguousRate,
  getAdmissionMode,
  reconcileAdmissionSightings,
  recordAdmissionOutcome,
  safeJsonStringify,
  safeSliceText,
  updateAdmissionCandidate,
  type AdmissionCandidateRow,
} from './store';
import type {
  AdmissionCandidateInput,
  AdmissionDecision,
  AdmissionEvidence,
  AdmissionPolicyResult,
  AdmissionVerificationResult,
  SemanticCitation,
  SemanticJudgment,
} from './types';
import { decision2AllKeysCooling, discoveryEvidenceChecksum, discoveryEvidenceFingerprint, serializeDiscoveryFingerprint, evaluateUnifiedAdmission, findUnifiedEvaluation, unifiedDailyBudgetExhausted, unifiedEvidenceChecksum, unifiedLaneEnabled, unifiedLaneUnavailable, unifiedProviderUnavailable, type UnifiedEvaluation } from '../unifiedAdmission';
import { providerDeferredCandidateFields } from './types';
import type { DiscoveredChannelRaw } from '../youtube';
import { buildGlmDirectClassification } from '../glmLane/directClassification';
import { glmCascadeOperational } from '../glmLane/policy';
import { boundGlmCandidate, enqueueGlmClassification, findGlmDecisionForSnapshot, glmPendingJobExists, markGlmAdmissionHandoff } from '../glmLane/worker';
import { DECISION_2_OPERATION } from '../unifiedAdmission/decision2';
import { peekSemanticCapacityAvailable } from '../providerCapacityState';
import { configuredGeminiRoutes, geminiRouteOrg } from '../evidenceEngine/providers/GeminiSemanticProvider';

function evidenceHash(evidence: AdmissionEvidence): string {
  return admissionEvidenceChecksum(evidence);
}

/**
 * Semantic/GLM deferral reasons that already hold a complete evidence snapshot
 * and only need to wait for semantic/GLM capacity rather than refetching
 * YouTube metadata and videos.
 */
export const ELIGIBLE_SNAPSHOT_REUSE_REASON_CODES = [
  'GLM_BATCH_PENDING',
  'GLM_FALLTHROUGH',
  'DECISION2_CAPACITY_EXHAUSTED',
  'UNIFIED_SEMANTIC_HOLD',
] as const;

const ELIGIBLE_SNAPSHOT_REUSE_REASON_SET = new Set<string>(ELIGIBLE_SNAPSHOT_REUSE_REASON_CODES);

const BLOCKED_SNAPSHOT_REUSE_REASON_SET = new Set<string>([
  'EVIDENCE_PROVIDER_DEFERRED',
  'MISSING_EVIDENCE_RETRY',
  'NO_CREATOR_TEXT_AVAILABLE',
]);

export const DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SNAPSHOT_FUTURE_SKEW_MS = 60 * 1000;

export function admissionEvidenceReuseTtlMs(envValue: string | undefined = process.env.ADMISSION_EVIDENCE_REUSE_TTL_MS): number {
  const raw = String(envValue ?? '').trim();
  if (!raw) return DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_ADMISSION_EVIDENCE_REUSE_TTL_MS;
  return Math.floor(parsed);
}

/**
 * Guard for reusing a persisted COMPLETE evidence snapshot during a
 * PROVIDER_DEFERRED semantic/GLM retry. Refuses evidence failures, incomplete
 * snapshots, malformed entry shapes, mismatched channels, missing/corrupt
 * canonical creator-text checksums (channelId/channelName/description/links/
 * playlists/videos), and stale or implausibly future-dated fetches.
 */
export function canReuseAdmissionEvidenceSnapshot(
  row: Pick<AdmissionCandidateRow, 'status' | 'reason_codes' | 'evidence_snapshot' | 'evidence_hash'>,
  channelId: string,
  nowMs: number = Date.now(),
  ttlMs: number = admissionEvidenceReuseTtlMs(),
): row is Pick<AdmissionCandidateRow, 'status' | 'reason_codes' | 'evidence_hash'> & { evidence_snapshot: AdmissionEvidence } {
  if (ttlMs <= 0) return false;
  if (row.status !== 'PROVIDER_DEFERRED') return false;
  const reasons = Array.isArray(row.reason_codes) ? row.reason_codes : [];
  if (!reasons.some(code => ELIGIBLE_SNAPSHOT_REUSE_REASON_SET.has(code))) return false;
  if (reasons.some(code => BLOCKED_SNAPSHOT_REUSE_REASON_SET.has(code))) return false;
  const snapshot = row.evidence_snapshot;
  if (!snapshot || typeof snapshot !== 'object') return false;
  if (snapshot.evidenceCoverage !== 'COMPLETE') return false;
  if (snapshot.channelId !== channelId) return false;
  if (typeof snapshot.channelName !== 'string' || !Array.isArray(snapshot.videos) || !Array.isArray(snapshot.links)) return false;
  if (!snapshot.videos.every(video => Boolean(video) && typeof video === 'object' && typeof video.title === 'string' && typeof video.description === 'string')) return false;
  if (!snapshot.links.every(link => typeof link === 'string')) return false;
  if (snapshot.playlists !== undefined && (!Array.isArray(snapshot.playlists) || !snapshot.playlists.every(p => Boolean(p) && typeof p === 'object' && typeof p.name === 'string'))) return false;
  if (snapshot.country !== undefined && typeof snapshot.country !== 'string') return false;
  if (typeof snapshot.fetchedAt !== 'string' || !snapshot.fetchedAt.trim()) return false;
  const fetchedAtMs = Date.parse(snapshot.fetchedAt);
  if (!Number.isFinite(fetchedAtMs)) return false;
  if (fetchedAtMs > nowMs + MAX_SNAPSHOT_FUTURE_SKEW_MS) return false;
  if (nowMs - fetchedAtMs > ttlMs) return false;
  const persistedHash = typeof row.evidence_hash === 'string' ? row.evidence_hash.trim() : '';
  if (!persistedHash) return false;
  try {
    if (admissionEvidenceChecksum(snapshot) !== persistedHash) return false;
  } catch {
    return false;
  }
  return true;
}

function unifiedSourceReasonPrefix(evaluation: UnifiedEvaluation): string {
  return evaluation.source === 'GLYPH_CLUSTER' ? 'UNIFIED_GLYPH_CLUSTER' : 'UNIFIED_DECISION_2';
}

/**
 * Map the persisted unified evaluation onto the existing admission judgment
 * shape. The verdict is not recomputed here: the evaluator owns the decision,
 * and its citations are audit evidence extracted from the same snapshot.
 */
function unifiedJudgment(evaluation: UnifiedEvaluation): SemanticJudgment {
  const citations: SemanticCitation[] = evaluation.citations.map(citation => ({
    ...citation,
    supports: evaluation.decision === 'REJECT' ? 'UNRELATED' : 'TRADING',
  }));
  return {
    mainSubject: evaluation.decision === 'REJECT' ? 'UNRELATED' : 'TRADING',
    tradingFocus: Math.max(0, Math.min(100, evaluation.probability * 100)),
    unrelatedDomains: evaluation.decision === 'REJECT'
      ? [{ domain: 'NON_TRADING_SEMANTIC', confidence: 1 - evaluation.probability }]
      : [],
    incidentalTradingMentions: [],
    citations,
    explanation: `${evaluation.source} classified the channel ${evaluation.decision} at p=${evaluation.probability.toFixed(3)} (activity=${evaluation.activityProbability.toFixed(3)}). Evidence checksum ${evaluation.evidenceChecksum}.`,
    model: evaluation.model,
    provider: evaluation.source === 'GLYPH_CLUSTER' ? 'glyph_cluster' : 'gemini_decision2',
    raw: {
      evaluationKey: evaluation.evaluationKey,
      decision: evaluation.decision,
      source: evaluation.source,
      probability: evaluation.probability,
      activityProbability: evaluation.activityProbability,
      secondOpinion: evaluation.secondOpinion,
      reasonCodes: evaluation.reasonCodes,
    },
  };
}

function unifiedPolicy(
  evaluation: UnifiedEvaluation,
  independent: { trading: number; unrelated: number },
): AdmissionPolicyResult {
  const prefix = unifiedSourceReasonPrefix(evaluation);
  const admitted = evaluation.decision === 'ADMIT';
  return {
    decision: admitted ? 'ADMIT' : 'REJECT_UNRELATED',
    status: admitted ? 'ADMITTED' : 'REJECTED_UNRELATED',
    reasonCodes: [`${prefix}_${admitted ? 'ADMIT' : 'REJECT'}`, ...evaluation.reasonCodes],
    rejected: !admitted,
    admitted,
    hold: false,
    ambiguous: false,
    // Honest terminal-reject accounting: a reject is only committed after
    // the >=2-independent-citation coverage gate in the caller, never on a
    // raw non-empty citation list.
    citationsValid: admitted ? independent.trading >= 1 : independent.unrelated >= 2,
    independentUnrelatedCitations: admitted ? 0 : independent.unrelated,
    independentTradingCitations: admitted ? independent.trading : 0,
    effectiveRole: 'PRIMARY',
    review: false,
  };
}

/**
 * Snapshot-only audits do not acquire evidence, so they must not consume an
 * evidence attempt or turn an incomplete snapshot into terminal expiry.
 */
export function nextAdmissionEvidenceAttempt(currentAttempts: number | undefined, preserved: boolean): number {
  const current = Number(currentAttempts || 0);
  return preserved ? current : current + 1;
}

export function admissionEvidenceExpired(
  attempts: number,
  preserved: boolean,
  expiresAt: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (preserved) return false;
  return attempts >= 3 || (expiresAt ? Date.parse(expiresAt) <= now : false);
}

function retryDelayMs(attempt: number): number {
  if (attempt <= 1) return 60 * 60 * 1000;
  if (attempt === 2) return 6 * 60 * 60 * 1000;
  return 24 * 60 * 60 * 1000;
}

export function isTransientGlmFailureReason(reason: string | null | undefined): boolean {
  const value = String(reason || '').trim();
  if (!value) return true;
  if (
    value === 'GLM_N_ROUTED_TO_NEXT_STAGE'
    || value === 'GLM_U_ROUTED_TO_NEXT_STAGE'
    || value === 'GLM_CASCADE_DISABLED'
    || value === 'GLM_API_KEY_MISSING'
    || value === 'NO_EVIDENCE'
  ) {
    return false;
  }
  if (/^GLM_HTTP_429_(?:1113|1311|1308|1310)\b/i.test(value)) return false;
  return /^GLM_HTTP_429|^GLM_HTTP_5|^GLM_CALL_FAILED|^GLM_INCOMPLETE_BATCH|^GLM_RESPONSE_BODY_READ_FAILED|^GLM_VERDICT_MISSING|abort|timeout|fetch failed|econnreset|socket hang up/i.test(value);
}

export function glmDeferAttemptCount(reasonCodes: unknown): number {
  if (!Array.isArray(reasonCodes)) return 0;
  let max = 0;
  for (const code of reasonCodes) {
    const match = /^GLM_DEFER_ATTEMPT_(\d+)$/.exec(String(code || ''));
    if (match) max = Math.max(max, Number(match[1]) || 0);
  }
  return max;
}

export function formatPgErrorDiagnostics(error: unknown): Record<string, unknown> {
  const err = error as Record<string, unknown> | null;
  if (!err || typeof err !== 'object') return { message: String(error) };
  return {
    message: typeof err.message === 'string' ? err.message : String(error),
    ...(err.code ? { code: String(err.code) } : {}),
    ...(err.detail ? { detail: String(err.detail) } : {}),
    ...(err.where ? { where: String(err.where) } : {}),
    ...(err.schema ? { schema: String(err.schema) } : {}),
    ...(err.table ? { table: String(err.table) } : {}),
    ...(err.column ? { column: String(err.column) } : {}),
    ...(err.position ? { position: String(err.position) } : {}),
    ...(typeof err.stack === 'string' ? { stack: err.stack.split('\n').slice(0, 8).join('\n') } : {}),
  };
}

function admittedChannel(input: {
  evidence: AdmissionEvidence;
  decisionId: string;
  status: 'ADMITTED' | 'ADMITTED_AMBIGUOUS';
  source: DiscoverySource;
  now: string;
}): ChannelRecord {
  const candidate = input.evidence;
  return {
    channel_id: candidate.channelId,
    channel_name: candidate.channelName,
    youtube_url: candidate.youtubeUrl,
    country: 'UNKNOWN',
    country_status: 'UNCERTAIN',
    confidence_score: 0,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'CLASSIFICATION_PENDING',
    scan_attempts: 0,
    discovery_source: input.source,
    first_seen: input.now,
    last_checked: input.now,
    inspection_trail: [{
      step: 'BIO',
      title: 'Semantic admission',
      status: 'FOUND',
      details: `Admitted by ${ADMISSION_POLICY_VERSION} (${input.status}); trading decision carries into the pipeline without re-running semantic classification.`,
      timestamp: input.now,
    }],
    subscriber_count: candidate.subscriberCount,
    channel_thumbnail_url: `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
    trading_status: 'UNCERTAIN',
    trading_confidence_score: 0,
    trading_category: 'General Trading',
  };
}

type AdmissionWriteClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
};

export async function reconcileDeferredAdmissionSightings(input: {
  candidateId?: string;
  channelId: string;
  status: 'ADMITTED' | 'ADMITTED_AMBIGUOUS';
}, clientOverride?: AdmissionWriteClient): Promise<void> {
  const db = clientOverride || await getDb();
  let candidateId = input.candidateId;
  if (!candidateId) {
    const candidate = await db.query(
      `SELECT id FROM semantic_admission_candidates WHERE channel_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [input.channelId],
    );
    candidateId = candidate.rows[0]?.id ? String(candidate.rows[0].id) : undefined;
  }
  if (!candidateId) throw new Error('ADMISSION_CANDIDATE_MISSING');
  await reconcileAdmissionSightings({
    candidateId,
    channelId: input.channelId,
    status: input.status,
    client: db,
  });
}

export async function markChannelAdmitted(input: {
  /** Optional: resolved from the channel when omitted. */
  candidateId?: string;
  channelId: string;
  decisionId: string;
  status: 'ADMITTED' | 'ADMITTED_AMBIGUOUS';
  /** When true, caller runs reconcileDeferredAdmissionSightings after Gate 3 enqueue. */
  deferSightingReconciliation?: boolean;
}, clientOverride?: AdmissionWriteClient): Promise<void> {
  const db = clientOverride || await getDb();
  await db.query(
    `UPDATE channels SET admitted_at=COALESCE(admitted_at,now()), admission_status=$2, admission_decision_id=$3, updated_at=now() WHERE channel_id=$1`,
    [input.channelId, input.status, input.decisionId],
  );
  if (input.deferSightingReconciliation) return;
  // The channel row is now durable, so the original discovery sightings can
  // safely report this as a persisted fresh creator. Page novelty and
  // continuation read these sightings; without this projection the admission
  // remains invisible until (and unless) a later classification rewrites it.
  await reconcileDeferredAdmissionSightings({
    candidateId: input.candidateId,
    channelId: input.channelId,
    status: input.status,
  }, db);
}

const SEMANTIC_ADMISSION_PROVIDERS = new Set([
  'gemini_semantic',
  'gemini_free_semantic',
  'qwen_semantic',
]);

/**
 * Guard against `resumeAdmissionDecisionSource()`'s defaulted `'SEMANTIC'`
 * label: a row that lost provider, raw.source, and model provenance must never
 * be treated as a verified completed semantic decision during cooldown.
 */
export function hasExplicitSemanticProvenance(input: {
  decisionSource?: string | null;
  provider?: string | null;
  model?: string | null;
  rawSource?: string | null;
}): boolean {
  if (input.decisionSource !== 'SEMANTIC') return false;
  const provider = String(input.provider || '').trim().toLowerCase();
  if (SEMANTIC_ADMISSION_PROVIDERS.has(provider)) return true;
  const rawSource = String(input.rawSource || '').trim().toUpperCase();
  if (rawSource === 'SEMANTIC') return true;
  const model = String(input.model || '').trim().toLowerCase();
  return Boolean(model) && model !== 'unknown';
}

export function buildDirectAdmissionConfirmedChannel(input: {
  evidence: AdmissionEvidence;
  candidate: DiscoveredChannelRaw;
  existing: ChannelRecord | null;
  decisionId: string;
  source: DiscoverySource;
  countryStatus: ChannelRecord['country_status'];
  countryScore: number;
  detectedCreatorCountry?: string | null;
  now: string;
}): { channel: ChannelRecord; shouldEnqueueGate3: boolean; skippedForRejectedCountry: boolean; fallbackToClassify?: boolean } {
  const { evidence, candidate, existing, decisionId, source, countryStatus, countryScore, detectedCreatorCountry, now } = input;
  const resolvedCountry = detectedCreatorCountry ?? (existing?.country && existing.country !== 'UNKNOWN' ? existing.country : 'UNKNOWN');
  const scopeEligibility = resolveScopeEligibility(resolvedCountry === 'UNKNOWN' ? null : resolvedCountry);

  if (countryStatus === 'REJECTED' && existing?.country_status !== 'CONFIRMED' && existing?.scan_status !== 'COMPLETED') {
    const rejectedChannel: ChannelRecord = existing
      ? {
        ...existing,
        country: resolvedCountry,
        country_status: 'REJECTED',
        scope_eligibility: scopeEligibility,
        confidence_score: countryScore,
        scan_status: 'SKIPPED_EXCLUDED',
        admitted_at: existing.admitted_at || now,
        admission_status: 'ADMITTED',
        admission_decision_id: decisionId,
        last_checked: now,
      }
      : {
        channel_id: evidence.channelId,
        channel_name: evidence.channelName,
        youtube_url: evidence.youtubeUrl,
        country: resolvedCountry,
        country_status: 'REJECTED',
        scope_eligibility: scopeEligibility,
        confidence_score: countryScore,
        discord_status: 'UNCERTAIN',
        discord_invite: null,
        scan_status: 'SKIPPED_EXCLUDED',
        scan_attempts: 0,
        discovery_source: source,
        first_seen: now,
        last_checked: now,
        inspection_trail: [],
        subscriber_count: evidence.subscriberCount,
        channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(evidence.channelName)}&background=0f172a&color=38bdf8&bold=true`,
        trading_status: 'UNCERTAIN',
        trading_confidence_score: 0,
        trading_category: 'General Trading',
        admitted_at: now,
        admission_status: 'ADMITTED',
        admission_decision_id: decisionId,
      };
    return { channel: rejectedChannel, shouldEnqueueGate3: false, skippedForRejectedCountry: true };
  }

  const classifierInput: RawChannelInput = {
    channel_id: evidence.channelId,
    channel_name: evidence.channelName,
    description: evidence.description || '',
    country: resolvedCountry === 'UNKNOWN' ? undefined : resolvedCountry,
    location_tag: evidence.country,
    external_links: evidence.links || [],
    videos: (evidence.videos || []).map(video => ({
      id: video.videoId,
      title: video.title,
      description: video.description,
      published_at: video.publishedAt,
    })),
    video_titles: (evidence.videos || []).map(video => video.title),
    video_descriptions: (evidence.videos || []).map(video => video.description),
    videoDescriptionsAuthoritative: candidate.videoDescriptionsAuthoritative,
    playlists: evidence.playlists,
    enrichment_stage: Math.max(1, candidate.enrichmentStage || 0, Number(evidence.evidenceStage || 0)),
    channelBioAuthoritative: true,
    topic_details: evidence.topics,
  };
  let tradingVal = buildAdmissionConfirmedClassification(classifierInput, candidate).result;
  const rediscoveryChecksum = discoveryEvidenceChecksum({
    channelName: classifierInput.channel_name,
    description: classifierInput.description,
  });
  const rediscoveryFingerprint = discoveryEvidenceFingerprint({
    channelName: classifierInput.channel_name,
    description: classifierInput.description,
  });
  if (rediscoveryChecksum) {
    tradingVal = {
      ...tradingVal,
      breakdown: {
        ...tradingVal.breakdown,
        rediscovery_evidence_checksum: tradingVal.breakdown.rediscovery_evidence_checksum
          || (rediscoveryFingerprint
            ? serializeDiscoveryFingerprint(rediscoveryFingerprint)
            : rediscoveryChecksum),
      },
    };
  }

  const existingTerminalCountryRejected = existing?.country_status === 'REJECTED';
  const existingTerminalTradingRejected = Boolean(
    existing && (
      existing.trading_status === 'NON_TRADING'
      || existing.trading_status === 'HUMAN_REJECTED'
      || ['SKIPPED_EXCLUDED', 'SKIPPED_NON_TRADING', 'SKIPPED_LOW_AUDIENCE', 'FAILED_PERMANENT'].includes(existing.scan_status)
    ),
  );
  if (existingTerminalCountryRejected || existingTerminalTradingRejected) {
    return {
      channel: existing!,
      shouldEnqueueGate3: false,
      skippedForRejectedCountry: existingTerminalCountryRejected,
    };
  }

  if (existing?.scan_status === 'LOCKED') {
    return {
      channel: existing,
      shouldEnqueueGate3: false,
      skippedForRejectedCountry: false,
    };
  }

  const existingCompleted = existing?.scan_status === 'COMPLETED';
  const alreadyConfirmedCompleted = existingCompleted && existing?.trading_status === 'TRADING_CONFIRMED';
  if (alreadyConfirmedCompleted) {
    return {
      channel: existing!,
      shouldEnqueueGate3: false,
      skippedForRejectedCountry: false,
    };
  }
  if (existingCompleted && countryStatus === 'REJECTED') {
    // Preserve COMPLETED rows unchanged rather than overwriting with REJECTED/SKIPPED_EXCLUDED.
    return {
      channel: existing!,
      shouldEnqueueGate3: false,
      skippedForRejectedCountry: false,
    };
  }
  if (tradingVal.status !== 'TRADING_CONFIRMED') {
    if (existingCompleted) {
      // Do not reopen a COMPLETED row back to CLASSIFICATION_PENDING / CLASSIFY.
      return {
        channel: existing!,
        shouldEnqueueGate3: false,
        skippedForRejectedCountry: false,
      };
    }
    return {
      channel: existing || {
        channel_id: evidence.channelId,
        channel_name: evidence.channelName,
        youtube_url: evidence.youtubeUrl,
        country: resolvedCountry,
        country_status: countryStatus,
        scope_eligibility: scopeEligibility,
        confidence_score: countryScore,
        discord_status: 'UNCERTAIN',
        discord_invite: null,
        scan_status: 'CLASSIFICATION_PENDING',
        scan_attempts: 0,
        discovery_source: source,
        first_seen: now,
        last_checked: now,
        inspection_trail: [],
        subscriber_count: evidence.subscriberCount,
        channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(evidence.channelName)}&background=0f172a&color=38bdf8&bold=true`,
        trading_status: 'UNCERTAIN',
        trading_confidence_score: tradingVal.confidenceScore,
        trading_category: tradingVal.category,
        admitted_at: now,
        admission_status: 'ADMITTED',
        admission_decision_id: decisionId,
      },
      shouldEnqueueGate3: false,
      skippedForRejectedCountry: false,
      fallbackToClassify: true,
    };
  }

  const nextScanStatus: ChannelRecord['scan_status'] = existingCompleted ? 'COMPLETED' : 'PENDING';
  const nextCountryStatus: ChannelRecord['country_status'] =
    existing?.country_status === 'CONFIRMED' && countryStatus !== 'CONFIRMED'
      ? 'CONFIRMED'
      : countryStatus;
  const nextCountry = existing?.country_status === 'CONFIRMED' && countryStatus !== 'CONFIRMED'
    ? existing.country
    : resolvedCountry;
  const baseTrail = existing?.inspection_trail || [];
  const stepTrail = [
    ...baseTrail,
    {
      step: 'BIO' as const,
      title: 'Semantic admission (direct confirm)',
      status: 'FOUND' as const,
      details: `Admitted by ${ADMISSION_POLICY_VERSION} (ADMITTED) and confirmed directly as TRADING_CONFIRMED; Gate 3 Discord/Moli crawl routed to bounded community queue.`,
      timestamp: now,
    },
  ];
  const activityFields = {
    ...(candidate.latestUploadAt ? { latest_upload_at: candidate.latestUploadAt } : {}),
    ...(candidate.uploadsLast30Days !== undefined ? { uploads_last_30_days: candidate.uploadsLast30Days } : {}),
    ...(candidate.uploadsLast90Days !== undefined ? { uploads_last_90_days: candidate.uploadsLast90Days } : {}),
    ...(candidate.uploadsLast365Days !== undefined ? { uploads_last_365_days: candidate.uploadsLast365Days } : {}),
    ...(candidate.activityBand ? { activity_band: candidate.activityBand } : {}),
    ...(candidate.activityScore !== undefined ? { activity_score: candidate.activityScore } : {}),
    ...(candidate.activityObservedAt ? { activity_observed_at: candidate.activityObservedAt } : {}),
    ...(candidate.countryMetadataStatus ? { country_metadata_status: candidate.countryMetadataStatus } : {}),
  };
  const channel: ChannelRecord = existing
    ? {
      ...existing,
      country: nextCountry,
      country_status: nextCountryStatus,
      scope_eligibility: resolveScopeEligibility(nextCountry === 'UNKNOWN' ? null : nextCountry),
      confidence_score: Math.max(Number(existing.confidence_score || 0), countryScore),
      trading_status: 'TRADING_CONFIRMED',
      trading_confidence_score: tradingVal.confidenceScore,
      trading_category: tradingVal.category,
      trading_relevance_breakdown: tradingVal.breakdown,
      scan_status: nextScanStatus,
      admitted_at: existing.admitted_at || now,
      admission_status: 'ADMITTED',
      admission_decision_id: decisionId,
      subscriber_count: evidence.subscriberCount ?? existing.subscriber_count,
      last_checked: now,
      inspection_trail: stepTrail,
      ...activityFields,
    }
    : {
      channel_id: evidence.channelId,
      channel_name: evidence.channelName,
      youtube_url: evidence.youtubeUrl,
      country: nextCountry,
      country_status: nextCountryStatus,
      scope_eligibility: resolveScopeEligibility(nextCountry === 'UNKNOWN' ? null : nextCountry),
      confidence_score: countryScore,
      discord_status: 'PENDING',
      discord_invite: null,
      scan_status: 'PENDING',
      scan_attempts: 0,
      discovery_source: source,
      first_seen: now,
      last_checked: now,
      inspection_trail: stepTrail,
      subscriber_count: evidence.subscriberCount,
      channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(evidence.channelName)}&background=0f172a&color=38bdf8&bold=true`,
      trading_status: 'TRADING_CONFIRMED',
      trading_confidence_score: tradingVal.confidenceScore,
      trading_category: tradingVal.category,
      trading_relevance_breakdown: tradingVal.breakdown,
      admitted_at: now,
      admission_status: 'ADMITTED',
      admission_decision_id: decisionId,
      ...activityFields,
    };

  return {
    channel,
    shouldEnqueueGate3: !existingCompleted,
    skippedForRejectedCountry: false,
  };
}

/**
 * Route Gate 3 Discord/Moli crawling for a freshly confirmed ADMITTED channel
 * to the bounded RETRY_COMMUNITY_ACQUISITION queue at priority 20 (above older
 * retries at 15, below manual 25 and VERIFY 30), carrying bounded cached
 * metadata so inspectAndValidateChannel avoids unnecessary forceLiveFetch scrapes.
 */
export async function enqueuePostAdmissionGate3Crawl(input: {
  channelId: string;
  candidate: DiscoveredChannelRaw;
  source: DiscoverySource;
  queryRunId?: string;
  pageNumber?: number;
  admissionDecisionId: string;
}): Promise<boolean> {
  const metadata = buildCommunityRetryJobMetadata({
    code: COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE,
    retryReason: COMMUNITY_RETRY_REASON.COMMUNITY_REQUIRED_ACQUISITION_FAILURE,
    retrySource: 'INSPECTION',
  });
  const cachedMetadata = boundCommunityCachedRawDetails({
    ...input.candidate,
    queryRunId: input.queryRunId ?? input.candidate.queryRunId,
    queryPageNumber: input.pageNumber ?? input.candidate.queryPageNumber,
  });
  const quotaOrigin = input.candidate.quotaOrigin === 'PROBE' ? 'PROBE' : 'NORMAL';
  const payload = {
    channelId: input.channelId,
    ...metadata,
    postAdmissionSettle: true,
    source: input.source,
    quotaOrigin,
    ...(input.queryRunId ? { queryRunId: input.queryRunId } : {}),
    ...(typeof input.pageNumber === 'number' ? { queryPageNumber: input.pageNumber } : {}),
    admissionDecisionId: input.admissionDecisionId,
    cachedMetadata,
  };
  const job = await enqueueJob('RETRY_COMMUNITY_ACQUISITION', payload, {
    idempotencyKey: communityAcquisitionRetryKey(input.channelId),
    priority: COMMUNITY_ACQUISITION_FRESH_PRIORITY,
    maxAttempts: 5,
  });
  if (job.reopen_blocked) return false;
  // Upgrade an existing pending/processing retry job's priority and attach
  // cachedMetadata + settlement marker without rewinding clickOffsets or retry
  // progress. Sticky PROBE quotaOrigin is never downgraded to NORMAL.
  // The worker reloads durable jobs.payload before settling so concurrent
  // upgrades to a PROCESSING job are not lost.
  const db = await getDb();
  const updateRes = await db.query(
    `UPDATE jobs
        SET priority = GREATEST(priority, $2),
            payload = payload || jsonb_build_object(
              'postAdmissionSettle', true,
              'source', COALESCE(payload->>'source', $3::text),
              'admissionDecisionId', $4::text,
              'quotaOrigin', CASE WHEN payload->>'quotaOrigin' = 'PROBE' OR $8::text = 'PROBE'
                                  THEN 'PROBE' ELSE COALESCE(payload->>'quotaOrigin', $8::text) END,
              'cachedMetadata', CASE
                WHEN $5::jsonb ? 'aboutEvidenceAuthoritative' THEN $5::jsonb
                ELSE (
                  (CASE WHEN jsonb_typeof(payload->'cachedMetadata') = 'object'
                        THEN payload->'cachedMetadata' ELSE '{}'::jsonb END) || $5::jsonb
                )
                - CASE WHEN ($5::jsonb ? 'description' OR $5::jsonb ? 'channelLinks')
                            AND NOT ($5::jsonb ? 'aboutEvidenceAuthoritative')
                       THEN 'aboutEvidenceAuthoritative' ELSE '__keep__' END
                - CASE WHEN ($5::jsonb ? 'description' OR $5::jsonb ? 'channelLinks')
                            AND NOT ($5::jsonb ? 'aboutEvidenceAuthoritative')
                       THEN 'aboutEvidenceObservedAt' ELSE '__keep__' END
                - CASE WHEN ($5::jsonb ? 'videoDescriptions' OR $5::jsonb ? 'videos')
                            AND NOT ($5::jsonb ? 'videoDescriptionsAuthoritative')
                       THEN 'videoDescriptionsAuthoritative' ELSE '__keep__' END
              END
            ) || CASE WHEN $6::text IS NOT NULL AND NOT (payload ? 'queryRunId')
                      THEN jsonb_build_object('queryRunId', $6::text) ELSE '{}'::jsonb END
              || CASE WHEN $7::int IS NOT NULL AND NOT (payload ? 'queryPageNumber')
                      THEN jsonb_build_object('queryPageNumber', $7::int) ELSE '{}'::jsonb END,
            updated_at = now()
      WHERE id = $1 AND status IN ('PENDING', 'PROCESSING')`,
    [
      job.id,
      COMMUNITY_ACQUISITION_FRESH_PRIORITY,
      input.source,
      input.admissionDecisionId,
      JSON.stringify(cachedMetadata),
      input.queryRunId ?? null,
      typeof input.pageNumber === 'number' ? Math.trunc(input.pageNumber) : null,
      quotaOrigin,
    ],
  );
  if (!updateRes.rowCount) {
    // A concurrent worker finished or closed this retry job between enqueueJob
    // and UPDATE. Treat an already-completed and settled owner as success so
    // admission retries never reopen finished work; retry otherwise.
    const latestRes = await db.query(
      `SELECT status, payload FROM jobs WHERE id = $1`,
      [job.id],
    );
    const latestRow = latestRes.rows?.[0];
    if (latestRow?.status === 'COMPLETED' && latestRow?.payload?.postAdmissionSettled === true) {
      return true;
    }
    return false;
  }
  return true;
}

export function isUsableAdmissionEvidenceSnapshot(
  evidence: AdmissionEvidence | null | undefined,
  expectedChannelId: string,
): evidence is AdmissionEvidence {
  return Boolean(
    evidence
    && typeof evidence === 'object'
    && evidence.channelId === expectedChannelId
    && typeof evidence.channelName === 'string'
    && Array.isArray(evidence.videos)
    && evidence.videos.every(
      video => Boolean(
        video
        && typeof video === 'object'
        && typeof video.title === 'string'
        && typeof video.description === 'string',
      ),
    )
    && Array.isArray(evidence.links)
    && evidence.links.every(link => typeof link === 'string'),
  );
}

async function confirmAdmittedChannelDirectly(input: {
  evidence: AdmissionEvidence;
  candidate: DiscoveredChannelRaw;
  existing: ChannelRecord | null;
  decisionId: string;
  targetCountry: string;
  source: DiscoverySource;
  query?: string;
  queryId?: number;
  queryRunId?: string;
  discoveryJobId?: string;
  pageNumber?: number;
  jobId?: string;
}): Promise<{ queued: boolean; skippedForRejectedCountry: boolean }> {
  const now = new Date().toISOString();
  const country = await validateChannelCountry({
    channelName: input.evidence.channelName,
    description: input.evidence.description,
    videoTitles: input.evidence.videos.map(video => video.title),
    videoDescriptions: input.evidence.videos.map(video => video.description),
    locationTag: input.evidence.country,
    externalLinks: input.evidence.links,
  }, input.targetCountry);

  let currentExisting = input.existing;
  let projection = buildDirectAdmissionConfirmedChannel({
    evidence: input.evidence,
    candidate: input.candidate,
    existing: currentExisting,
    decisionId: input.decisionId,
    source: input.source,
    countryStatus: country.status,
    countryScore: country.score,
    detectedCreatorCountry: country.detectedCreatorCountry,
    now,
  });

  let applied = false;
  if (!currentExisting) {
    if (projection.skippedForRejectedCountry) {
      // Match the repository contract: do not persist a brand-new row for a
      // rejected-country outcome; sighting reconciliation records persisted=false.
      applied = true;
    } else {
      const inserted = await insertChannelIfAbsent(projection.channel);
      if (inserted) {
        input.candidate.admissionNewlyCreated = true;
        applied = true;
      } else {
        // Another writer inserted this channel concurrently; reload durable state
        // and recompute instead of overwriting a potentially completed row.
        currentExisting = await getChannelById(input.evidence.channelId);
        projection = buildDirectAdmissionConfirmedChannel({
          evidence: input.evidence,
          candidate: input.candidate,
          existing: currentExisting,
          decisionId: input.decisionId,
          source: input.source,
          countryStatus: country.status,
          countryScore: country.score,
          detectedCreatorCountry: country.detectedCreatorCountry,
          now,
        });
      }
    }
  }
  const upgradesCompletedUncertain = Boolean(
    currentExisting
    && currentExisting.scan_status === 'COMPLETED'
    && currentExisting.trading_status !== projection.channel.trading_status
    && projection.channel.trading_status === 'TRADING_CONFIRMED',
  );
  if (
    !applied
    && currentExisting
    && !projection.fallbackToClassify
    && !projection.skippedForRejectedCountry
    && (projection.shouldEnqueueGate3 || upgradesCompletedUncertain)
  ) {
    const snapshot = {
      country: currentExisting.country,
      country_status: currentExisting.country_status,
      scan_status: currentExisting.scan_status,
      trading_status: currentExisting.trading_status,
    };
    applied = await upsertChannelWithResult(projection.channel, {
      preserveDiscordOnUpdate: true,
      requireStatusSnapshot: snapshot,
    });
  } else if (
    !applied
    && currentExisting
    && projection.skippedForRejectedCountry
    && currentExisting.country_status !== 'REJECTED'
    && currentExisting.country_status !== 'CONFIRMED'
    && currentExisting.scan_status !== 'COMPLETED'
  ) {
    const snapshot = {
      country: currentExisting.country,
      country_status: currentExisting.country_status,
      scan_status: currentExisting.scan_status,
      trading_status: currentExisting.trading_status,
    };
    applied = await upsertChannelWithResult(projection.channel, {
      preserveDiscordOnUpdate: true,
      requireStatusSnapshot: snapshot,
    });
  } else if (!applied && currentExisting && !projection.shouldEnqueueGate3) {
    applied = true;
  }

  let authoritative = projection.channel;
  let shouldEnqueueGate3 = projection.shouldEnqueueGate3;
  let skippedForRejectedCountry = projection.skippedForRejectedCountry;
  if (!applied) {
    // Snapshot write lost a race: reconcile and decide Gate 3 enqueue from
    // the durable row rather than our stale projection.
    const latest = await getChannelById(input.evidence.channelId);
    console.warn(JSON.stringify({
      event: 'admission_direct_confirm_snapshot_stale',
      channelId: input.evidence.channelId,
      latestCountryStatus: latest?.country_status ?? null,
      latestTradingStatus: latest?.trading_status ?? null,
      latestScanStatus: latest?.scan_status ?? null,
      timestamp: new Date().toISOString(),
    }));
    if (!latest) {
      return { queued: false, skippedForRejectedCountry: false };
    }
    authoritative = latest;
    const latestTerminal = latest.country_status === 'REJECTED'
      || latest.trading_status === 'NON_TRADING'
      || latest.trading_status === 'HUMAN_REJECTED'
      || ['COMPLETED', 'SKIPPED_EXCLUDED', 'SKIPPED_NON_TRADING', 'SKIPPED_LOW_AUDIENCE', 'FAILED_PERMANENT'].includes(latest.scan_status);
    shouldEnqueueGate3 = !latestTerminal && latest.trading_status === 'TRADING_CONFIRMED';
    skippedForRejectedCountry = latest.country_status === 'REJECTED';
  }

  await markChannelAdmitted({
    channelId: input.evidence.channelId,
    decisionId: input.decisionId,
    status: 'ADMITTED',
    deferSightingReconciliation: !(projection.fallbackToClassify && applied),
  });
  if (projection.fallbackToClassify && applied) {
    const queued = await enqueueClassificationAfterAdmission({
      candidate: input.candidate,
      evidenceStage: input.evidence.evidenceStage,
      targetCountry: input.targetCountry,
      source: input.source,
      query: input.query,
      queryId: input.queryId,
      queryRunId: input.queryRunId,
      discoveryJobId: input.discoveryJobId,
      pageNumber: input.pageNumber,
      admissionDecisionId: input.decisionId,
    });
    return { queued, skippedForRejectedCountry: false };
  }
  // Enqueue Gate 3 BEFORE both admission and classification sighting
  // reconciliation so a persistent reconciliation failure can never leave an
  // admitted PENDING row without a crawl job (enqueue is idempotent via
  // communityAcquisitionRetryKey).
  if (shouldEnqueueGate3) {
    const queued = await enqueuePostAdmissionGate3Crawl({
      channelId: input.evidence.channelId,
      candidate: input.candidate,
      source: input.source,
      queryRunId: input.queryRunId,
      pageNumber: input.pageNumber,
      admissionDecisionId: input.decisionId,
    });
    if (!queued) {
      return { queued: false, skippedForRejectedCountry: false };
    }
  }
  await reconcileDeferredAdmissionSightings({
    channelId: input.evidence.channelId,
    status: 'ADMITTED',
  });
  // Propagate sighting-reconciliation failures so admission retries durably
  // without blocking or losing Gate 3 crawl ownership.
  await reconcileClassificationSighting({
    channelId: input.evidence.channelId,
    funnelOutcome: mapClassificationOutcomeToFunnelOutcome({
      countryStatus: authoritative.country_status,
      tradingStatus: authoritative.trading_status || 'TRADING_CONFIRMED',
    }),
    countryOutcome: authoritative.country_status,
    tradingOutcome: authoritative.trading_status || 'TRADING_CONFIRMED',
    persisted: !skippedForRejectedCountry,
    jobId: input.jobId,
    metadata: { directAdmissionConfirm: true },
    includeAdmissionUncertain: skippedForRejectedCountry && authoritative.country_status === 'REJECTED',
  });

  return { queued: true, skippedForRejectedCountry: shouldEnqueueGate3 ? false : skippedForRejectedCountry };
}

async function enqueueClassificationAfterAdmission(input: {
  candidate: DiscoveredChannelRaw;
  /** Stage that produced the admission evidence snapshot (1 on first
   * acquisition, 2 on a bounded retry). A retry may have collected stage-2
   * playlists/videos while the candidate still reports stage 0. */
  evidenceStage?: number;
  targetCountry: string;
  source: DiscoverySource;
  query?: string;
  queryId?: number;
  queryRunId?: string;
  discoveryJobId?: string;
  pageNumber?: number;
  admissionDecisionId?: string;
  /** Set on resume from the decision ledger's own evidence_hash so a stale
   * candidate row hash can never authorize cooldown bypass. */
  evidenceHashAuthoritative?: boolean;
  /** Set on resume from the decision ledger's semantic_output so a defaulted
   * SEMANTIC source label can never authorize cooldown bypass. */
  semanticProvenanceExplicit?: boolean;
}): Promise<boolean> {
  // Admission has already completed its evidence-acquisition side effect when
  // it captured a video or playlist sample. Record that acquisition stage on
  // the handoff so a later stage-1 ENRICH_CHANNEL job does not fetch the same
  // channel evidence a second time. A metadata-only admission keeps the
  // original stage and remains eligible for legitimate enrichment.
  const admissionAlreadyEnriched = Boolean(input.candidate.videos?.length || input.candidate.playlists?.length);
  const candidate: DiscoveredChannelRaw = {
    ...input.candidate,
    admissionClassified: true,
    // Record the MAXIMUM acquired stage: the evidence snapshot's own stage
    // (a retry's stage-2 fetch), the candidate's prior stage, and 1. Never
    // downgrade to 1 — that would make a later stage-2 job repeat evidence
    // this admission already fetched.
    ...(admissionAlreadyEnriched ? {
      enrichmentStage: Math.max(1, input.candidate.enrichmentStage || 0, Number(input.evidenceStage || 0)),
    } : {}),
  };
  const decisionSource = String(candidate.admissionDecisionSource || '');
  const isUnifiedHashSource = (UNIFIED_VERIFIED_ADMISSION_SOURCES as readonly string[]).includes(decisionSource);
  const isSemanticHashSource = decisionSource === 'SEMANTIC';
  const hashAuthoritative = input.evidenceHashAuthoritative !== false;
  const semanticProvenanceOk = !isSemanticHashSource
    || (input.semanticProvenanceExplicit ?? hasExplicitSemanticProvenance({
      decisionSource,
      provider: candidate.admissionProvider,
      model: candidate.admissionModel,
    }));
  const hasEvidenceHash = typeof candidate.admissionEvidenceHash === 'string' && candidate.admissionEvidenceHash.trim().length > 0;
  if ((isUnifiedHashSource || isSemanticHashSource) && hashAuthoritative && semanticProvenanceOk && hasEvidenceHash) {
    const computedChecksum = unifiedEvidenceChecksum({
      channel_id: candidate.channelId,
      channel_name: candidate.channelName,
      description: candidate.description || '',
      external_links: candidate.channelLinks || [],
      playlists: candidate.playlists,
      videos: candidate.videos || (candidate.videoTitles || []).map((title, index) => ({
        title,
        description: candidate.videoDescriptions?.[index],
      })),
    });
    candidate.admissionEvidenceHashVerified = computedChecksum === candidate.admissionEvidenceHash;
  } else {
    delete candidate.admissionEvidenceHashVerified;
  }
  const payload = buildClassificationJobPayload({
    candidate,
    targetCountry: input.targetCountry,
    source: input.source,
    queryRunId: input.queryRunId,
    queryId: input.queryId,
    queryScopeKey: classificationQueryScopeKey({
      queryRunId: input.queryRunId,
      queryId: input.queryId,
      query: input.query || candidate.channelName,
      country: input.targetCountry,
    }),
    discoveryJobId: input.discoveryJobId || `admission:${candidate.channelId}`,
    quotaOrigin: candidate.quotaOrigin === 'PROBE' ? 'PROBE' : 'NORMAL',
    forceExtraction: false,
  });
  const job = await enqueueClassificationJobAtomic(candidate.channelId, payload, {
    priority: classificationHandoffPriority(payload),
    maxAttempts: 4,
    idempotencyKey: `admission-classify:${candidate.channelId}:${input.admissionDecisionId || 'v1'}`,
    preventCompletedReopen: true,
  });
  if (job == null) return await hasActiveClassificationJob(candidate.channelId);
  // A completed job already owns this decision; a blocked reopen is still a
  // completed classification attempt and must not put the worker in a retry loop.
  return job.status === 'PENDING' || job.status === 'PROCESSING' || job.status === 'COMPLETED';
}

export function candidateFromAdmissionRow(row: AdmissionCandidateRow): DiscoveredChannelRaw {
  const snapshot = row.evidence_snapshot;
  const raw = row.raw_observation || {};
  const hasSnapshot = snapshot != null;
  const snapshotVideos = Array.isArray(snapshot?.videos) ? snapshot.videos : [];
  const videos = snapshotVideos
    .filter(video => video && typeof video.title === 'string')
    .map(video => ({
      id: video.videoId,
      title: video.title,
      description: video.description || '',
      published_at: video.publishedAt,
    }));
  const snapshotLinks = Array.isArray(snapshot?.links) ? snapshot.links.filter(link => typeof link === 'string' && link.trim()) : [];
  const rawLinks = Array.isArray(raw.channelLinks) ? raw.channelLinks.filter((link): link is string => typeof link === 'string' && Boolean(link.trim())) : [];
  const links = hasSnapshot ? snapshotLinks : rawLinks;
  const rawTitles = Array.isArray(raw.videoTitles) ? raw.videoTitles : [];
  const rawDescriptions = Array.isArray(raw.videoDescriptions) ? raw.videoDescriptions : [];
  const snapshotDescription = typeof snapshot?.description === 'string' ? snapshot.description.trim() : '';
  const snapshotName = typeof snapshot?.channelName === 'string' ? snapshot.channelName.trim() : '';
  const snapshotUrl = typeof snapshot?.youtubeUrl === 'string' ? snapshot.youtubeUrl.trim() : '';
  return {
    channelId: row.channel_id,
    channelName: snapshotName || row.channel_name,
    youtubeUrl: snapshotUrl || row.youtube_url,
    // The admission evidence snapshot contains the full creator-owned sample
    // (bio, recent videos and descriptions) that the admission model saw. When
    // a snapshot exists, never fall back to raw_observation: those fields are
    // the sparse search match, not creator evidence the judge evaluated.
    description: hasSnapshot ? snapshotDescription : String(raw.description ?? ''),
    videos: videos.length ? videos : undefined,
    videoTitles: hasSnapshot ? videos.map(video => video.title) : rawTitles,
    videoDescriptions: hasSnapshot ? videos.map(video => video.description) : rawDescriptions,
    // Only snapshot video descriptions may vote. A bio-only COMPLETE snapshot
    // has no authoritative video sample, so the flag must stay false.
    videoDescriptionsAuthoritative: hasSnapshot && videos.length > 0 && snapshot?.evidenceCoverage === 'COMPLETE',
    ...(hasSnapshot
      && snapshot?.evidenceCoverage === 'COMPLETE'
      && snapshot?.aboutEvidenceAuthoritative === true
      && typeof snapshot?.aboutEvidenceObservedAt === 'string'
      ? { aboutEvidenceAuthoritative: true, aboutEvidenceObservedAt: snapshot.aboutEvidenceObservedAt }
      : {}),
    channelLinks: links.length ? links : undefined,
    externalLinkDetails: links.length ? links.map(url => ({ url })) : undefined,
    playlists: Array.isArray(snapshot?.playlists) ? snapshot.playlists : undefined,
    subscriberCount: snapshot?.subscriberCount ?? (typeof raw.subscriberCount === 'string' ? raw.subscriberCount : undefined),
    channelTopics: Array.isArray(snapshot?.topics) ? snapshot.topics : undefined,
    matchedDocument: (snapshot?.matchedDocument || row.matched_document) as unknown as DiscoveredChannelRaw['matchedDocument'],
    relationshipProvenance: (snapshot?.relationshipProvenance || raw.relationshipProvenance) as DiscoveredChannelRaw['relationshipProvenance'],
    locationTag: snapshot?.country || (typeof raw.locationTag === 'string' ? raw.locationTag : undefined),
    quotaOrigin: raw.quotaOrigin === 'PROBE' ? 'PROBE' : undefined,
  };
}

/**
 * Explicit review decisions carry a HUMAN key. Everything else is machine
 * provenance: deterministic-first rows are deterministic, and missing or
 * legacy semantic provenance stays semantic. Never infer HUMAN from absent
 * fields; that would reopen the confirmation shortcut.
 */
export function resumeAdmissionDecisionSource(input: {
  decisionKey?: string | null;
  semanticOutput?: Record<string, any> | null;
}): 'HUMAN' | 'DETERMINISTIC' | 'SEMANTIC' | 'CLASSIFIER_V12' | 'CLASSIFIER_V13' | 'QWEN' | 'GEMINI_DECISION_2' | 'GLYPH_CLUSTER' | 'GLM' {
  if (String(input.decisionKey || '').includes(':HUMAN:')) return 'HUMAN';
  if (String(input.decisionKey || '').includes(':DETERMINISTIC_AMBIGUOUS:')) return 'DETERMINISTIC';
  if (input.semanticOutput?.model === 'deterministic-first-v1') return 'DETERMINISTIC';
  // Persisted evaluator provenance wins over model-name substrings: model
  // names are env-overridable (DECISION_2_MODEL / GLYPH_MODEL), the recorded
  // provider/source are not. Model checks remain as legacy fallback.
  const recordedProvider = String(input.semanticOutput?.provider || '').toLowerCase();
  const recordedSource = String(input.semanticOutput?.raw?.source || '').toUpperCase();
  if (recordedProvider === 'gemini_decision2' || recordedSource === 'GEMINI_DECISION_2') return 'GEMINI_DECISION_2';
  if (recordedProvider === 'glyph_cluster' || recordedSource === 'GLYPH_CLUSTER') return 'GLYPH_CLUSTER';
  if (recordedProvider === 'glm_cascade' || recordedSource === 'GLM') return 'GLM';
  if (String(input.semanticOutput?.model || '').startsWith('classifier-v13')) return 'CLASSIFIER_V13';
  if (input.semanticOutput?.model === 'classifier-v12') return 'CLASSIFIER_V12';
  const model = String(input.semanticOutput?.model || '').toLowerCase();
  if (model.includes('gemini-decision-2')) return 'GEMINI_DECISION_2';
  if (model.includes('glyph-cluster')) return 'GLYPH_CLUSTER';
  if (model.startsWith('glm')) return 'GLM';
  if (model.startsWith('qwen')) return 'QWEN';
  return 'SEMANTIC';
}

export type AdmissionReviewAction = 'ADMIT' | 'REJECT' | 'REQUEUE';

export function parseAdmissionReviewAction(flags: {
  admit?: boolean;
  reject?: boolean;
  requeue?: boolean;
}): AdmissionReviewAction | null {
  const actions: AdmissionReviewAction[] = [];
  if (flags.admit) actions.push('ADMIT');
  if (flags.reject) actions.push('REJECT');
  if (flags.requeue) actions.push('REQUEUE');
  if (actions.length > 1) throw new Error('REVIEW_ACTION_CONFLICT');
  return actions[0] || null;
}

/**
 * Build the classification candidate from the full admission evidence
 * snapshot while preserving the discovery envelope. The discovery candidate is
 * often only a search-match payload; the snapshot is the creator-owned
 * bio/video sample the admission model actually evaluated. Keep the base row
 * so accounting flags (notably admissionNewlyCreated), thumbnail, activity,
 * query and nomination provenance survive the rebuild. Only creator-evidence
 * fields are replaced by the snapshot.
 */
export function classificationCandidateForAdmission(
  base: DiscoveredChannelRaw,
  row: AdmissionCandidateRow,
): DiscoveredChannelRaw {
  const evidence = candidateFromAdmissionRow(row);
  return {
    ...base,
    channelName: evidence.channelName,
    youtubeUrl: evidence.youtubeUrl,
    description: evidence.description,
    videos: evidence.videos,
    videoTitles: evidence.videoTitles,
    videoDescriptions: evidence.videoDescriptions,
    videoDescriptionsAuthoritative: evidence.videoDescriptionsAuthoritative,
    aboutEvidenceAuthoritative: evidence.aboutEvidenceAuthoritative,
    aboutEvidenceObservedAt: evidence.aboutEvidenceObservedAt,
    playlists: evidence.playlists,
    channelLinks: evidence.channelLinks,
    externalLinkDetails: evidence.externalLinkDetails,
    subscriberCount: evidence.subscriberCount ?? base.subscriberCount,
    matchedDocument: evidence.matchedDocument ?? base.matchedDocument,
    relationshipProvenance: evidence.relationshipProvenance ?? base.relationshipProvenance,
    locationTag: evidence.locationTag ?? base.locationTag,
    // The caller writes admission provenance immediately before building this
    // candidate; keep it explicit so a future field addition cannot silently
    // reintroduce the semantic shortcut.
    admissionDecisionId: base.admissionDecisionId,
    admissionStatus: base.admissionStatus,
    admissionDecisionSource: base.admissionDecisionSource,
    admissionConfirmedTrading: base.admissionConfirmedTrading,
    admissionTradingConfidence: base.admissionTradingConfidence,
    admissionCitations: base.admissionCitations,
    admissionModel: base.admissionModel,
    admissionProvider: base.admissionProvider,
    admissionEvidenceHash: base.admissionEvidenceHash,
    admissionCategory: base.admissionCategory,
    admissionNewlyCreated: base.admissionNewlyCreated,
  };
}

/**
 * Deterministic admission abstained: acquire creator-owned evidence before the
 * single full AI judge. The stage-1 enrichment payload deliberately carries no
 * semantic-admission judgment or confirmation marker.
 */
async function enqueueEnrichmentAfterAmbiguousAdmission(input: {
  candidate: DiscoveredChannelRaw;
  row: AdmissionCandidateRow;
  evidence: AdmissionEvidence;
  decisionId: string;
  targetCountry: string;
  source: DiscoverySource;
  query?: string;
  queryId?: number;
  queryRunId?: string;
  discoveryJobId?: string;
}): Promise<boolean> {
  const candidate = classificationCandidateForAdmission(input.candidate, {
    ...input.row,
    evidence_snapshot: input.evidence,
  });
  candidate.admissionDecisionId = input.decisionId;
  candidate.admissionStatus = 'ADMITTED_AMBIGUOUS';
  candidate.admissionDecisionSource = 'DETERMINISTIC';
  candidate.admissionConfirmedTrading = false;
  candidate.admissionTradingConfidence = 0;
  const payload = {
    channelId: candidate.channelId,
    targetCountry: input.targetCountry,
    source: input.source,
    query: input.query,
    queryId: input.queryId,
    queryRunId: input.queryRunId,
    discoveryJobId: input.discoveryJobId,
    candidate,
    enrichmentStage: 1,
    quotaOrigin: candidate.quotaOrigin === 'PROBE' ? 'PROBE' : 'NORMAL',
  };
  const db = await getDb();
  const activeStageOne = await db.query(
    `SELECT 1 FROM jobs
      WHERE type='ENRICH_CHANNEL' AND status IN ('PENDING','PROCESSING')
        AND payload->>'channelId'=$1 AND COALESCE(payload->>'enrichmentStage','')='1'
      LIMIT 1`,
    [candidate.channelId],
  );
  if (activeStageOne.rowCount) return true;
  const key = enrichmentJobIdempotencyKey(candidate.channelId, 1);
  const job = await enqueueJob('ENRICH_CHANNEL', payload, {
    priority: 10,
    maxAttempts: 4,
    idempotencyKey: key,
    preventCompletedReopen: true,
  });
  if (job.status === 'COMPLETED') {
    // Stage-1 enrichment already finished before the admission side effect
    // committed. The ENRICH_CHANNEL worker writes the fetched candidate back
    // into the job payload, so this is the enriched evidence, not the original
    // input. Reuse it and overlay this admission's provenance below.
    const enrichedCandidate = (job.payload?.candidate || candidate) as DiscoveredChannelRaw;
    return enqueueClassificationAfterAdmission({
      candidate: {
        ...enrichedCandidate,
        admissionDecisionId: candidate.admissionDecisionId,
        admissionStatus: candidate.admissionStatus,
        admissionDecisionSource: candidate.admissionDecisionSource,
        admissionConfirmedTrading: candidate.admissionConfirmedTrading,
        admissionTradingConfidence: candidate.admissionTradingConfidence,
        admissionCitations: candidate.admissionCitations,
        admissionModel: candidate.admissionModel,
        admissionProvider: candidate.admissionProvider,
        admissionEvidenceHash: candidate.admissionEvidenceHash,
        admissionCategory: candidate.admissionCategory,
        admissionNewlyCreated: candidate.admissionNewlyCreated,
      },
      targetCountry: input.targetCountry,
      source: input.source,
      query: input.query,
      queryId: input.queryId,
      queryRunId: input.queryRunId,
      discoveryJobId: input.discoveryJobId,
      admissionDecisionId: input.decisionId,
    });
  }
  return job.status === 'PENDING' || job.status === 'PROCESSING';
}

/**
 * Operator resolution for a retained NEEDS_REVIEW candidate. Review never
 * silently admits or rejects: the operator must choose ADMIT, REJECT or
 * REQUEUE, and the choice is recorded with the reviewer and reason.
 */
export async function resolveAdmissionReview(input: {
  channelId: string;
  action: 'ADMIT' | 'REJECT' | 'REQUEUE';
  reviewer: string;
  reason: string;
}): Promise<{ status: 'ADMITTED' | 'REJECTED_UNRELATED' | 'PENDING' }> {
  if (!input.channelId.trim()) throw new Error('REVIEW_CHANNEL_ID_REQUIRED');
  if (!input.reviewer.trim()) throw new Error('REVIEW_REVIEWER_REQUIRED');
  if (!input.reason.trim()) throw new Error('REVIEW_REASON_REQUIRED');
  const row = await findAdmissionCandidate(input.channelId);
  if (!row) throw new Error('REVIEW_CANDIDATE_MISSING');
  if (row.status !== 'NEEDS_REVIEW') throw new Error(`REVIEW_CANDIDATE_NOT_PENDING:${row.status}`);
  const candidate = candidateFromAdmissionRow(row);
  const targetCountry = row.target_country || '';
  const source = String(row.source) as DiscoverySource;
  const reasonCodes = [`HUMAN_REVIEW_${input.action}`, `REVIEWER_${input.reviewer}`, input.reason];

  if (input.action === 'REQUEUE') {
    const updated = await updateAdmissionCandidate({
      id: row.id,
      status: 'PENDING',
      decision: null,
      reasonCodes: [...reasonCodes, 'REVIEW_REQUEUE_RESETS_ATTEMPTS'],
      // A person is explicitly restarting the evidence lifecycle. Reset the
      // attempt counter so an exhausted review candidate is not immediately
      // exhausted again on its first retry.
      attempts: 0,
      nextCheckAt: null,
      expiresAt: null,
      expectedStatus: row.status,
      expectedAttempts: row.attempts,
    });
    if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
    const queued = await enqueueAdmissionVerification({
      candidate: {
        candidate,
        targetCountry,
        source,
        queryRunId: row.query_run_id || undefined,
        queryId: row.query_id || undefined,
        discoveryJobId: row.job_id || undefined,
        pageNumber: row.page_number || undefined,
        resultRank: row.result_rank || undefined,
      },
      idempotencyKey: `admission:${row.channel_id}:review:${Date.now()}`,
    });
    if (!queued || queued.reopen_blocked || (queued.status !== 'PENDING' && queued.status !== 'PROCESSING')) {
      throw new Error('REVIEW_REQUEUE_NOT_QUEUED');
    }
    return { status: 'PENDING' };
  }

  const evidence = (row.evidence_snapshot || null) as AdmissionEvidence | null;
  if (!evidence) throw new Error('REVIEW_EVIDENCE_MISSING');
  const decision = input.action === 'ADMIT' ? 'ADMIT' as const : 'REJECT_UNRELATED' as const;
  const status = input.action === 'ADMIT' ? 'ADMITTED' as const : 'REJECTED_UNRELATED' as const;
  if (input.action === 'REJECT') {
    // Project the rejection first. If this fails, the candidate remains open
    // and the operator can retry instead of losing the channel side effect.
    const existing = await getChannelById(row.channel_id);
    if (existing) {
      existing.trading_status = 'NON_TRADING';
      existing.trading_category = 'Unrelated';
      existing.scan_status = 'SKIPPED_NON_TRADING';
      existing.discord_status = 'UNCERTAIN';
      existing.discord_invite = null;
      existing.last_checked = new Date().toISOString();
      const written = await upsertChannelWithResult(existing, { allowDiscordClear: true });
      if (!written) {
        // The channel was confirmed while this admission review was open. A
        // rejected admission must not silently leave the confirmed row serving;
        // require the audited channel-review correction path instead.
        throw Object.assign(
          new Error('A confirmed trading channel requires the audited channel review workflow before rejection.'),
          { code: 'CONFIRMED_TRADING_REVIEW_REQUIRED' },
        );
      }
    }
  }
  if (input.action === 'ADMIT') {
    await assertCountryAllowed(targetCountry, `admission_human_review:${row.channel_id}`);
  }
  const recorded = await recordAdmissionOutcome({
    decision: {
      candidateId: row.id,
      decisionKey: `${row.id}:${decision}:HUMAN:${Date.now()}`,
      channelId: row.channel_id,
      decision,
      reasonCodes,
      evidenceHash: row.evidence_hash || undefined,
    },
    candidate: {
      id: row.id,
      status,
      decision,
      reasonCodes,
      evidence,
      evidenceHash: row.evidence_hash || undefined,
      attempts: Number(row.attempts || 0),
      nextCheckAt: null,
      expiresAt: null,
      expectedStatus: row.status,
      expectedAttempts: row.attempts,
    },
  });
  if (input.action === 'REJECT') return { status };

  const now = new Date().toISOString();
  const decisionId = recorded.decisionId || randomUUID();
  try {
    const existing = await getChannelById(row.channel_id);
    if (!existing) {
      candidate.admissionNewlyCreated = true;
      await insertChannelIfAbsent(admittedChannel({
        evidence,
        decisionId,
        status: 'ADMITTED',
        source,
        now,
      }));
      await markChannelAdmitted({ channelId: row.channel_id, decisionId, status: 'ADMITTED', deferSightingReconciliation: true });
    } else {
      existing.admitted_at = existing.admitted_at || now;
      existing.admission_status = 'ADMITTED';
      existing.admission_decision_id = decisionId;
      if (existing.scan_status === 'INTAKE_DEFERRED' || existing.scan_status === 'CLASSIFICATION_PENDING') {
        existing.scan_status = 'CLASSIFICATION_PENDING';
        existing.trading_status = 'UNCERTAIN';
      }
      await upsertChannel(existing, { preserveDiscordOnUpdate: true });
      await markChannelAdmitted({ channelId: row.channel_id, decisionId, status: 'ADMITTED', deferSightingReconciliation: true });
    }
    candidate.admissionDecisionId = decisionId;
    candidate.admissionStatus = 'ADMITTED';
    candidate.admissionDecisionSource = 'HUMAN';
    candidate.admissionConfirmedTrading = true;
    candidate.admissionTradingConfidence = 100;
    candidate.admissionCitations = Array.isArray(row.semantic_output?.citations) ? row.semantic_output.citations : [];
    candidate.admissionEvidenceHash = row.evidence_hash || undefined;
    candidate.admissionCategory = 'General Trading';
    const currentChannel = await getChannelById(row.channel_id);
    let channelForDirectConfirm = currentChannel || null;
    if (channelForDirectConfirm?.scan_status === 'LOCKED') {
      await reconcileDeferredAdmissionSightings({ channelId: row.channel_id, status: 'ADMITTED' });
      await reconcileClassificationSighting({
        channelId: row.channel_id,
        funnelOutcome: mapClassificationOutcomeToFunnelOutcome({
          countryStatus: channelForDirectConfirm.country_status,
          tradingStatus: channelForDirectConfirm.trading_status || 'UNCERTAIN',
        }),
        countryOutcome: channelForDirectConfirm.country_status,
        tradingOutcome: channelForDirectConfirm.trading_status || 'UNCERTAIN',
        persisted: true,
        metadata: { directAdmissionConfirm: true, lockedRowPreserved: true },
      });
      return { status };
    }
    const existingWasRejectedOrSkipped = Boolean(
      channelForDirectConfirm
      && channelForDirectConfirm.country_status !== 'REJECTED'
      && channelForDirectConfirm.scan_status !== 'COMPLETED'
      && (
        channelForDirectConfirm.trading_status === 'NON_TRADING'
        || channelForDirectConfirm.trading_status === 'HUMAN_REJECTED'
        || ['SKIPPED_EXCLUDED', 'SKIPPED_NON_TRADING', 'SKIPPED_LOW_AUDIENCE', 'FAILED_PERMANENT'].includes(channelForDirectConfirm.scan_status)
      ),
    );
    if (existingWasRejectedOrSkipped && channelForDirectConfirm) {
      if (
        channelForDirectConfirm.trading_status === 'TRADING_CONFIRMED'
        && channelForDirectConfirm.scan_status === 'FAILED_PERMANENT'
        && (
          evaluateLowAudienceGate(channelForDirectConfirm.subscriber_count || undefined).shouldSkipDeepEnrichment
          || evaluateLowAudienceGate(candidate.subscriberCount || undefined).shouldSkipDeepEnrichment
        )
      ) {
        const country = await validateChannelCountry({
          channelName: evidence.channelName,
          description: evidence.description,
          videoTitles: evidence.videos.map(video => video.title),
          videoDescriptions: evidence.videos.map(video => video.description),
          locationTag: evidence.country,
          externalLinks: evidence.links,
        }, targetCountry);
        const skippedForRejectedCountry = country.status === 'REJECTED'
          && channelForDirectConfirm.country_status !== 'CONFIRMED';
        const effectiveCountryStatus = skippedForRejectedCountry
          ? 'REJECTED'
          : channelForDirectConfirm.country_status;
        await reconcileDeferredAdmissionSightings({ channelId: row.channel_id, status: 'ADMITTED' });
        await reconcileClassificationSighting({
          channelId: row.channel_id,
          funnelOutcome: mapClassificationOutcomeToFunnelOutcome({
            countryStatus: effectiveCountryStatus,
            tradingStatus: channelForDirectConfirm.trading_status,
          }),
          countryOutcome: effectiveCountryStatus,
          tradingOutcome: channelForDirectConfirm.trading_status,
          persisted: !skippedForRejectedCountry,
          metadata: {
            directAdmissionConfirm: true,
            lowAudienceSkipped: true,
            ...(skippedForRejectedCountry ? { skippedForRejectedCountry: true } : {}),
          },
          includeAdmissionUncertain: skippedForRejectedCountry,
        });
        return { status };
      }
      // Explicit operator ADMIT override: reopen the terminal rejected/skipped
      // row before confirming directly and enqueueing Gate 3 crawl. Preserve an
      // already-confirmed trading status so dbCore's downgrade guard accepts it.
      const reopened: ChannelRecord = {
        ...channelForDirectConfirm,
        scan_status: 'CLASSIFICATION_PENDING',
        trading_status: channelForDirectConfirm.trading_status === 'TRADING_CONFIRMED'
          ? 'TRADING_CONFIRMED'
          : 'UNCERTAIN',
        last_checked: now,
      };
      const applied = await upsertChannelWithResult(reopened, {
        preserveDiscordOnUpdate: true,
        requireStatusSnapshot: {
          country: channelForDirectConfirm.country,
          country_status: channelForDirectConfirm.country_status,
          scan_status: channelForDirectConfirm.scan_status,
          trading_status: channelForDirectConfirm.trading_status,
        },
      });
      if (!applied) {
        throw new Error('ADMISSION_OVERRIDE_REOPEN_FAILED');
      }
      channelForDirectConfirm = reopened;
    }
    const direct = await confirmAdmittedChannelDirectly({
      evidence,
      candidate,
      existing: channelForDirectConfirm,
      decisionId,
      targetCountry,
      source,
      queryRunId: row.query_run_id || undefined,
      queryId: row.query_id || undefined,
      discoveryJobId: row.job_id || undefined,
      pageNumber: row.page_number || undefined,
    });
    if (!direct.queued && !direct.skippedForRejectedCountry) {
      throw new Error('ADMISSION_DIRECT_CRAWL_ENQUEUE_FAILED');
    }
    return { status };
  } catch (error) {
    // The ledger decision is already durable. Reopen the candidate rather than
    // leaving a human admission whose channel/classification side effect never
    // completed; the operator can safely retry.
    await updateAdmissionCandidate({
      id: row.id,
      status: 'NEEDS_REVIEW',
      decision: 'NEEDS_REVIEW',
      reasonCodes: [...reasonCodes, 'HUMAN_ADMIT_SIDE_EFFECT_FAILED', error instanceof Error ? error.message : String(error)],
      attempts: Number(row.attempts || 0),
      nextCheckAt: null,
      expiresAt: null,
      expectedStatus: 'ADMITTED',
      expectedAttempts: row.attempts,
    }).catch(() => undefined);
    throw error;
  }
}

export async function resumeAdmittedCandidate(input: AdmissionCandidateInput, row: AdmissionCandidateRow): Promise<boolean> {
  await assertCountryAllowed(input.targetCountry, `admission_resume:${input.candidate.channelId}`);
  const db = await getDb();
  const decision = await db.query(
    `SELECT id,decision,decision_key,semantic_output,evidence_hash FROM semantic_admission_decisions WHERE candidate_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [row.id],
  ).catch(() => null);
  let channel = await getChannelById(row.channel_id);
  const decisionId = channel?.admission_decision_id || decision?.rows[0]?.id || null;
  if (!decisionId) return false;
  const admissionStatus = row.status === 'ADMITTED_AMBIGUOUS' ? 'ADMITTED_AMBIGUOUS' : 'ADMITTED';
  if (!channel) {
    // The ledger decision committed but the channel write did not. Rebuild
    // the admitted projection from the durable decision instead of running a
    // fresh verification that could contradict the terminal admission.
    const evidence = (row.evidence_snapshot || null) as AdmissionEvidence | null;
    if (!evidence) return false;
    const now = new Date().toISOString();
    await insertChannelIfAbsent(admittedChannel({
      evidence,
      decisionId,
      status: admissionStatus,
      source: String(row.source) as DiscoverySource,
      now,
    }));
    await markChannelAdmitted({ channelId: row.channel_id, decisionId, status: admissionStatus });
    channel = await getChannelById(row.channel_id);
    if (!channel) return false;
  } else {
    // Repair the channel projection from the durable decision before resuming.
    // A crash between the ledger commit and the channel write can otherwise leave
    // a legacy row INTAKE_DEFERRED with no admission provenance while its
    // classification job is already durable.
    await db.query(
      `UPDATE channels
          SET admitted_at=COALESCE(admitted_at,now()),
              admission_status=$2,
              admission_decision_id=$3,
              scan_status=CASE WHEN scan_status IN ('INTAKE_DEFERRED','CLASSIFICATION_PENDING')
                               THEN 'CLASSIFICATION_PENDING' ELSE scan_status END,
              updated_at=now()
        WHERE channel_id=$1`,
      [row.channel_id, admissionStatus, decisionId],
    );
    channel.admission_status = admissionStatus;
    channel.admission_decision_id = decisionId;
    if (channel.scan_status === 'INTAKE_DEFERRED' || channel.scan_status === 'CLASSIFICATION_PENDING') {
      channel.scan_status = 'CLASSIFICATION_PENDING';
    }
    // Resume can repair an admission whose channel row was already written by
    // a previous attempt. Re-apply the sighting projection idempotently so a
    // stale persisted=false sighting is corrected without waiting for another
    // classification pass.
    await reconcileAdmissionSightings({
      candidateId: row.id,
      channelId: row.channel_id,
      status: admissionStatus,
    });
  }
  // The decision ledger is authoritative. A stale candidate projection must
  // not change the confidence or citations used by resumed classification.
  const semanticOutput = (decision?.rows[0]?.semantic_output || row.semantic_output) as Record<string, any> | null;
  // Only the review path's explicit HUMAN decision key may claim human
  // provenance. Legacy semantic judgments may have lost both provider and
  // model; defaulting them to HUMAN would let them take the shortcut. Default
  // to SEMANTIC so the full classifier owns the decision.
  const decisionSource = resumeAdmissionDecisionSource({
    decisionKey: decision?.rows[0]?.decision_key,
    semanticOutput,
  });
  input.candidate.admissionDecisionId = decisionId;
  input.candidate.admissionStatus = admissionStatus;
  input.candidate.admissionDecisionSource = decisionSource;
  input.candidate.admissionConfirmedTrading = admissionStatus === 'ADMITTED';
  const savedConfidence = semanticOutput?.tradingFocus;
  input.candidate.admissionTradingConfidence = savedConfidence === undefined || savedConfidence === null
    ? (admissionStatus === 'ADMITTED' && decisionSource !== 'SEMANTIC' ? (decisionSource === 'HUMAN' ? 100 : 90) : 0)
    : Number(savedConfidence);
  input.candidate.admissionCitations = Array.isArray(semanticOutput?.citations) ? semanticOutput.citations : [];
  input.candidate.admissionModel = semanticOutput?.model || undefined;
  // Retain retired 'groq_semantic' so pre-removal admission replays keep their historical attribution.
  input.candidate.admissionProvider = ['gemini_semantic', 'groq_semantic', 'gemini_free_semantic', 'qwen_semantic', 'gemini_decision2', 'glyph_cluster', 'glm_cascade'].includes(String(semanticOutput?.provider || ''))
    ? semanticOutput.provider
    : undefined;
  const decisionRow = decision?.rows[0] || null;
  const authoritativeDecisionHash = typeof decisionRow?.evidence_hash === 'string' && decisionRow.evidence_hash.trim()
    ? decisionRow.evidence_hash
    : undefined;
  input.candidate.admissionEvidenceHash = authoritativeDecisionHash || row.evidence_hash || undefined;
  input.candidate.admissionCategory = 'General Trading';
  if (admissionStatus === 'ADMITTED_AMBIGUOUS' && decisionSource === 'DETERMINISTIC') {
    const evidence = (row.evidence_snapshot || null) as AdmissionEvidence | null;
    if (!evidence) return false;
    const queued = await enqueueEnrichmentAfterAmbiguousAdmission({
      candidate: input.candidate,
      row,
      evidence,
      decisionId,
      targetCountry: input.targetCountry,
      source: input.source,
      query: input.query,
      queryId: input.queryId,
      queryRunId: input.queryRunId,
      discoveryJobId: input.discoveryJobId,
    });
    if (!queued) throw new Error('ADMISSION_ENRICHMENT_ENQUEUE_FAILED');
    return true;
  }
  if (admissionStatus === 'ADMITTED') {
    const evidence = (row.evidence_snapshot || null) as AdmissionEvidence | null;
    if (isUsableAdmissionEvidenceSnapshot(evidence, row.channel_id)) {
      const directResult = await confirmAdmittedChannelDirectly({
        evidence,
        candidate: classificationCandidateForAdmission(input.candidate, row),
        existing: channel,
        decisionId,
        targetCountry: input.targetCountry,
        source: input.source,
        query: input.query,
        queryId: input.queryId,
        queryRunId: input.queryRunId,
        discoveryJobId: input.discoveryJobId,
        pageNumber: input.pageNumber,
      });
      if (!directResult.queued) throw new Error('ADMISSION_GATE3_ENQUEUE_FAILED');
      return true;
    }
  }
  const queued = await enqueueClassificationAfterAdmission({
    candidate: classificationCandidateForAdmission(input.candidate, row),
    targetCountry: input.targetCountry,
    source: input.source,
    query: input.query,
    queryId: input.queryId,
    queryRunId: input.queryRunId,
    discoveryJobId: input.discoveryJobId,
    pageNumber: input.pageNumber,
    admissionDecisionId: channel.admission_decision_id || undefined,
    evidenceHashAuthoritative: Boolean(authoritativeDecisionHash),
    semanticProvenanceExplicit: hasExplicitSemanticProvenance({
      decisionSource,
      provider: (decisionRow?.semantic_output as Record<string, any> | null)?.provider,
      model: (decisionRow?.semantic_output as Record<string, any> | null)?.model,
      rawSource: (decisionRow?.semantic_output as Record<string, any> | null)?.raw?.source,
    }),
  });
  if (!queued) throw new Error('ADMISSION_CLASSIFICATION_ENQUEUE_FAILED');
  return true;
}


/** Provider outages returned as UNCERTAIN must stay retryable. */
export function isPreCatalogProviderDeferredDecision(decision: VerificationDecision): boolean {
  const reports = decision.evidenceCollection?.providers || [];
  const semanticReports = reports.filter(provider => /semantic/.test(String(provider.provider)));
  const semanticServed = semanticReports.some(provider => provider.outcome === 'EXECUTED_WITH_EVIDENCE');
  const semanticAttempted = semanticReports.filter(provider =>
    !['SUPPRESSED_BY_POLICY', 'NOT_APPLICABLE'].includes(String(provider.outcome)));
  const semanticUnavailable = semanticAttempted.length > 0 && semanticAttempted.every(provider =>
    provider.availability === 'FAILED'
    || /^FAILED_/.test(String(provider.outcome))
    || provider.outcome === 'UNAVAILABLE_CONFIGURATION');
  const precisionDeferred = (decision.decisionPolicy?.reasonCodes || []).some(code =>
    /PRECISION_ADJUDICATOR_(UNAVAILABLE|OUTAGE|CAPACITY_DEFERRED)|PRECISION_DEFERRAL/.test(code));
  return (semanticUnavailable && !semanticServed) || precisionDeferred;
}

export interface VerifyAdmissionOptions {
  row?: AdmissionCandidateRow;
  existingChannel?: ChannelRecord | null;
  dryRun?: boolean;
  /** Test seam: whether Gemini Decision 2 semantic capacity is available.
   * Production defaults to the durable provider-capacity circuit; the
   * Guardrail-1 precheck consults this before any semantic call. */
  decision2CapacityAvailable?: () => Promise<boolean>;
  /** Test seam: GLM async-lane enqueue (defaults to the durable GLM lane). */
  glmEnqueue?: (
    channelId: string,
    reasonOrContext: string | Parameters<typeof enqueueGlmClassification>[2],
    maybeContext?: Parameters<typeof enqueueGlmClassification>[2],
  ) => Promise<string | null>;
  /** Test seam: existing GLM verdict lookup for the live snapshot. */
  glmFindDecision?: typeof findGlmDecisionForSnapshot;
  /** Test seam: whether any GLM job already exists for the channel. */
  glmPendingExists?: (channelId: string) => Promise<boolean>;
  /** Legacy revalidation only: retire an existing unrelated row from the dashboard. */
  archiveRejectedExistingChannel?: boolean;
  /** Test/cohort seam: evaluate this evidence instead of refetching it. */
  evidenceOverride?: AdmissionEvidence;
  /** Snapshot-only audits must not spend an evidence attempt or expire. */
  evidenceAttemptsPreserved?: boolean;
  /** Durable admission job id for provider-ledger attribution. */
  jobId?: string;
  /** Query run id for provider-ledger attribution (defaults to input.queryRunId). */
  runId?: string;
}

export type AdmissionLowAudienceDecision =
  | { skip: false }
  | {
    skip: true;
    sanitizedSubscriberCount: string;
    subscriberCountNumber: number;
    preservedConfirmed: boolean;
    shouldUpdateExistingChannel: boolean;
    reasonCodes: string[];
  };

/**
 * Pure decision helper for the VERIFY_CHANNEL_ADMISSION low-audience (<30)
 * budget gate. Only skips when subscriber count is explicitly present,
 * numeric, and parseable; missing, null, empty, hidden, or handle-shaped
 * values always fail open. Never downgrades an existing TRADING_CONFIRMED or
 * terminally rejected channel row.
 */
export function evaluateAdmissionLowAudienceSkip(
  evidence: { subscriberCount?: string | null },
  existing?: Pick<ChannelRecord, 'country_status' | 'trading_status' | 'scan_status'> | null,
  threshold = 30,
): AdmissionLowAudienceDecision {
  const sanitizedSubscriberCount = sanitizeSubscriberCountText(evidence.subscriberCount);
  const gate = evaluateLowAudienceGate(sanitizedSubscriberCount, threshold);
  if (!gate.shouldSkipDeepEnrichment || !sanitizedSubscriberCount || gate.subscriberCountNumber === undefined) {
    return { skip: false };
  }
  const preservedConfirmed = existing?.trading_status === 'TRADING_CONFIRMED';
  const alreadyTerminalRejected = Boolean(
    existing && (
      existing.country_status === 'REJECTED'
      || existing.trading_status === 'NON_TRADING'
      || existing.trading_status === 'HUMAN_REJECTED'
      || ['SKIPPED_EXCLUDED', 'SKIPPED_NON_TRADING', 'FAILED_PERMANENT'].includes(existing.scan_status)
    ),
  );
  return {
    skip: true,
    sanitizedSubscriberCount,
    subscriberCountNumber: gate.subscriberCountNumber,
    preservedConfirmed,
    shouldUpdateExistingChannel: Boolean(existing && !preservedConfirmed && !alreadyTerminalRejected),
    reasonCodes: [
      'LOW_AUDIENCE_SKIP',
      `SUBSCRIBER_COUNT_${gate.subscriberCountNumber}`,
      ...(preservedConfirmed ? ['PRESERVED_TRADING_CONFIRMED'] : []),
    ],
  };
}

export async function verifyAdmissionCandidate(
  input: AdmissionCandidateInput,
  options: VerifyAdmissionOptions = {},
): Promise<AdmissionVerificationResult> {
  const row = options.row || await findAdmissionCandidate(input.candidate.channelId);
  if (!row) throw new Error('ADMISSION_CANDIDATE_MISSING');
  if (options.evidenceOverride && options.evidenceOverride.channelId !== input.candidate.channelId) {
    throw new Error('ADMISSION_EVIDENCE_CHANNEL_MISMATCH');
  }
  await assertCountryAllowed(input.targetCountry, `admission_worker:${input.candidate.channelId}`);
  const reusedEvidence = !options.evidenceOverride
    && canReuseAdmissionEvidenceSnapshot(row, input.candidate.channelId)
    ? row.evidence_snapshot
    : undefined;
  if (reusedEvidence) {
    console.log(`[ChannelAdmission] reusing complete evidence snapshot for ${input.candidate.channelId} (fetchedAt=${reusedEvidence.fetchedAt})`);
  }
  const rawEvidence = options.evidenceOverride ?? reusedEvidence ?? await fetchAdmissionEvidence({
    candidate: input.candidate,
    targetCountry: input.targetCountry,
    source: input.source,
    query: input.query,
    queryId: input.queryId,
    queryRunId: input.queryRunId,
    pageNumber: input.pageNumber,
    resultRank: input.resultRank,
    // First acquisition is always stage 1. A bounded evidence retry may spend
    // the stage-2 playlist search, but never on the initial attempt.
    stage: Number(row.attempts || 0) >= 1 ? 2 : 1,
  });
  const evidence = JSON.parse(safeJsonStringify(rawEvidence)) as AdmissionEvidence;
  const hash = evidenceHash(evidence);

  if (evidence.evidenceCoverage === 'COMPLETE') {
    const country = await validateChannelCountry({
      channelName: evidence.channelName,
      description: evidence.description,
      videoTitles: evidence.videos.map(video => video.title),
      videoDescriptions: evidence.videos.map(video => video.description),
      locationTag: evidence.country,
      externalLinks: evidence.links,
    }, input.targetCountry);
    if (country.status === 'REJECTED') {
      const reasonCodes = ['COUNTRY_POLICY_REJECTED', country.rejectionReason || 'COUNTRY_REJECTED'];
      if (!options.dryRun) {
        // Apply the legacy channel side effect first. If it fails, the
        // candidate stays retryable instead of becoming a terminal rejection
        // that the worker will refuse to resume.
        const existing = options.existingChannel === undefined ? await getChannelById(evidence.channelId) : options.existingChannel;
        if (existing) {
          existing.country = country.detectedCreatorCountry || existing.country;
          existing.country_status = 'REJECTED';
          existing.scan_status = 'SKIPPED_EXCLUDED';
          existing.trading_status = existing.trading_status || 'UNCERTAIN';
          existing.last_checked = new Date().toISOString();
          await upsertChannel(existing, { allowDiscordClear: true });
        }
        await recordAdmissionOutcome({
          decision: {
            candidateId: row.id,
            decisionKey: `${row.id}:REJECT_COUNTRY:${hash}`,
            channelId: evidence.channelId,
            decision: 'REJECT_COUNTRY',
            reasonCodes,
            evidenceHash: hash,
          },
          candidate: {
            id: row.id,
            status: 'REJECTED_COUNTRY',
            decision: 'REJECT_COUNTRY',
            reasonCodes,
            evidence,
            evidenceHash: hash,
            attempts: nextAdmissionEvidenceAttempt(row.attempts, options.evidenceAttemptsPreserved === true),
            expectedStatus: row.status,
            expectedAttempts: row.attempts,
          },
        });
      }
      return {
        channelId: evidence.channelId,
        channelName: evidence.channelName,
        decision: 'REJECT_COUNTRY',
        status: 'REJECTED_COUNTRY',
        reasonCodes,
        evidence,
      };
    }

    // Low-Audience Budget Gate (<30 subscribers): run strictly after COMPLETE
    // evidence has cleared country rejection, BEFORE deterministic, Decision 2,
    // Glyph, GLM, or v13 evaluation. Requiring COMPLETE evidence guarantees
    // country policy is never bypassed on a partial fetch (and partial fetches
    // never call semantic/v13 evaluators anyway). Missing, null, empty, hidden,
    // or handle-shaped values always fail open.
    const preReadExisting = options.existingChannel;
    const preliminarySkip = evaluateAdmissionLowAudienceSkip(evidence, preReadExisting);
    if (preliminarySkip.skip) {
      const existing = preReadExisting === undefined ? await getChannelById(evidence.channelId) : preReadExisting;
      const lowAudienceSkip = evaluateAdmissionLowAudienceSkip(evidence, existing);
      if (!lowAudienceSkip.skip) {
        throw new Error('LOW_AUDIENCE_EVALUATION_INCONSISTENT');
      }
      const { sanitizedSubscriberCount, subscriberCountNumber, preservedConfirmed, shouldUpdateExistingChannel, reasonCodes } = lowAudienceSkip;
      console.log(
        `[ChannelAdmission] Skipping low-audience candidate '${evidence.channelName}' (${evidence.channelId}): subscribers=${sanitizedSubscriberCount} (${subscriberCountNumber} < 30)${preservedConfirmed ? ' [preserving existing TRADING_CONFIRMED channel]' : ''}`,
      );
      if (!options.dryRun) {
        if (existing && shouldUpdateExistingChannel) {
          const snapshot = {
            country_status: existing.country_status,
            scan_status: existing.scan_status,
            trading_status: existing.trading_status,
          };
          const now = new Date().toISOString();
          existing.subscriber_count = sanitizedSubscriberCount;
          existing.scan_status = 'SKIPPED_LOW_AUDIENCE';
          existing.last_checked = now;
          existing.inspection_trail = [
            ...(existing.inspection_trail || []),
            {
              step: 'BIO',
              title: 'Low-Audience Budget Gate',
              status: 'SKIPPED',
              details: `Subscribers: ${sanitizedSubscriberCount} (< 30). Skipped in VERIFY_CHANNEL_ADMISSION before semantic/v13 evaluation.`,
              timestamp: now,
            },
          ];
          const applied = await upsertChannelWithResult(existing, {
            preserveDiscordOnUpdate: true,
            requireStatusSnapshot: snapshot,
          });
          if (!applied) {
            const latest = await getChannelById(evidence.channelId);
            console.warn(JSON.stringify({
              event: 'admission_low_audience_channel_snapshot_stale',
              channelId: evidence.channelId,
              latestCountryStatus: latest?.country_status ?? null,
              latestTradingStatus: latest?.trading_status ?? null,
              latestScanStatus: latest?.scan_status ?? null,
              timestamp: now,
            }));
          }
        }
        await recordAdmissionOutcome({
          decision: {
            candidateId: row.id,
            decisionKey: `${row.id}:SKIP_LOW_AUDIENCE:${hash}`,
            channelId: evidence.channelId,
            decision: 'SKIP_LOW_AUDIENCE',
            reasonCodes,
            evidenceHash: hash,
          },
          candidate: {
            id: row.id,
            status: 'SKIPPED_LOW_AUDIENCE',
            decision: 'SKIP_LOW_AUDIENCE',
            reasonCodes,
            evidence,
            evidenceHash: hash,
            attempts: nextAdmissionEvidenceAttempt(row.attempts, options.evidenceAttemptsPreserved === true || Boolean(reusedEvidence)),
            expectedStatus: row.status,
            expectedAttempts: row.attempts,
          },
        });
      }
      return {
        channelId: evidence.channelId,
        channelName: evidence.channelName,
        decision: 'SKIP_LOW_AUDIENCE',
        status: 'SKIPPED_LOW_AUDIENCE',
        reasonCodes,
        evidence,
      };
    }
  }

  if (evidence.evidenceCoverage !== 'COMPLETE') {
    const providerFailure = isProviderEvidenceFailure(evidence.failureReason);
    if (providerFailure) {
      // Quota, rate-limit and transient provider failures are infrastructure
      // waits. Keep the candidate, its evidence and its attempt count exactly
      // as they are; retry later without expiry.
      const reasonCodes = ['PROVIDER_RETRY_WITHOUT_ATTEMPT', 'EVIDENCE_PROVIDER_DEFERRED', evidence.failureReason || 'EVIDENCE_PROVIDER_FAILURE'];
      if (!options.dryRun) {
        const updated = await updateAdmissionCandidate({
          id: row.id,
          ...providerDeferredCandidateFields(row.attempts),
          decision: null,
          reasonCodes,
          evidence,
          evidenceHash: hash,
          nextCheckAt: new Date(Date.now() + retryDelayMs(1)).toISOString(),
          expectedStatus: row.status,
          expectedAttempts: row.attempts,
        });
        if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
      }
      return {
        channelId: evidence.channelId,
        channelName: evidence.channelName,
        decision: 'PROVIDER_DEFERRED',
        status: 'PROVIDER_DEFERRED',
        reasonCodes,
        evidence,
        decisionSource: 'SEMANTIC',
        priority: 20,
      };
    }
    const attempts = nextAdmissionEvidenceAttempt(row.attempts, options.evidenceAttemptsPreserved === true);
    const expired = admissionEvidenceExpired(attempts, options.evidenceAttemptsPreserved === true, row.expires_at);
    const status = expired ? 'EXPIRED_MISSING_EVIDENCE' : 'WAITING_EVIDENCE';
    const reasonCodes = [expired ? 'MISSING_EVIDENCE_EXPIRED' : 'MISSING_EVIDENCE_RETRY', evidence.failureReason || 'EVIDENCE_INCOMPLETE'];
    if (!options.dryRun) {
      await updateAdmissionCandidate({
        id: row.id,
        status,
        decision: expired ? 'HOLD_MISSING_EVIDENCE' : null,
        reasonCodes,
        evidence,
        evidenceHash: hash,
        attempts,
        nextCheckAt: expired ? null : new Date(Date.now() + retryDelayMs(attempts)).toISOString(),
        expiresAt: row.expires_at || new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
        expectedStatus: row.status,
        expectedAttempts: row.attempts,
      });
    }
    return {
      channelId: evidence.channelId,
      channelName: evidence.channelName,
      decision: 'HOLD_MISSING_EVIDENCE',
      status,
      reasonCodes,
      evidence,
    };
  }

  let decisionSource: 'DETERMINISTIC' | 'SEMANTIC' | 'CLASSIFIER_V12' | 'CLASSIFIER_V13' | 'QWEN' | 'GEMINI_DECISION_2' | 'GLYPH_CLUSTER' | 'GLM' = 'SEMANTIC';
  let deterministicRoute: string | null = null;
  let judgment: SemanticJudgment | undefined;
  let secondJudgment: SemanticJudgment | undefined;
  let policy: AdmissionPolicyResult | undefined;

  // Deterministic-first stage. It needs no AI and is deliberately allowed to
  // decide only the clear cases; anything close is passed to the existing
  // Gemini/Groq judge below. A local prefilter failure must fall back to AI,
  // never block admission.
  const deterministic = await evaluateDeterministicAdmission(evidence).catch(error => {
    console.warn(`[ChannelAdmission] deterministic stage failed for ${evidence.channelId}:`, error instanceof Error ? error.message : error);
    return {
      outcome: 'AMBIGUOUS' as const,
      route: null,
      confidence: 0,
      reasonCodes: ['DETERMINISTIC_STAGE_FAILED'],
      citations: [],
      priority: 20,
    };
  });
  deterministicRoute = deterministic.route;
  if (deterministic.outcome !== 'AMBIGUOUS' && deterministic.judgment) {
    decisionSource = 'DETERMINISTIC';
    judgment = deterministic.judgment;
    if (deterministic.outcome === 'PASS') {
      policy = {
        decision: 'ADMIT',
        status: 'ADMITTED',
        reasonCodes: deterministic.reasonCodes,
        rejected: false,
        admitted: true,
        hold: false,
        ambiguous: false,
        review: false,
        citationsValid: deterministic.citations.length > 0,
        independentUnrelatedCitations: 0,
        independentTradingCitations: deterministic.citations.length,
        effectiveRole: 'PRIMARY',
      };
    } else {
      policy = {
        decision: 'REJECT_UNRELATED',
        status: 'REJECTED_UNRELATED',
        reasonCodes: deterministic.reasonCodes,
        rejected: true,
        admitted: false,
        hold: false,
        ambiguous: false,
        review: false,
        citationsValid: true,
        independentUnrelatedCitations: deterministic.citations.length,
        independentTradingCitations: 0,
        effectiveRole: 'PRIMARY',
      };
    }
  }

  if (!policy) {
    // Deterministic admission abstained. The one full classifier judge now
    // decides before any catalog row exists. No second admission taxonomy,
    // no ADMIT_AMBIGUOUS catalog insertion, and no AI call on an empty
    // channel: unresolved candidates stay in the admission ledger.
    if (!hasMeaningfulCreatorFields({
      description: evidence.description,
      videos: evidence.videos,
      video_titles: evidence.videos.map(video => video.title),
      external_links: evidence.links,
      playlists: evidence.playlists,
    })) {
      const attempts = nextAdmissionEvidenceAttempt(row.attempts, options.evidenceAttemptsPreserved === true);
      const expired = admissionEvidenceExpired(attempts, options.evidenceAttemptsPreserved === true, row.expires_at);
      const status = expired ? 'EXPIRED_MISSING_EVIDENCE' : 'WAITING_EVIDENCE';
      const reasonCodes = [
        expired ? 'EVIDENCE_ACQUISITION_EXHAUSTED'
          : attempts >= 2 ? 'EVIDENCE_ACQUISITION_IN_PROGRESS' : 'EVIDENCE_ACQUISITION_REQUIRED',
        'NO_CREATOR_CONTENT_CONTEXT',
        ...deterministic.reasonCodes,
      ];
      if (!options.dryRun) {
        const updated = await updateAdmissionCandidate({
          id: row.id,
          status,
          decision: null,
          reasonCodes,
          evidence,
          evidenceHash: hash,
          attempts,
          nextCheckAt: expired ? null : new Date(Date.now() + retryDelayMs(attempts)).toISOString(),
          expiresAt: row.expires_at || new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
          expectedStatus: row.status,
          expectedAttempts: row.attempts,
        });
        if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
      }
      return {
        channelId: evidence.channelId,
        channelName: evidence.channelName,
        decision: 'HOLD_MISSING_EVIDENCE',
        status,
        reasonCodes,
        evidence,
        deterministicRoute,
        decisionSource: 'DETERMINISTIC',
        priority: 20,
      };
    }

    let preCatalogError: string | null = null;
    const resolvedJobId = options.jobId || input.discoveryJobId;
    const admissionInput = evidenceToInput(evidence, {
      jobId: resolvedJobId,
      runId: options.runId || input.queryRunId,
    });
    // Unified pre-semantic gate (same precedence as Gate-2): Qwen validated
    // direct lookup (existing rows only, no inference) → v13 auto-T (local,
    // evidence-floored) → semantic judge. Any gate failure falls through to
    // the judge unchanged; admission outcomes remain citation-backed below.
    let classified: Awaited<ReturnType<typeof classifyTradingRelevanceDetailed>> | null = null;
    let preSemanticDecisionSource: 'CLASSIFIER_V13' | 'CLASSIFIER_V12' | 'QWEN' | 'GLM' | null = null;
    let unifiedHandled = false;
    const gateSnapshot = admissionEvidenceToSnapshot(evidence);
    // Sequential admission routing:
    // Country → Deterministic → Qwen row → v13 auto-T → Decision 2 → GLM → HOLD.
    // Guardrail 1: resolve Decision-2 capacity ONCE here, before any
    // semantic call. When exhausted the unified evaluator and the legacy
    // judge are both skipped (zero model calls — including Glyph, which
    // only fires on a served D2 verdict); GLM's async T-only tier is tried
    // next, and only then does the candidate hold attempt-free.
    const glmFindDecision = options.glmFindDecision || findGlmDecisionForSnapshot;
    const glmEnqueue = options.glmEnqueue || enqueueGlmClassification;
    const glmPendingExists = options.glmPendingExists || glmPendingJobExists;
    const decision2CapacityAvailable = options.decision2CapacityAvailable
      || (async () => {
        const accounts = configuredGeminiRoutes().map(route => ({ provider: 'gemini' as const, scopeKey: geminiRouteOrg(route) }));
        if (!accounts.length) return true;
        // Fail closed on lookup error: unknown capacity must not authorize
        // a Decision 2 call (the exhausted-path hold is the safe outcome).
        // Non-mutating peek + daily-budget predicate: the lease-granting
        // status read stranded PROBING rows (this precheck never records
        // probe outcomes), and a cap-exhausted lane with a healthy circuit
        // previously sailed through to a guaranteed DECISION2_UNAVAILABLE
        // park, skipping GLM. Errors propagate to the fail-closed catch at
        // the call site below.
        if (await unifiedDailyBudgetExhausted()) return false;
        return peekSemanticCapacityAvailable(accounts, Date.now(), undefined, DECISION_2_OPERATION);
      });
    try {
      const gate = await evaluatePreSemanticGate(gateSnapshot, {
        evidence,
        lookupQwenDirect: async () => {
          const latest = await getLatestQwenResultRow(evidence.channelId);
          if (!latest) return null;
          // Stored rows were checksummed against worker-side snapshots whose
          // language metadata may differ from admission evidence. Try the
          // declared languages, no languages, and the worker's script-inferred
          // language so a validated row is never missed on metadata alone.
          const inferred = dominantScriptLanguage([
            gateSnapshot.channelName || '',
            gateSnapshot.description || '',
            ...(gateSnapshot.titles || []),
          ]);
          const variants = [gateSnapshot, { ...gateSnapshot, languages: [] }];
          if (inferred) variants.push({ ...gateSnapshot, languages: [inferred] });
          for (const variant of variants) {
            const row = directDecisionFromRow(latest, buildDirectLookupCandidates(variant));
            if (row) return row;
          }
          return null;
        },
      });
      if (gate.kind === 'QWEN_DIRECT') {
        const built = buildQwenDirectClassification(admissionInput, gate.row);
        built.decision = withAdmissionEvidenceFields(built.decision, evidence);
        classified = built;
        preSemanticDecisionSource = 'QWEN';
        console.log(`[PreSemanticGate] Qwen validated direct applied for ${evidence.channelId} stratum=${gate.row.stratumKey}`);
      } else if (gate.kind === 'V13_AUTO_T') {
        const built = buildClassifierV13DirectClassification(admissionInput, gate.scores, gate.threshold);
        built.decision = withAdmissionEvidenceFields(built.decision, evidence);
        classified = built;
        preSemanticDecisionSource = 'CLASSIFIER_V13';
        console.log(`[PreSemanticGate] v13 auto-T for ${evidence.channelId} pT=${gate.scores.pT.toFixed(4)} >= ${gate.threshold.toFixed(2)}`);
      }
    } catch (error) {
      console.warn(`[PreSemanticGate] gate failed for ${evidence.channelId}; falling through to semantic judge:`, error instanceof Error ? error.message : String(error));
    }
    // Stage 2/3 (sequential): Decision 2 is primary; GLM is the T-only
    // async fallback used ONLY while Decision 2 capacity is exhausted.
    // Capacity is resolved once, before any semantic call, so an exhausted
    // provider is never called (Guardrail 1). A parked GLM candidate
    // resumes here on its successor pass: a checksum-valid DIRECT_TRADING
    // row is applied through the same citation-backed legacy block below;
    // N/U/missing/fallthrough rows never reject and never block Decision 2
    // once it recovers.
    let decision2Exhausted = false;
    // The Decision-2 precheck gates ONLY the unified evaluator (its sole
    // consumer). Lane-disabled deployments keep the previous behavior:
    // the legacy judge (Gemini/Groq/free selection) decides ungated here.
    if (!classified && unifiedLaneEnabled()) {
      // Durable circuit OR in-process Decision 2 cooldowns: a 429/503
      // cooldown never writes provider_capacity_state, so without the
      // process-local check this precheck would authorize a call into a
      // cooling lane (and park instead of falling through to GLM).
      // Exception: a persisted evaluation for this exact checksum is
      // reused by the evaluator with ZERO provider calls, so exhaustion
      // must not divert the candidate to GLM/a hold while it exists.
      const cachedEvaluation = await findUnifiedEvaluation(evidence.channelId, hash).catch(error => {
        console.warn(`[ChannelAdmission] cached Decision 2 evaluation lookup failed for ${evidence.channelId}:`, error instanceof Error ? error.message : String(error));
        return null;
      });
      decision2Exhausted = !cachedEvaluation && (decision2AllKeysCooling()
        || !(await decision2CapacityAvailable().catch(() => {
          console.warn(`[ChannelAdmission] Decision 2 capacity lookup failed for ${evidence.channelId}; treating as exhausted`);
          return false;
        })));
    }
    if (!classified && decision2Exhausted) {
      // GLM resume-check first: a completed batch verdict for THIS snapshot.
      try {
        const glmRow = await glmFindDecision(evidence.channelId, gateSnapshot).catch(() => null);
        if (glmRow?.route_action === 'DIRECT_TRADING') {
          const built = buildGlmDirectClassification(admissionInput, {
            evidenceChecksum: glmRow.evidence_checksum,
            modelVersion: glmRow.model_version,
          });
          built.decision = withAdmissionEvidenceFields(built.decision, evidence);
          classified = built;
          preSemanticDecisionSource = 'GLM';
          console.log(`[AdmissionGlm] DIRECT_TRADING applied for ${evidence.channelId} checksum=${glmRow.evidence_checksum.slice(0, 12)}`);
        } else if (!glmRow && glmCascadeOperational()) {
          // Park on the durable GLM batch lane (reuse existing queued work;
          // never enqueue a duplicate). The candidate holds attempt-free
          // with a scheduled successor; the GLM handoff target for
          // admission-parked jobs is a fresh VERIFY job, applied via this
          // same resume-check on the next claim.
          const alreadyPending = await glmPendingExists(evidence.channelId).catch(() => false);
          if (alreadyPending && !options.dryRun) {
            // Reuse: an existing GLM job (possibly enqueued by the ordinary
            // classification cascade, hence UNMARKED) will hand off to
            // CLASSIFY, never to this parked admission. Durably mark it so
            // the batch also wakes admission; claiming the classification
            // job's own handoff is unaffected (classification still applies
            // a DIRECT row at its seam).
            await markGlmAdmissionHandoff(evidence.channelId).catch(error => console.warn(`[AdmissionGlm] handoff marker failed for ${evidence.channelId}; admission wake-up relies on the 1h deferred successor:`, error instanceof Error ? error.message : String(error)));
          }
          if (!alreadyPending && !options.dryRun) {
            await glmEnqueue(evidence.channelId, 'admission_decision2_exhausted', {
              targetCountry: input.targetCountry,
              source: input.source,
              enrichmentStage: evidence.evidenceStage || 1,
              quotaOrigin: input.candidate.quotaOrigin,
              snapshot: gateSnapshot,
              candidate: boundGlmCandidate(classificationCandidateForAdmission(input.candidate, { ...row, evidence_snapshot: evidence }) as unknown as Record<string, unknown>),
              admissionHandoff: true,
            }).catch(() => null);
          }
          const priorBatchDefer = glmDeferAttemptCount(row.reason_codes);
          const reasonCodes = [
            'UNIFIED_SEMANTIC_HOLD',
            'GLM_BATCH_PENDING',
            ...(priorBatchDefer > 0 ? [`GLM_DEFER_ATTEMPT_${priorBatchDefer}`] : []),
            'SEMANTIC_HOLD',
            'NO_AUTO_ADMIT_ON_PROVIDER_EXHAUSTION',
          ];
          if (!options.dryRun) {
            const updated = await updateAdmissionCandidate({
              id: row.id,
              ...providerDeferredCandidateFields(row.attempts),
              decision: null,
              reasonCodes,
              evidence,
              evidenceHash: hash,
              nextCheckAt: new Date(Date.now() + retryDelayMs(1)).toISOString(),
              expectedStatus: row.status,
              expectedAttempts: row.attempts,
            });
            if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
          }
          return {
            channelId: evidence.channelId,
            channelName: evidence.channelName,
            decision: 'PROVIDER_DEFERRED',
            status: 'PROVIDER_DEFERRED',
            reasonCodes,
            evidence,
            decisionSource: 'GLM',
            deterministicRoute,
            priority: 20,
          };
        }
        // Separate transient GLM provider failures (429 1302/1305, 5xx,
        // aborts/timeouts, missing/incomplete batch verdicts) from genuine
        // N/U verdicts, and replace the infinite 1h attempts=0 loop with
        // bounded exponential backoff (1h -> 6h -> 24h for transient errors;
        // 6h -> 24h for genuine N/U fallthrough).
        if (glmRow && glmRow.route_action === 'FALLTHROUGH') {
          const failureReason = String(glmRow.failure_reason || '').trim();
          const isGenuineVerdictFallthrough = failureReason === 'GLM_N_ROUTED_TO_NEXT_STAGE'
            || failureReason === 'GLM_U_ROUTED_TO_NEXT_STAGE';
          const isTransientGlmError = isTransientGlmFailureReason(failureReason);
          const priorDeferCount = glmDeferAttemptCount(row.reason_codes);
          const nextDeferCount = priorDeferCount + 1;
          const delayMs = isTransientGlmError
            ? retryDelayMs(nextDeferCount)
            : retryDelayMs(Math.max(2, nextDeferCount + 1));
          const createdAtMs = glmRow.created_at ? new Date(String(glmRow.created_at)).getTime() : NaN;
          const transientStale = isTransientGlmError
            && Number.isFinite(createdAtMs)
            && (Date.now() - createdAtMs) >= retryDelayMs(Math.max(1, priorDeferCount));
          let retryEnqueued = false;
          if (transientStale && glmCascadeOperational() && !options.dryRun) {
            const alreadyPending = await glmPendingExists(evidence.channelId).catch(() => false);
            if (!alreadyPending) {
              const enqueuedId = await glmEnqueue(evidence.channelId, 'admission_glm_transient_retry', {
                targetCountry: input.targetCountry,
                source: input.source,
                enrichmentStage: evidence.evidenceStage || 1,
                quotaOrigin: input.candidate.quotaOrigin,
                snapshot: gateSnapshot,
                candidate: boundGlmCandidate(classificationCandidateForAdmission(input.candidate, { ...row, evidence_snapshot: evidence }) as unknown as Record<string, unknown>),
                admissionHandoff: true,
                retryAttempt: nextDeferCount,
              }).catch(() => null);
              retryEnqueued = Boolean(enqueuedId);
            }
          }
          const categoryReason = isTransientGlmError
            ? 'GLM_TRANSIENT_FAILURE'
            : isGenuineVerdictFallthrough
              ? 'GLM_VERDICT_FALLTHROUGH'
              : 'GLM_NON_VERDICT_FALLTHROUGH';
          const reasonCodes = [
            'UNIFIED_SEMANTIC_HOLD',
            categoryReason,
            'GLM_FALLTHROUGH',
            ...(retryEnqueued ? ['GLM_TRANSIENT_RETRY_ENQUEUED'] : []),
            ...(failureReason ? [`GLM_REASON:${safeSliceText(failureReason, 80)}`] : []),
            `GLM_DEFER_ATTEMPT_${nextDeferCount}`,
            'SEMANTIC_HOLD',
            'NO_AUTO_ADMIT_ON_PROVIDER_EXHAUSTION',
          ];
          if (!options.dryRun) {
            const updated = await updateAdmissionCandidate({
              id: row.id,
              ...providerDeferredCandidateFields(row.attempts),
              decision: null,
              reasonCodes,
              evidence,
              evidenceHash: hash,
              nextCheckAt: new Date(Date.now() + delayMs).toISOString(),
              expectedStatus: row.status,
              expectedAttempts: row.attempts,
            });
            if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
          }
          return {
            channelId: evidence.channelId,
            channelName: evidence.channelName,
            decision: 'PROVIDER_DEFERRED',
            status: 'PROVIDER_DEFERRED',
            reasonCodes,
            evidence,
            decisionSource: 'GLM',
            deterministicRoute,
            priority: 20,
          };
        }
      } catch (error) {
        console.warn(`[AdmissionGlm] tier failed for ${evidence.channelId}; holding for Decision 2 recovery:`, error instanceof Error ? error.message : String(error));
      }
      if (!classified) {
        // Both semantic lanes unavailable this pass (GLM not operational,
        // capped, or tier errored): attempt-free hold, zero model calls.
        const priorCapacityDefer = glmDeferAttemptCount(row.reason_codes);
        const reasonCodes = [
          'UNIFIED_SEMANTIC_HOLD',
          'DECISION2_CAPACITY_EXHAUSTED',
          ...(priorCapacityDefer > 0 ? [`GLM_DEFER_ATTEMPT_${priorCapacityDefer}`] : []),
          'SEMANTIC_HOLD',
          'NO_AUTO_ADMIT_ON_PROVIDER_EXHAUSTION',
        ];
        if (!options.dryRun) {
          const updated = await updateAdmissionCandidate({
            id: row.id,
            ...providerDeferredCandidateFields(row.attempts),
            decision: null,
            reasonCodes,
            evidence,
            evidenceHash: hash,
            nextCheckAt: new Date(Date.now() + retryDelayMs(1)).toISOString(),
            expectedStatus: row.status,
            expectedAttempts: row.attempts,
          });
          if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
        }
        return {
          channelId: evidence.channelId,
          channelName: evidence.channelName,
          decision: 'PROVIDER_DEFERRED',
          status: 'PROVIDER_DEFERRED',
          reasonCodes,
          evidence,
          decisionSource: 'GEMINI_DECISION_2',
          deterministicRoute,
          priority: 20,
        };
      }
      // GLM DIRECT_TRADING applied: fall through to the citation-backed
      // legacy block below (classified set, unifiedHandled stays false).
    }
    // Unified Lane: one shared evaluator. Local validated fast passes above
    // already decided; otherwise Decision 2 (with a bounded Glyph second
    // opinion) owns the semantic verdict. Uncertainty is an explicit HOLD,
    // never an implicit admit and never a fall-through to the old
    // ambiguity-admits policy.
    if (!classified && !decision2Exhausted && unifiedLaneEnabled()) {
      const evaluation = await evaluateUnifiedAdmission({
        channelId: evidence.channelId,
        evidence,
      });
      // A permanently unprovisioned lane (no Decision 2 key configured, or
      // every key rejected with 401) must degrade to the legacy judge rather
      // than stall admission in a PROVIDER_DEFERRED retry loop. Transient
      // exhaustion (429/cooling/budget) still holds with bounded retry.
      const laneUnavailable = unifiedLaneUnavailable(evaluation);
      if (evaluation && !laneUnavailable) {
        const judged = unifiedJudgment(evaluation);
        const independentTrading = independentCitationCount(evidence, judged, 'TRADING');
        const independentUnrelated = independentCitationCount(evidence, judged, 'UNRELATED');
        // Terminal-reject coverage mirrors the legacy rule: a REJECT needs
        // >=2 independent unrelated citations before it may persist as
        // REJECTED_UNRELATED; thinner rejection evidence holds instead of
        // hiding the channel on one excerpt. An ADMIT symmetrically needs
        // at least one independent trading citation.
        const missingAdmitSupport = evaluation.decision === 'ADMIT' && independentTrading === 0;
        const thinRejectCoverage = evaluation.decision === 'REJECT' && independentUnrelated < 2;
        if (evaluation.decision === 'UNCERTAIN' || missingAdmitSupport || thinRejectCoverage) {
          const providerUnavailable = unifiedProviderUnavailable(evaluation);
          const reasonCodes = [
            'UNIFIED_SEMANTIC_HOLD',
            ...(evaluation.decision === 'ADMIT' && independentTrading === 0 ? ['UNIFIED_ADMIT_WITHOUT_SUPPORTING_EVIDENCE'] : []),
            ...(evaluation.decision === 'REJECT' && evaluation.citations.length === 0 ? ['UNIFIED_REJECT_WITHOUT_SUPPORTING_EVIDENCE'] : []),
            ...(evaluation.decision === 'REJECT' && independentUnrelated > 0 && independentUnrelated < 2 ? ['UNIFIED_REJECT_WITHOUT_TERMINAL_COVERAGE'] : []),
            ...evaluation.reasonCodes,
          ];
          const status = providerUnavailable ? 'PROVIDER_DEFERRED' : 'WAITING_EVIDENCE';
          if (!options.dryRun) {
            const updated = await updateAdmissionCandidate({
              id: row.id,
              ...(providerUnavailable ? providerDeferredCandidateFields(row.attempts) : {}),
              status,
              decision: null,
              reasonCodes,
              evidence,
              evidenceHash: hash,
              // A semantic hold is not an evidence-acquisition attempt. Keep
              // the attempt counter and expiry untouched, and do not schedule
              // an unchanged-evidence retry. Provider exhaustion earns one
              // bounded retry because the evaluator only fails open to HOLD.
              nextCheckAt: providerUnavailable
                ? new Date(Date.now() + retryDelayMs(1)).toISOString()
                : null,
              ...(providerUnavailable ? {} : { expiresAt: null }),
              expectedStatus: row.status,
              expectedAttempts: row.attempts,
            });
            if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
          }
          console.log(JSON.stringify({
            event: 'unified_admission_hold',
            channelId: evidence.channelId,
            decision: evaluation.decision,
            source: evaluation.source,
            probability: evaluation.probability,
            activityProbability: evaluation.activityProbability,
            evidenceChecksum: evaluation.evidenceChecksum,
            providerUnavailable,
            reasonCodes,
            timestamp: new Date().toISOString(),
          }));
          return {
            channelId: evidence.channelId,
            channelName: evidence.channelName,
            decision: providerUnavailable ? 'PROVIDER_DEFERRED' : 'HOLD_MISSING_EVIDENCE',
            status,
            reasonCodes,
            evidence,
            decisionSource: evaluation.source,
            deterministicRoute,
            priority: 20,
          };
        }
        judgment = judged;
        policy = unifiedPolicy(evaluation, { trading: independentTrading, unrelated: independentUnrelated });
        decisionSource = evaluation.source;
        unifiedHandled = true;
      }
    }
    if (!classified && !unifiedHandled) {
      classified = await classifyTradingRelevanceDetailed(admissionInput).catch(error => {
        preCatalogError = error instanceof Error ? error.message : String(error);
        return null;
      });
    }
    // Legacy-judge block. Guarded by unifiedHandled: when the Unified Lane
    // owned the verdict above, judgment/policy/decisionSource are already
    // set and this entire block is skipped.
    if (!unifiedHandled) {
      if (!classified) {
        const reasonCodes = ['EVIDENCE_PROVIDER_DEFERRED', 'PRE_CATALOG_CLASSIFIER_FAILED', preCatalogError || 'UNKNOWN'];
        if (!options.dryRun) {
          const updated = await updateAdmissionCandidate({
            id: row.id,
            ...providerDeferredCandidateFields(row.attempts),
            decision: null,
            reasonCodes,
            evidence,
            evidenceHash: hash,
            nextCheckAt: new Date(Date.now() + retryDelayMs(1)).toISOString(),
            expectedStatus: row.status,
            expectedAttempts: row.attempts,
          });
          if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
        }
        return {
          channelId: evidence.channelId,
          channelName: evidence.channelName,
          decision: 'PROVIDER_DEFERRED',
          status: 'PROVIDER_DEFERRED',
          reasonCodes,
          evidence,
          decisionSource: 'SEMANTIC',
          priority: 20,
        };
      }

      const decision = classified.decision;
      if (!options.dryRun) {
        // The pre-catalog judge is the authoritative classification decision.
        // Persist its diagnostic before any catalog row exists so the
        // post-catalog recheck reuses it instead of running a second judgment.
        await recordProductionClassification({
          channelId: evidence.channelId,
          input: classified.input,
          decision,
          queryRunId: input.queryRunId,
          jobId: resolvedJobId,
        });
      }
      if (isPreCatalogProviderDeferredDecision(decision)) {
        const reasonCodes = [
          'EVIDENCE_PROVIDER_DEFERRED',
          'PRE_CATALOG_CLASSIFIER_PROVIDER_FAILURE',
          ...(decision.decisionPolicy?.reasonCodes || []),
        ];
        if (!options.dryRun) {
          const updated = await updateAdmissionCandidate({
            id: row.id,
            ...providerDeferredCandidateFields(row.attempts),
            decision: null,
            reasonCodes,
            evidence,
            evidenceHash: hash,
            nextCheckAt: new Date(Date.now() + retryDelayMs(1)).toISOString(),
            expectedStatus: row.status,
            expectedAttempts: row.attempts,
          });
          if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
        }
        return {
          channelId: evidence.channelId,
          channelName: evidence.channelName,
          decision: 'PROVIDER_DEFERRED',
          status: 'PROVIDER_DEFERRED',
          reasonCodes,
          evidence,
          deterministicRoute,
          decisionSource: 'SEMANTIC',
          priority: 20,
        };
      }
      const semanticProvider = decision.classificationMethod === 'SEMANTIC_GEMINI_FREE'
        ? 'gemini_free_semantic'
        : decision.classificationMethod === 'SEMANTIC_GEMINI'
          ? 'gemini_semantic'
          : decision.classificationMethod === 'GLM_CASCADE_DIRECT'
            ? 'glm_cascade'
            : undefined;
      const semanticModel = preSemanticDecisionSource === 'CLASSIFIER_V13'
        ? (decision.positiveEvidence[0]?.provenance?.semantic?.modelVersion || 'classifier-v13')
        : preSemanticDecisionSource === 'CLASSIFIER_V12'
          ? 'classifier-v12'
          : preSemanticDecisionSource === 'QWEN'
            ? (decision.positiveEvidence[0]?.provenance?.semantic?.modelVersion || decision.negativeEvidence[0]?.provenance?.semantic?.modelVersion || 'qwen')
            : preSemanticDecisionSource === 'GLM'
              ? (decision.positiveEvidence[0]?.provenance?.semantic?.modelVersion || 'glm-4.7-flash')
              : (decision.geminiSemanticSummary?.modelUsed || decision.versions?.geminiModelVersion || 'evidence-engine');
      const positiveCitations = tradingCitations(evidence, decision);
      let negativeCitations = unrelatedCitations(evidence, decision);
      const pending = async (reasonCodes: string[]): Promise<AdmissionVerificationResult> => {
        const attempts = nextAdmissionEvidenceAttempt(row.attempts, options.evidenceAttemptsPreserved === true);
        const expired = admissionEvidenceExpired(attempts, options.evidenceAttemptsPreserved === true, row.expires_at);
        const status = expired ? 'EXPIRED_MISSING_EVIDENCE' : 'WAITING_EVIDENCE';
        const codes = [
          ...reasonCodes,
          expired ? 'EVIDENCE_ACQUISITION_EXHAUSTED'
            : attempts >= 2 ? 'EVIDENCE_ACQUISITION_IN_PROGRESS' : 'EVIDENCE_ACQUISITION_REQUIRED',
        ];
        if (!options.dryRun) {
          const updated = await updateAdmissionCandidate({
            id: row.id,
            status,
            decision: null,
            reasonCodes: codes,
            evidence,
            evidenceHash: hash,
            attempts,
            nextCheckAt: expired ? null : new Date(Date.now() + retryDelayMs(attempts)).toISOString(),
            expiresAt: row.expires_at || new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
            expectedStatus: row.status,
            expectedAttempts: row.attempts,
          });
          if (!updated) throw new Error('ADMISSION_CANDIDATE_STALE');
        }
        return {
          channelId: evidence.channelId,
          channelName: evidence.channelName,
          decision: 'HOLD_MISSING_EVIDENCE',
          status: status as AdmissionVerificationResult['status'],
          reasonCodes: codes,
          evidence,
          deterministicRoute,
          decisionSource: 'SEMANTIC' as const,
          priority: 20,
        };
      };

      if (decision.status === 'TRADING_CONFIRMED') {
        if (positiveCitations.length === 0) {
          return pending(['PRE_CATALOG_TRADING_WITHOUT_CITATIONS', 'SEMANTIC_ABSTENTION']);
        }
        judgment = {
          mainSubject: 'TRADING',
          tradingFocus: decision.confidenceScore,
          unrelatedDomains: [],
          incidentalTradingMentions: [],
          citations: positiveCitations,
          explanation: decision.mathematicalJustification,
          model: semanticModel,
          provider: semanticProvider,
        };
        policy = {
          decision: 'ADMIT',
          status: 'ADMITTED',
          reasonCodes: ['PRE_CATALOG_TRADING_CONFIRMED', ...(decision.decisionPolicy?.reasonCodes || [])],
          rejected: false,
          admitted: true,
          hold: false,
          ambiguous: false,
          citationsValid: true,
          independentUnrelatedCitations: 0,
          independentTradingCitations: positiveCitations.length,
          effectiveRole: 'PRIMARY',
        };
        decisionSource = preSemanticDecisionSource ?? 'SEMANTIC';
      } else if (decision.status === 'NON_TRADING') {
        const taxonomyLabel = String(decision.geminiSemanticSummary?.taxonomyLabel || decision.category || '');
        const financeAdjacent = ['FINANCIAL_NEWS', 'PERSONAL_FINANCE'].includes(taxonomyLabel);
        if (negativeCitations.length === 0) {
          negativeCitations = categoryFallbackCitations(evidence);
        }
        if (negativeCitations.length === 0) {
          return pending(['PRE_CATALOG_NON_TRADING_WITHOUT_CITATIONS', 'SEMANTIC_ABSTENTION']);
        }
        judgment = {
          mainSubject: financeAdjacent ? 'FINANCE_ADJACENT' : 'UNRELATED',
          tradingFocus: decision.confidenceScore,
          unrelatedDomains: [{ domain: taxonomyLabel || 'NON_TRADING', confidence: Math.max(0, Math.min(1, decision.confidenceScore / 100)) }],
          incidentalTradingMentions: [],
          citations: negativeCitations,
          explanation: decision.mathematicalJustification,
          model: semanticModel,
          provider: semanticProvider,
        };
        policy = {
          decision: financeAdjacent ? 'REJECT_NON_TRADING' : 'REJECT_UNRELATED',
          status: 'REJECTED_UNRELATED',
          reasonCodes: [
            financeAdjacent ? 'PRE_CATALOG_FINANCE_ADJACENT_NON_TRADING' : 'PRE_CATALOG_NON_TRADING_CONFIRMED',
            ...(decision.decisionPolicy?.reasonCodes || []),
          ],
          rejected: true,
          admitted: false,
          hold: false,
          ambiguous: false,
          citationsValid: true,
          independentUnrelatedCitations: negativeCitations.length,
          independentTradingCitations: 0,
          effectiveRole: 'PRIMARY',
        };
        decisionSource = preSemanticDecisionSource ?? 'SEMANTIC';
      } else {
        return pending([
          'PRE_CATALOG_CLASSIFICATION_UNCERTAIN',
          ...(decision.evidenceCollection?.reasonCodes || []),
          ...(decision.decisionPolicy?.reasonCodes || []),
        ]);
      }
    }
  }

  const effectiveJudgment = policy.effectiveRole === 'SECOND' && secondJudgment ? secondJudgment : judgment;
  if (!effectiveJudgment) throw new Error('ADMISSION_JUDGMENT_MISSING');
  let recordedDecisionId: string | null = null;
  if (policy.ambiguous) {
    const health = await getAdmissionAmbiguousRate().catch(() => null);
    const cap = Math.max(0, Math.min(1, Number(process.env.ADMISSION_AMBIGUOUS_RATE_CAP || DEFAULT_AMBIGUOUS_RATE_CAP)));
    if (health && health.rate > cap) {
      console.warn(JSON.stringify({
        event: 'admission_ambiguous_rate_above_cap',
        channelId: evidence.channelId,
        rate: health.rate,
        cap,
        admitted: health.admitted,
        ambiguous: health.ambiguous,
        timestamp: new Date().toISOString(),
      }));
    }
  }
  // Legacy rejection projection must complete before the terminal decision is
  // committed. Otherwise a failed upsert leaves a rejected candidate whose
  // existing channel can never be resumed by the worker.
  if (policy.rejected && options.archiveRejectedExistingChannel && !options.dryRun) {
    const existing = options.existingChannel === undefined ? await getChannelById(evidence.channelId) : options.existingChannel;
    if (existing) {
      existing.trading_status = 'NON_TRADING';
      existing.trading_confidence_score = Math.max(0, Math.min(100, Number(effectiveJudgment.tradingFocus) || 0));
      existing.trading_category = 'Unrelated';
      existing.scan_status = 'SKIPPED_NON_TRADING';
      existing.discord_status = 'UNCERTAIN';
      existing.discord_invite = null;
      existing.last_checked = new Date().toISOString();
      existing.inspection_trail = [...(existing.inspection_trail || []), {
        step: 'BIO',
        title: 'Semantic admission rejected as unrelated',
        status: 'REJECTED',
        details: `Admission ${ADMISSION_POLICY_VERSION}: ${policy.reasonCodes.join(', ')}. Evidence hash ${hash}.`,
        timestamp: existing.last_checked,
      }];
      existing.trading_relevance_breakdown = {
        ...(existing.trading_relevance_breakdown || {
          stage_a_score: 0,
          consistency_ratio: 1,
          ai_reviewed: false,
          reasoning: [],
        }),
        evidence_checksum: hash,
        rediscovery_evidence_checksum: (() => {
          const fingerprint = discoveryEvidenceFingerprint({
            channelName: evidence.channelName,
            description: evidence.description,
          });
          return (fingerprint ? serializeDiscoveryFingerprint(fingerprint) : undefined)
            || discoveryEvidenceChecksum({
              channelName: evidence.channelName,
              description: evidence.description,
            }) || undefined;
        })(),
        admission_decision: 'REJECT',
        admission_source: decisionSource,
        admission_model: effectiveJudgment.model,
        admission_probability: Number(effectiveJudgment.tradingFocus) / 100,
        admission_evaluated_at: existing.last_checked,
        admission_supporting_evidence: effectiveJudgment.citations.slice(0, 5).map(citation => citation.quote),
      } as typeof existing.trading_relevance_breakdown;
      const written = await upsertChannelWithResult(existing, { allowDiscordClear: true });
      if (!written) {
        console.warn(JSON.stringify({
          event: 'admission_rejection_preserved_confirmed',
          channelId: existing.channel_id,
          reason: 'confirmed trading is authoritative; rejection projection skipped',
          timestamp: new Date().toISOString(),
        }));
      }
    }
  }

  if (!options.dryRun) {
    const recorded = await recordAdmissionOutcome({
      decision: {
        candidateId: row.id,
        decisionKey: `${row.id}:${policy.decision}:${hash}`,
        channelId: evidence.channelId,
        decision: policy.decision,
        reasonCodes: policy.reasonCodes,
        evidenceHash: hash,
        judgment: effectiveJudgment,
      },
      candidate: {
        id: row.id,
        status: policy.status,
        decision: policy.decision,
        reasonCodes: policy.reasonCodes,
        evidence,
        evidenceHash: hash,
        judgment: effectiveJudgment,
        model: effectiveJudgment.model,
        attempts: nextAdmissionEvidenceAttempt(row.attempts, options.evidenceAttemptsPreserved === true),
        nextCheckAt: policy.hold ? new Date(Date.now() + retryDelayMs(1)).toISOString() : null,
        expiresAt: policy.hold ? (row.expires_at || new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString()) : null,
        expectedStatus: row.status,
        expectedAttempts: row.attempts,
      },
    });
    recordedDecisionId = recorded.decisionId;
  }

  if (policy.review) {
    // Human review is a deliberate terminal admission outcome, not an
    // enrichment or provider retry. The candidate and its evidence stay
    // available for an operator without entering the served corpus.
    return {
      channelId: evidence.channelId,
      channelName: evidence.channelName,
      decision: 'NEEDS_REVIEW',
      status: 'NEEDS_REVIEW',
      reasonCodes: policy.reasonCodes,
      evidence,
      judgment: effectiveJudgment,
      decisionSource,
      deterministicRoute,
    };
  }

  if (policy.admitted) {
    if (!options.dryRun) {
      const now = new Date().toISOString();
      const existing = options.existingChannel === undefined ? await getChannelById(evidence.channelId) : options.existingChannel;
      const decisionId = recordedDecisionId || randomUUID();
      const admissionStatus = policy.status === 'ADMITTED_AMBIGUOUS' ? 'ADMITTED_AMBIGUOUS' : 'ADMITTED';
      input.candidate.admissionDecisionId = decisionId;
      input.candidate.admissionStatus = admissionStatus;
      input.candidate.admissionDecisionSource = decisionSource;
      input.candidate.admissionCitations = effectiveJudgment.citations;
      input.candidate.admissionModel = effectiveJudgment.model;
      input.candidate.admissionProvider = effectiveJudgment.provider;
      input.candidate.admissionConfirmedTrading = admissionStatus === 'ADMITTED';
      input.candidate.admissionTradingConfidence = effectiveJudgment.tradingFocus;
      input.candidate.admissionEvidenceHash = hash;
      input.candidate.admissionCategory = 'General Trading';
      const handoffCandidate = classificationCandidateForAdmission(input.candidate, { ...row, evidence_snapshot: evidence });

      if (admissionStatus === 'ADMITTED') {
        const directResult = await confirmAdmittedChannelDirectly({
          evidence,
          candidate: handoffCandidate,
          existing,
          decisionId,
          targetCountry: input.targetCountry,
          source: input.source,
          query: input.query,
          queryId: input.queryId,
          queryRunId: input.queryRunId,
          discoveryJobId: input.discoveryJobId,
          pageNumber: input.pageNumber,
          jobId: options.jobId,
        });
        input.candidate.admissionNewlyCreated = handoffCandidate.admissionNewlyCreated;
        if (!directResult.queued) throw new Error('ADMISSION_GATE3_ENQUEUE_FAILED');
      } else {
        if (!existing) {
          input.candidate.admissionNewlyCreated = true;
          handoffCandidate.admissionNewlyCreated = true;
          await insertChannelIfAbsent(admittedChannel({
            evidence,
            decisionId,
            status: 'ADMITTED_AMBIGUOUS',
            source: input.source,
            now,
          }));
          await markChannelAdmitted({
            channelId: evidence.channelId,
            decisionId,
            status: 'ADMITTED_AMBIGUOUS',
          });
        } else {
          const expectedScanStatus = existing.scan_status;
          const expectedTradingStatus = existing.trading_status;
          existing.admitted_at = existing.admitted_at || now;
          existing.admission_status = 'ADMITTED_AMBIGUOUS';
          existing.admission_decision_id = decisionId;
          if (existing.scan_status === 'INTAKE_DEFERRED' || existing.scan_status === 'CLASSIFICATION_PENDING') {
            existing.scan_status = 'CLASSIFICATION_PENDING';
            existing.trading_status = 'UNCERTAIN';
          }
          const applied = await upsertChannelWithResult(existing, {
            preserveDiscordOnUpdate: true,
            requireStatusSnapshot: {
              scan_status: expectedScanStatus,
              trading_status: expectedTradingStatus,
            },
          });
          if (!applied) {
            // A classification completed between our read and this write. Keep
            // its result; markChannelAdmitted below applies only safe admission
            // provenance.
            console.warn(JSON.stringify({
              event: 'admission_channel_snapshot_stale',
              channelId: evidence.channelId,
              timestamp: new Date().toISOString(),
            }));
          }
          await markChannelAdmitted({
            channelId: evidence.channelId,
            decisionId,
            status: 'ADMITTED_AMBIGUOUS',
          });
        }
        const queued = await enqueueClassificationAfterAdmission({
          candidate: handoffCandidate,
          evidenceStage: evidence.evidenceStage,
          targetCountry: input.targetCountry,
          source: input.source,
          query: input.query,
          queryId: input.queryId,
          queryRunId: input.queryRunId,
          discoveryJobId: input.discoveryJobId,
          pageNumber: input.pageNumber,
          admissionDecisionId: decisionId,
        });
        if (!queued) throw new Error('ADMISSION_CLASSIFICATION_ENQUEUE_FAILED');
      }
    }
  }

  return {
    channelId: evidence.channelId,
    channelName: evidence.channelName,
    decision: policy.decision,
    status: policy.status,
    reasonCodes: policy.reasonCodes,
    evidence,
    judgment: effectiveJudgment,
    secondJudgment,
    decisionSource,
    deterministicRoute,
    priority: deterministic.priority,
  };
}

export {
  ADMISSION_POLICY_VERSION,
  getAdmissionMode,
  findAdmissionCandidate,
  fetchAdmissionEvidence,
};
export type { AdmissionCandidateInput, AdmissionVerificationResult };
