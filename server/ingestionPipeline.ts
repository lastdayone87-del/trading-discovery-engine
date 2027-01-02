import { randomUUID } from 'node:crypto';
import { ChannelRecord, CountryStatus, DiscoverySource, DiscordStatus, TradingClassificationResult } from '../src/types';
import { DiscoveredChannelRaw, classificationStageForCandidate, classifierLanguageInputs, fetchRssVideoEntries, fetchYouTubeChannelCountryMetadata } from './youtube';
import { aggregatedLanguageCandidateSet, validateChannelCountry, type ValidationResult } from './countryValidator';
import { bumpGate1Evaluation } from './operationsTelemetry';
import type { AcquisitionLane } from './acquisitionLaneKeys';
import { resolveScopeEligibility } from './scopeEligibility';
import { classifyTradingRelevanceDetailed } from './tradingRelevanceClassifier';
import { runAndRecordAdaptiveShadow } from './adaptiveTradingClassifier';
import { inspectAndValidateChannel } from './queueManager';
import { hasEstablishedValidatedDiscordSelection, projectTradingReclassificationDiscordState } from './discordProjection';
import { applyPublicAboutToCandidate, fetchLiveYouTubeChannelData, shouldAttemptPublicAboutCountryFallback } from './youtubePublicAbout';
import {
  getChannelById,
  upsertChannel,
  upsertChannelWithResult,
  enqueueJob,
  getJobByIdempotencyKey,
  getQuota,
  getAppSetting,
  getDb,
  hasActiveEnrichmentJob
} from './db';
import { calculateCreatorQualityScore, extractVocabularyFromCreator, invokeChannelVocabularyExtraction, replayVocabularyForRetry, resolveExtractionVideoIds } from './queryIntelligence';
import { selectExplicitTerminologyLanguageContext } from './terminologyLanguageContext';
import { enqueueTermHarvest } from './candidateCorpus';
import { isEnrichmentStageExhausted, resolveEnrichmentReopenBlockedLifecycle, resolveExistingEnrichmentAction, resolveUncertainLifecycle } from './enrichmentLifecycle';
import { enrichmentJobIdempotencyKey } from './classificationDecoupling';
import {ConfigurableWeightedStrategy,evaluateClassificationStages,buildCanonicalEvidenceCorpus,getLayeredKnowledgeContext,type EvidenceCollectionReport,type RawChannelInput} from './evidenceEngine';
import { buildContextualComposition } from './evidenceEngine/contextualComposition';
import { contentLanguagePacks } from './evidenceEngine/multilingualTerminology';
import { LANGUAGE_KNOWLEDGE_PACKS } from './evidenceEngine/knowledgePacks';
import { observeProductionDiagnosticReliably, observeRetrievalAssignmentReliably } from './phaseBObservationOutbox';
import { buildDecisionEvaluationSamplingPolicy } from './decisionEvaluationSamplingPolicy';
import { ACTIONS, deriveVitalityScheduling, planAndRecordEvidenceAction, type EvidenceActionType, type EvidenceActionPlan } from './voiEvidenceController';
import { INVESTIGATION_POLICY_VERSION, restoreBlockedInvestigationStep, retryInvestigationStep, scheduleInvestigationStep } from './investigationWorkflow';
import {assignRelease5Serving} from './release5/rollout';
import { deterministicUuid, entityChecksum, observeYouTubeChannelEntity, sourceFamilyIdentity } from './entityResolution';
import { enrichmentOperationalFailure, hasDecisionGradeEvidenceWithoutFailedProviders, manualRecheckDegradedError } from './enrichmentOperationalFailure';
import { recordAdmissionShadow } from './candidateAdmission/shadowEvaluator';
import { recordReviewEligibilityShadow } from './reviewEligibility/store';
import { evaluateReviewEligibilityV2, resolveReviewProviderDegraded } from './reviewEligibility/policy';
import { isPermanentTradingConfirmation, shouldBypassPreservationForDiscordEvidence, shouldPreserveExistingChannel, shouldPreserveResolvedCountry, shouldRevalidateConfirmedCountry, terminalScanStatusForConfirmedRediscovery } from './terminalPreservationPolicy';
import { CANDIDATE_TRIAGE_POLICY_VERSION, hasIndependentTradingHypothesis, triageAutonomousSearchCandidate } from './candidateTriage';
import { buildAdmissionConfirmedClassification, normalizeAdmissionTradingConfidence } from './channelAdmission/confirmedTrading';
import {
  buildUnifiedEvaluationClassification,
  canonicalEvidenceSnapshot,
  discoveryEvidenceChecksum,
  discoveryEvidenceFingerprint,
  serializeDiscoveryFingerprint,
  evaluateUnifiedAdmission,
  findUnifiedEvaluation,
  unifiedEvidenceChecksum,
  unifiedLaneEnabled,
  unifiedLaneUnavailable,
  unifiedDecision2Unavailable,
  UNIFIED_ADMISSION_POLICY_VERSION,
  UNIFIED_ADMISSION_PROMPT_VERSION,
  type UnifiedEvaluation,
} from './unifiedAdmission';
import { buildQwenDirectClassification } from './qwenLane/directClassification';
import { scoreClassifierV13Snapshot } from './classifierV13/scorer';
import { buildClassifierV13DirectClassification } from './classifierV13/directClassification';
import {
  admissionV13EvidenceFloorMet,
  classifierV13AdmissionEnabled,
  classifierV13AdmissionThreshold,
} from './channelAdmission/preSemanticGate';
import { buildGlmDirectClassification, buildGlmParkedClassification } from './glmLane/directClassification';
import { boundGlmCandidate, enqueueGlmClassification, findGlmDecisionForSnapshot, glmModelVersion, glmPendingJobExists, invalidatePendingGlmJobs } from './glmLane/worker';
import { glmCascadeOperational, glmEnabled } from './glmLane/policy';
import { buildDirectLookupCandidates, directDecisionFromRow, getLatestQwenResultRow } from './qwenLane/worker';
import { loadQwenValidationMatrix, qwenEvidenceChecksum, snapshotFromRawInput, QWEN_PROMPT_VERSION } from './qwenLane/policy';
import { getAdmissionMode } from './channelAdmission/store';
import { ADMISSION_CONFIRMATION_MIN_CONFIDENCE } from './channelAdmission/confidence';
import { evaluateLowAudienceGate, parseSubscriberCountNumber, shouldReclassifyPreservedCompletedChannel } from './lowAudienceGate';
import { validatedDiscordEvidenceInvite } from './discordEvidence';
import { shouldReactivateCommunityRecovery, reactivateCommunityRecovery } from './communityRecovery';
import { maybeRunDiscoveryEvidenceExtraction } from './discovery/evidencePipeline';
import {
  currentOfficialYouTubeQuotaOrigin,
  OfficialYouTubeQuotaFenceError,
  persistedQuotaOrigin,
  runWithOfficialYouTubeQuotaOrigin,
} from './officialYouTubeQuotaFence';
import { resolveClassificationRoutingMode } from './classificationRouting/deterministicFirst';
import { ADJUDICATOR_DEFERRAL_REASON, adjudicatorDeferralExhausted, nextAdjudicatorDeferralPayload, type AdjudicatorDeferralPayload } from './evidenceEngine/adjudicatorRetryPolicy';
import { materializeExhaustedReview } from './reviewEligibility/exhaustedReview';
import { resolvePipelineQuotaOrigin } from './quotaOrigin';
import { isProbeQuotaControlError, YouTubeKeyCapUnavailableError } from './quotaKeyCapShadow';
import { isYouTubeQuotaAccountingError } from './youtubeKeyHealth';

// Extraction is best-effort and flag-gated, but a burst of ingestion jobs must
// not open hundreds of concurrent staging transactions. Serialize the
// fire-and-forget runs; each run is cheap and already bounded internally.
let discoveryExtractionTail: Promise<unknown> = Promise.resolve();
let discoveryExtractionBacklog = 0;
const MAX_DISCOVERY_EXTRACTION_BACKLOG = 8;

export interface NativeExtractionEligibilityInput {
  cdlEnabled: boolean;
  nativeExtractionFlagEnabled: boolean;
  promotionV2Enabled: boolean;
  qualityScore: number;
  source: string;
  countryStatus: string | null | undefined;
  countryInScope: boolean;
  tradingStatus: string | null | undefined;
}

export interface NativeExtractionEligibility {
  /** All three CDL gates on. `discovery_extraction_enabled` is deliberately absent. */
  nativeExtractionEnabled: boolean;
  qualityEligible: boolean;
  countryValid: boolean;
  nativeEligible: boolean;
  /** undefined preserves legacy observation behavior when the new path is off. */
  promotionEligible: boolean | undefined;
  persistLegacyTerm: boolean;
  termHarvestEnabled: boolean;
}

/**
 * Pure expanded-extraction split (CDL §7.8). The candidate-corpus path stays
 * quality-gated exactly as before. The native terminology path also admits
 * country-valid CONFIRMED + TRADING_CONFIRMED creators below the quality bar,
 * but those observations are promotion-ineligible and never write legacy
 * extracted_vocabulary rows. The legacy `discovery_extraction_enabled` flag
 * is not an input: it governs only the separate staging pipeline.
 */
export function resolveNativeExtractionEligibility(input: NativeExtractionEligibilityInput): NativeExtractionEligibility {
  const nativeExtractionEnabled =
    input.cdlEnabled === true &&
    input.nativeExtractionFlagEnabled === true &&
    input.promotionV2Enabled === true;
  const qualityEligible = input.qualityScore >= 55 && input.source !== 'manual_search';
  const countryValid = input.countryStatus === 'CONFIRMED' && input.countryInScope === true;
  const nativeEligible =
    nativeExtractionEnabled &&
    countryValid &&
    input.tradingStatus === 'TRADING_CONFIRMED' &&
    input.source !== 'manual_search';
  const promotionEligible = nativeExtractionEnabled
    ? qualityEligible && countryValid && input.tradingStatus === 'TRADING_CONFIRMED'
    : undefined;
  return {
    nativeExtractionEnabled,
    qualityEligible,
    countryValid,
    nativeEligible: qualityEligible || nativeEligible,
    promotionEligible,
    persistLegacyTerm: promotionEligible !== false,
    termHarvestEnabled: qualityEligible,
  };
}

export interface IngestionCandidate extends DiscoveredChannelRaw {
  // Option for additional candidate details if provided
}

/**
 * A deterministic PASS, an explicit human ADMIT, or a terminal pre-catalog
 * semantic decision is a final relevance decision and bypasses the classifier.
 * Legacy semantic router rows still reach the full AI judge, and unknown
 * provenance never shortcuts. A confirmed admission is authoritative: when a
 * legacy payload lost its provider metadata, the shortcut records the
 * admission decision as the evidence source while still requiring valid
 * creator-owned non-title citations for a semantic confirmation.
 */
export function admissionShortcutEligible(
  candidate: Pick<DiscoveredChannelRaw,
    'admissionConfirmedTrading' | 'admissionDecisionId' | 'admissionDecisionSource' | 'admissionClassified'>,
  admissionMode: 'ACTIVE' | 'OFF',
): boolean {
  // A deterministic PASS, an explicit human ADMIT, or a terminal semantic
  // pre-catalog decision is already the final relevance decision. The
  // semantic path is only eligible when the admission handoff marks it as
  // pre-catalog classified; legacy semantic router rows still run the full
  // classifier. Numeric admission focus is deliberately not a shortcut
  // threshold for deterministic/human decisions.
  const sourceEligible = candidate.admissionDecisionSource === 'DETERMINISTIC'
    || candidate.admissionDecisionSource === 'CLASSIFIER_V12'
    || candidate.admissionDecisionSource === 'CLASSIFIER_V13'
    || candidate.admissionDecisionSource === 'QWEN'
    || candidate.admissionDecisionSource === 'HUMAN'
    || ((candidate.admissionDecisionSource === 'GEMINI_DECISION_2'
      || candidate.admissionDecisionSource === 'GLYPH_CLUSTER'
      || candidate.admissionDecisionSource === 'GLM')
      && candidate.admissionClassified === true)
    || (candidate.admissionDecisionSource === 'SEMANTIC' && candidate.admissionClassified === true);
  return candidate.admissionConfirmedTrading === true
    && Boolean(candidate.admissionDecisionId)
    && sourceEligible
    && admissionMode === 'ACTIVE';
}

/**
 * Strip search-match snippet videos from retrieval-only stage-0 candidates so
 * Gate-2 v13 and GLM never score (or enqueue) retrieval provenance as creator
 * evidence.
 */
export function gate2ScoringInput(classifierInput: RawChannelInput): {
  scoringInput: RawChannelInput;
  retrievalOnlyScoring: boolean;
} {
  const retrievalOnlyScoring = !!classifierInput.search_match_context
    && (classifierInput.enrichment_stage || 0) === 0
    && classifierInput.videoDescriptionsAuthoritative !== true;
  const scoringInput: RawChannelInput = retrievalOnlyScoring
    ? { ...classifierInput, videos: [], video_titles: [], video_descriptions: [] }
    : classifierInput;
  return { scoringInput, retrievalOnlyScoring };
}

/** Preserve quota-free sparse-channel RSS enrichment while either v13 or GLM is enabled. */
export function shouldFetchCascadeRss(options: { v13Enabled: boolean; glmEnabled: boolean }): boolean {
  return options.v13Enabled || options.glmEnabled;
}

/**
 * Gate-2 Tier 2 (local v13 classifier): shares Stage 1's exact kill switch
 * (CLASSIFIER_V13_ADMISSION_ENABLED), threshold (CLASSIFIER_V13_TAU_T, default
 * 0.93), and evidence floor (admissionV13EvidenceFloorMet). T-only: never
 * rejects; uncertain results, floor misses, and missing-model/scorer errors
 * return null so execution falls through to GLM / RSS + evidence engine.
 */
export async function evaluateGate2V13Direct(
  scoringInput: RawChannelInput,
  deps: {
    env?: NodeJS.ProcessEnv;
    channelId?: string;
    channelName?: string;
    scoreSnapshot?: typeof scoreClassifierV13Snapshot;
  } = {},
): Promise<ReturnType<typeof buildClassifierV13DirectClassification> | null> {
  const env = deps.env ?? process.env;
  if (!classifierV13AdmissionEnabled(env)) return null;
  const snapshot = snapshotFromRawInput(scoringInput);
  if (!admissionV13EvidenceFloorMet(snapshot)) return null;
  const links = (scoringInput.external_links || []).map(String).filter(Boolean);
  const threshold = classifierV13AdmissionThreshold(env);
  const scoreSnapshot = deps.scoreSnapshot ?? scoreClassifierV13Snapshot;
  try {
    const scores = await scoreSnapshot(snapshot, links);
    if (!Number.isFinite(scores.pT) || scores.pT < threshold) return null;
    const direct = buildClassifierV13DirectClassification(scoringInput, scores, threshold);
    const label = deps.channelName || scoringInput.channel_name || deps.channelId || 'unknown';
    console.log(`[ClassifierV13][Gate2] auto-T for '${label}' pT=${scores.pT.toFixed(4)} >= ${threshold.toFixed(2)}`);
    return direct;
  } catch (error) {
    const id = deps.channelId || scoringInput.channel_id || 'unknown';
    console.warn(`[ClassifierV13][Gate2] scoring failed for ${id}; falling through:`, error instanceof Error ? error.message : String(error));
    return null;
  }
}

export interface IngestionPipelineOutcome {
  channelId: string;
  channelName: string;
  isNew: boolean;
  wasKnown: boolean;
  persisted: boolean;
  countryStatus: 'CONFIRMED' | 'LIKELY' | 'UNCERTAIN' | 'REJECTED';
  detectedCountry?: string | null;
  rejectionReason?: string;
  tradingStatus: 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN' | 'NEEDS_REVIEW' | 'HUMAN_REJECTED';
  discordStatus: DiscordStatus;
  discordInvite: string | null;
  channelRecord?: ChannelRecord;
  skippedTerminalState?: boolean;
  /** True while an async lane (GLM batch) owns the wakeup: sightings stay CLASSIFICATION_PENDING. */
  classificationPending?: boolean;
}

/** Authoritative projection after a stale write was refused by the confirmed
 * trading guard. The caller must report the durable row, never its own stale
 * non-confirmed verdict. */
function confirmedTradingOutcome(channel: ChannelRecord): IngestionPipelineOutcome {
  return {
    channelId: channel.channel_id,
    channelName: channel.channel_name,
    isNew: false,
    wasKnown: true,
    persisted: true,
    countryStatus: channel.country_status,
    tradingStatus: 'TRADING_CONFIRMED',
    discordStatus: channel.discord_status,
    discordInvite: channel.discord_invite || null,
    channelRecord: channel,
    skippedTerminalState: true,
  };
}

/**
 * Check if a channel record is in a true terminal state.
 * REJECTED and NON_TRADING channels must never be automatically crawled or rescanned again.
 */
export function isTerminalState(channel: ChannelRecord): boolean {
  return (
    channel.country_status === 'REJECTED' ||
    channel.trading_status === 'NON_TRADING' ||
    channel.trading_status === 'HUMAN_REJECTED' ||
    channel.scan_status === 'SKIPPED_EXCLUDED' ||
    channel.scan_status === 'SKIPPED_NON_TRADING'
  );
}

/**
 * SINGLE UNIFIED INGESTION PIPELINE
 * Centralized, modular validation flow for ALL discovery sources (YouTube search, manual search, automated query, future sources).
 *
 * Pipeline Flow:
 * 0. Terminal State & Deduplication Check (True terminal states: REJECTED & NON_TRADING are NEVER rescanned)
 * 1. Gate 1: Country Validation Hard Gate (Rejects excluded countries immediately)
 * 2. Gate 2: Trading Relevance Classifier (Fast Heuristic -> Gemini AI Semantic Classifier for UNCERTAIN)
 * 3. Gate 3: Channel Inspection, Discord Crawler & Creator Quality Analysis
 */
/**
 * Projects a Gate-1 hard exclusion onto an already-known channel row.
 * Mutates and returns the same row: country_status REJECTED, detected
 * creator country, confidence, terminal scan status, audit trail append, and
 * last_checked. Trading/discord ownership is never touched — this is a
 * country-policy projection only, mirroring the NEEDS_REVIEW branch shape.
 */
export function applyGate1CountryRejectionToExisting(
  row: ChannelRecord,
  rejection: { creatorCountry: string | null; score: number; validationStep: ChannelRecord['inspection_trail'][number]; now: string },
  candidate: IngestionCandidate
): ChannelRecord {
  row.country_status = 'REJECTED';
  row.country = rejection.creatorCountry;
  row.confidence_score = rejection.score;
  row.scan_status = 'COMPLETED';
  row.last_checked = rejection.now;
  row.inspection_trail = [...(row.inspection_trail || []), rejection.validationStep];
  // A Gate-1 rejection re-attributes the country, so scope eligibility is
  // re-derived from the NEW country (never preserved from the old one): an
  // unsupported-country rejection flips a stale IN_SCOPE to OUT_OF_SCOPE.
  row.scope_eligibility = resolveScopeEligibility(rejection.creatorCountry);
  applyCandidateObservability(row, candidate);
  return row;
}
/**
 * Establishes the official-quota provenance before any pipeline work. Probe
 * channels are sticky in the database, so a retry or re-enrichment cannot
 * silently become a NORMAL (official-quota) run.
 */
export interface PipelineExecutionOptions {
  forceExtraction?: boolean;
  quotaOrigin?: 'NORMAL' | 'PROBE';
  /** Observability attribution for semantic provider ledger rows. */
  jobId?: string;
  runId?: string;
  /** Phase 0 acquisition lane for durable lane telemetry (optional). */
  lane?: AcquisitionLane;
  jobType?: string;
  /** Discord-evidence reclassification must evaluate a previously COMPLETED
   * row once; confirmed rows remain terminal. */
  forceClassification?: boolean;
  /** Internal: caller already passed the semantic admission decision. */
  admissionBypass?: boolean;
  /** Short browser-gate wait for decision workers; rendered saturation defers
   * to the dedicated community retry consumer. */
  renderedFallbackMaxWaitMs?: number;
}

/** Forward a defined rendered wait without emitting an undefined key. */
export function renderedWaitAttribution(renderedFallbackMaxWaitMs: number | undefined): { renderedFallbackMaxWaitMs?: number } {
  return renderedFallbackMaxWaitMs === undefined ? {} : { renderedFallbackMaxWaitMs };
}

/**
 * Shared country-evidence hydration for the ordinary Gate-1 pass and the
 * confirmed-row country-only revalidation. A confirmed row skips trading
 * classification, but it must still fetch the same official metadata and
 * keyless About fallback before deciding that country remains unresolved.
 */
async function validateCountryWithHydration(
  candidate: IngestionCandidate,
  existing: ChannelRecord | null,
  targetCountry: string,
  now: string,
  options: { includeAudience?: boolean; aboutCallerClass?: 'search' | 'enrichment' } = {},
): Promise<ValidationResult> {
  const build = () => validateChannelCountry({
    channelName: candidate.channelName,
    description: candidate.description,
    videoTitles: candidate.videoTitles,
    locationTag: candidate.locationTag,
    externalLinks: candidate.channelLinks,
    metadataStatus: candidate.countryMetadataStatus,
    videoDescriptions: candidate.videoDescriptions,
    videoDescriptionsAuthoritative: candidate.videoDescriptionsAuthoritative,
    playlists: candidate.playlists,
  }, targetCountry);
  let countryVal = await build();
  const includeAudience = options.includeAudience === true;
  const subscriberEvidenceMissing = includeAudience && evaluateLowAudienceGate(candidate.subscriberCount).reasonCode === 'SUBSCRIBER_COUNT_UNAVAILABLE';
  const needsCountryHydration = countryVal.status === 'UNCERTAIN' && candidate.countryMetadataStatus !== 'AVAILABLE_NOT_DECLARED';
  if (needsCountryHydration || subscriberEvidenceMissing) {
    const hydrated = await fetchYouTubeChannelCountryMetadata(candidate.channelId, candidate);
    Object.assign(candidate, hydrated);
    countryVal = await build();
  }
  const subscriberEvidenceMissingAfterOfficial = includeAudience && evaluateLowAudienceGate(candidate.subscriberCount).reasonCode === 'SUBSCRIBER_COUNT_UNAVAILABLE';
  const publicAboutStatus = (candidate as any).publicAboutStatus || existing?.public_about_status || 'NOT_ATTEMPTED';
  const publicAboutAttempts = Number((candidate as any).publicAboutAttempts ?? existing?.public_about_attempts ?? 0);
  const publicAboutAttempted = Boolean(
    (candidate as any).publicAboutAttempted ||
    publicAboutStatus === 'ATTEMPTED_SUCCEEDED' ||
    publicAboutStatus === 'ATTEMPTED_EMPTY' ||
    existing?.inspection_trail?.some(s => s.details?.includes('Public About') || s.title?.includes('Live About'))
  );
  const countryFallbackWanted = shouldAttemptPublicAboutCountryFallback({
    countryStatus: countryVal.status,
    countryMetadataStatus: candidate.countryMetadataStatus,
    description: candidate.description,
    publicAboutStatus,
    publicAboutAttempts,
    publicAboutAttempted,
  });
  const countryAlreadyRejected = countryVal.status === 'REJECTED'
    || countryVal.gateDisposition === 'REJECT_EXCLUDED'
    || countryVal.gateDisposition === 'REJECT_UNSUPPORTED';
  const subscriberFallbackWanted = includeAudience
    && subscriberEvidenceMissingAfterOfficial
    && candidate.countryMetadataStatus === 'UNAVAILABLE'
    && !countryAlreadyRejected
    && publicAboutAttempts < 2;
  if (countryFallbackWanted || subscriberFallbackWanted) {
    const beforeDescription = candidate.description;
    const beforeLinks = [...(candidate.channelLinks || [])];
    (candidate as any).publicAboutAttempted = true;
    (candidate as any).publicAboutAttempts = publicAboutAttempts + 1;
    (candidate as any).publicAboutCheckedAt = now;
    candidate.countryMetadataCheckedAt = now;
    try {
      const liveAbout = await fetchLiveYouTubeChannelData(
        candidate.youtubeUrl,
        undefined,
        fetch,
        { callerClass: options.aboutCallerClass ?? 'search' },
      );
      if (applyPublicAboutToCandidate(candidate, liveAbout)) {
        (candidate as any).publicAboutStatus = 'ATTEMPTED_SUCCEEDED';
        const afterLinks = candidate.channelLinks || [];
        const linksChanged = afterLinks.length !== beforeLinks.length
          || afterLinks.some((link, index) => link !== beforeLinks[index]);
        if (countryFallbackWanted || candidate.description !== beforeDescription || linksChanged) {
          countryVal = await build();
        }
      } else {
        (candidate as any).publicAboutStatus = liveAbout ? 'ATTEMPTED_EMPTY' : 'ATTEMPTED_FAILED';
      }
    } catch (error) {
      (candidate as any).publicAboutStatus = 'ATTEMPTED_FAILED';
      console.warn(`[Unified Ingestion Pipeline - Gate 1] Public About fallback failed for ${candidate.channelId}:`, error instanceof Error ? error.message : error);
    }
  }
  return countryVal;
}

export interface ConfirmedCountryRevalidationResult {
  countryChecked: boolean;
  rejectionApplied: boolean;
}

export interface ConfirmedCountryRevalidationDeps {
  aboutCallerClass?: 'search' | 'enrichment';
  hydrate?: (
    candidate: IngestionCandidate,
    existing: ChannelRecord,
    targetCountry: string,
    now: string,
  ) => Promise<ValidationResult>;
}

/**
 * Country-only revalidation for a preserved TRADING_CONFIRMED row. Trading
 * classification is never re-run; the function gathers country evidence,
 * applies the rejection projection, and reports whether the row changed.
 * Quota policy/accounting failures propagate to the caller's retry lifecycle.
 */
export async function revalidateConfirmedCountryForPreservedRow(
  candidate: IngestionCandidate,
  existing: ChannelRecord,
  targetCountry: string,
  now: string,
  deps: ConfirmedCountryRevalidationDeps = {},
): Promise<ConfirmedCountryRevalidationResult> {
  try {
    // Search results can be sparse. Use the same official metadata and public
    // About hydration as Gate 1 before preserving the confirmed trading
    // decision; only trading classification is skipped.
    const hydrate = deps.hydrate
      || ((input: IngestionCandidate, row: ChannelRecord, country: string, at: string) =>
        validateCountryWithHydration(input, row, country, at, { includeAudience: false, aboutCallerClass: deps.aboutCallerClass ?? 'enrichment' }));
    const countryCheck = await hydrate(candidate, existing, targetCountry, now);
    applyCandidateObservability(existing, candidate);
    if (countryCheck.status === 'REJECTED' && countryCheck.detectedCreatorCountry) {
      applyGate1CountryRejectionToExisting(existing, {
        creatorCountry: countryCheck.detectedCreatorCountry,
        score: countryCheck.score,
        validationStep: {
          step: 'COUNTRY_VALIDATION',
          title: `Country Validation (${countryCheck.detectedCreatorCountry})`,
          status: 'REJECTED',
          details: countryCheck.decisionLogs,
          timestamp: now,
        },
        now,
      }, candidate);
      return { countryChecked: true, rejectionApplied: true };
    }
    if ((countryCheck.status === 'CONFIRMED' || countryCheck.status === 'LIKELY') && countryCheck.detectedCreatorCountry) {
      existing.country = countryCheck.detectedCreatorCountry;
      existing.country_status = countryCheck.status;
      existing.confidence_score = countryCheck.score;
    }
    return { countryChecked: true, rejectionApplied: false };
  } catch (error) {
    // Probe/quota policy and accounting failures are not evidence failures:
    // propagating them keeps the caller's retry lifecycle and prevents a paid
    // request from being silently replayed elsewhere.
    if (error instanceof OfficialYouTubeQuotaFenceError
      || error instanceof YouTubeKeyCapUnavailableError
      || isProbeQuotaControlError(error)
      || isYouTubeQuotaAccountingError(error)) {
      throw error;
    }
    console.warn(`[Unified Ingestion Pipeline] Confirmed-country revalidation failed for ${candidate.channelId}; preserving confirmed row:`, error instanceof Error ? error.message : error);
    return { countryChecked: false, rejectionApplied: false };
  }
}

export function buildDeferredTradingIntakeChannel(
  candidate: IngestionCandidate,
  existing: ChannelRecord | undefined,
  source: DiscoverySource,
  now: string,
  reasonCodes: string[],
  countryState?: { country: string; status: CountryStatus; score: number; gateDisposition?: string },
): ChannelRecord {
  const channel: ChannelRecord = existing ? { ...existing } : {
    channel_id: candidate.channelId,
    channel_name: candidate.channelName,
    youtube_url: candidate.youtubeUrl,
    country: '',
    country_status: 'UNCERTAIN',
    confidence_score: 0,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'INTAKE_DEFERRED',
    scan_attempts: 0,
    discovery_source: source,
    first_seen: now,
    last_checked: now,
    inspection_trail: [],
    subscriber_count: candidate.subscriberCount,
    channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
    trading_status: 'UNCERTAIN',
  };
  channel.trading_status = 'UNCERTAIN';
  channel.scan_status = 'INTAKE_DEFERRED';
  channel.last_checked = now;
  channel.scan_attempts = existing?.scan_attempts || 0;
  if (countryState) {
    // Preserve an existing resolved country only for genuinely sparse
    // incoming evidence. A reviewable UNCERTAIN result that detected a
    // different creator country must still replace the stored snapshot.
    const preserveExistingCountry = Boolean(existing?.country)
      && shouldPreserveResolvedCountry(existing?.country_status, countryState.status)
      && countryState.gateDisposition !== 'NEEDS_REVIEW';
    if (!preserveExistingCountry) {
      channel.country = countryState.country;
      channel.country_status = countryState.status;
      channel.confidence_score = countryState.score;
    }
  }
  if (!channel.country_status) channel.country_status = 'UNCERTAIN';
  if (!channel.country) channel.country = '';
  if (!channel.confidence_score) channel.confidence_score = 0;
  channel.inspection_trail = [
    ...(existing?.inspection_trail || []),
    {
      step: 'BIO',
      title: 'Trading focus deferred before enrichment',
      status: 'PARTIAL',
      details: `Insufficient evidence to spend enrichment quota: ${reasonCodes.join(', ')}`,
      timestamp: now,
    },
  ];
  applyCandidateObservability(channel, candidate);
  return channel;
}

export function buildAdjudicatorDeferralJob(args: {
  candidate: IngestionCandidate;
  targetCountry: string;
  source: DiscoverySource;
  currentStage: number;
  now: string;
  priority: number;
}): {
  payload: Record<string, unknown>;
  options: { priority: number; maxAttempts: number; runAfter: string; idempotencyKey: string };
  retry: AdjudicatorDeferralPayload;
} {
  const { candidate, targetCountry, source, currentStage, now, priority } = args;
  const retry = nextAdjudicatorDeferralPayload(
    candidate.adjudicatorDeferralAttempts,
    candidate.adjudicatorFirstDeferredAt ? Date.parse(candidate.adjudicatorFirstDeferredAt) : undefined,
    Date.parse(now),
  );
  const firstDeferredAt = new Date(retry.firstDeferredAt).toISOString();
  const nextRetryAt = new Date(retry.nextRetryAt).toISOString();
  return {
    retry,
    payload: {
      channelId: candidate.channelId,
      targetCountry,
      source,
      candidate: {
        ...candidate,
        // Preserve the candidate's actual hydration stage. The top-level job
        // stage is the one that must not be zero; marking the candidate as
        // already enriched would skip the paid hydration fetch.
        adjudicatorDeferralAttempts: retry.attempts,
        adjudicatorFirstDeferredAt: firstDeferredAt,
      },
      enrichmentStage: currentStage,
      quotaOrigin: currentOfficialYouTubeQuotaOrigin() === 'PROBE' ? 'PROBE' : 'NORMAL',
      adjudicatorDeferralAttempts: retry.attempts,
      adjudicatorFirstDeferredAt: firstDeferredAt,
      adjudicatorDeferralReason: ADJUDICATOR_DEFERRAL_REASON,
      adjudicatorNextRetryAt: nextRetryAt,
    },
    options: {
      priority,
      maxAttempts: 4,
      runAfter: nextRetryAt,
      idempotencyKey: `adjudicator-deferral:${candidate.channelId}:${retry.attempts}`,
    },
  };
}

/**
 * A precision-adjudicator outage is a bounded retry, not evidence work. Keep
 * the same enrichment stage (so ordinary stage exhaustion cannot turn it into
 * review debt), persist the attempt/first-deferral/next-retry fields on the
 * durable job row, and let the queue's run_after enforce the backoff.
 */
async function deferAdjudicatorUnavailableClassification(args: {
  candidate: IngestionCandidate;
  existing: ChannelRecord | null;
  countryVal: { status: 'CONFIRMED' | 'LIKELY' | 'UNCERTAIN' | 'REJECTED'; score: number };
  tradingVal: TradingClassificationResult;
  creatorCountry: string;
  source: DiscoverySource;
  targetCountry: string;
  now: string;
  countryValidationStep: NonNullable<ChannelRecord['inspection_trail']>[number];
  input: RawChannelInput;
  classificationDiagnosticId?: string;
}): Promise<IngestionPipelineOutcome> {
  const {
    candidate, existing, countryVal, tradingVal, creatorCountry,
    source, targetCountry, now, countryValidationStep, input, classificationDiagnosticId,
  } = args;
  // The queue treats stage 0 as a retrieval-only probe; a deferred retry is a
  // real enrichment pass, so never enqueue stage 0.
  const currentStage = Math.max(1, candidate.enrichmentStage || 0);
  const channel: ChannelRecord = existing || {
    channel_id: candidate.channelId,
    channel_name: candidate.channelName,
    youtube_url: candidate.youtubeUrl,
    country: creatorCountry,
    country_status: countryVal.status,
    confidence_score: countryVal.score,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'ENRICHMENT_PENDING',
    scan_attempts: 0,
    discovery_source: source,
    first_seen: now,
    last_checked: now,
    inspection_trail: [countryValidationStep],
    subscriber_count: candidate.subscriberCount,
    channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
    trading_status: 'UNCERTAIN',
    trading_confidence_score: tradingVal.confidenceScore,
    trading_category: tradingVal.category,
    trading_relevance_breakdown: tradingVal.breakdown,
  };
  channel.country = creatorCountry;
  channel.country_status = countryVal.status;
  channel.confidence_score = countryVal.score;
  channel.trading_status = 'UNCERTAIN';
  channel.trading_confidence_score = tradingVal.confidenceScore;
  channel.trading_category = tradingVal.category;
  channel.trading_relevance_breakdown = tradingVal.breakdown;
  channel.scan_status = 'ENRICHMENT_PENDING';
  channel.last_checked = now;
  applyCandidateObservability(channel, candidate);
  await upsertChannel(channel, { preserveDiscordOnUpdate: true });

  const vitality = deriveVitalityScheduling(input.activity_metadata, now);
  const priority = 10 + vitality.jobPriorityDelta;
  const built = buildAdjudicatorDeferralJob({
    candidate,
    targetCountry,
    source,
    currentStage,
    now,
    priority,
  });
  if (adjudicatorDeferralExhausted(built.retry.attempts)) {
    // Bound the retry loop. After the ceiling the channel becomes an explicit
    // operator review item; it is never confirmed and never left as a pending
    // row without a scheduled job.
    try {
      await materializeExhaustedReview({
        channelId: candidate.channelId,
        classificationDiagnosticId,
        reasonCode: 'PRECISION_ADJUDICATOR_DEFERRAL_EXHAUSTED',
        reasonCodes: ['MACHINE_EXHAUSTED_UNCERTAIN'],
        evidenceSummary: {
          confidence: tradingVal.confidenceScore,
          sufficiency: 'SUFFICIENT',
          adjudicatorDeferralAttempts: built.retry.attempts,
          firstDeferredAt: new Date(built.retry.firstDeferredAt).toISOString(),
        },
        decidedAt: now,
      });
    } catch (error) {
      console.error(`[ClassificationResolution] Adjudicator deferral exhaustion failed for ${candidate.channelId}:`, error instanceof Error ? error.message : error);
      await projectBlockedEnrichmentScanStatus(candidate.channelId, 'FAILED', now, undefined);
    }
    const authoritative = (await getChannelById(candidate.channelId)) || channel;
    return {
      channelId: candidate.channelId,
      channelName: candidate.channelName,
      isNew: !existing,
      wasKnown: !!existing,
      persisted: true,
      countryStatus: countryVal.status,
      tradingStatus: authoritative.trading_status,
      discordStatus: authoritative.discord_status,
      discordInvite: authoritative.discord_invite ?? null,
      channelRecord: authoritative,
    };
  }
  const job = await enqueueJob('ENRICH_CHANNEL', built.payload, built.options);
  // The job row is the durable deferral record. Keep the operational reason
  // visible on the queue row without turning it into a failed attempt.
  const db = await getDb();
  await db.query(`UPDATE jobs SET last_error=$2,updated_at=now() WHERE id=$1 AND status='PENDING'`, [job.id, ADJUDICATOR_DEFERRAL_REASON])
    .catch(error => console.warn(`[ClassificationResolution] Adjudicator deferral annotation failed for ${candidate.channelId}:`, error instanceof Error ? error.message : error));
  return {
    channelId: candidate.channelId,
    channelName: candidate.channelName,
    isNew: !existing,
    wasKnown: !!existing,
    persisted: true,
    countryStatus: countryVal.status,
    tradingStatus: 'UNCERTAIN',
    discordStatus: channel.discord_status,
    discordInvite: channel.discord_invite ?? null,
    channelRecord: channel,
  };
}

/**
 * Park a channel awaiting its GLM cascade batch. Persists UNCERTAIN +
 * ENRICHMENT_PENDING (machine-owned, never review debt) and returns without
 * enqueueing enrichment/review work: the durable GLM job owns the wakeup via
 * its forced-classification handoff. Discovery/admission continue normally.
 */
async function parkChannelForGlmBatch(args: {
  candidate: IngestionCandidate;
  existing: ChannelRecord | null;
  countryVal: { status: 'CONFIRMED' | 'LIKELY' | 'UNCERTAIN' | 'REJECTED'; score: number };
  tradingVal: TradingClassificationResult;
  creatorCountry: string;
  source: DiscoverySource;
  now: string;
  countryValidationStep: NonNullable<ChannelRecord['inspection_trail']>[number];
}): Promise<IngestionPipelineOutcome> {
  const { candidate, existing, countryVal, tradingVal, creatorCountry, source, now, countryValidationStep } = args;
  const channel: ChannelRecord = existing || {
    channel_id: candidate.channelId,
    channel_name: candidate.channelName,
    youtube_url: candidate.youtubeUrl,
    country: creatorCountry,
    country_status: countryVal.status,
    confidence_score: countryVal.score,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'ENRICHMENT_PENDING',
    scan_attempts: 0,
    discovery_source: source,
    first_seen: now,
    last_checked: now,
    inspection_trail: [countryValidationStep],
    subscriber_count: candidate.subscriberCount,
    channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
    trading_status: 'UNCERTAIN',
    trading_confidence_score: tradingVal.confidenceScore,
    trading_category: tradingVal.category,
    trading_relevance_breakdown: tradingVal.breakdown,
  };
  // Preserve a previously resolved country pair exactly like the ordinary
  // UNCERTAIN path: a sparse parked candidate must not downgrade it.
  if (!shouldPreserveResolvedCountry(existing?.country_status, countryVal.status)) {
    channel.country = creatorCountry;
    channel.country_status = countryVal.status;
    channel.confidence_score = countryVal.score;
  }
  channel.trading_status = 'UNCERTAIN';
  channel.trading_confidence_score = tradingVal.confidenceScore;
  channel.trading_category = tradingVal.category;
  channel.trading_relevance_breakdown = tradingVal.breakdown;
  channel.scan_status = 'ENRICHMENT_PENDING';
  channel.last_checked = now;
  applyCandidateObservability(channel, candidate);
  const written = await upsertChannelWithResult(channel, { preserveDiscordOnUpdate: true });
  if (!written) {
    // A fresher authoritative write (e.g. operator confirmation) refused
    // this stale park: return the durable row, never the placeholder.
    const authoritative = await getChannelById(candidate.channelId);
    if (authoritative && isPermanentTradingConfirmation(authoritative.trading_status)) {
      return confirmedTradingOutcome(authoritative);
    }
    if (authoritative) {
      return {
        channelId: candidate.channelId,
        channelName: candidate.channelName,
        isNew: !existing,
        wasKnown: !!existing,
        persisted: true,
        countryStatus: authoritative.country_status,
        tradingStatus: authoritative.trading_status,
        discordStatus: authoritative.discord_status,
        discordInvite: authoritative.discord_invite ?? null,
        channelRecord: authoritative,
      };
    }
  }
  console.log(`[GlmLane] channel '${candidate.channelName}' parked for GLM batch (durable GLM job owns wakeup)`);
  return {
    channelId: candidate.channelId,
    channelName: candidate.channelName,
    isNew: !existing,
    wasKnown: !!existing,
    persisted: true,
    countryStatus: channel.country_status,
    tradingStatus: 'UNCERTAIN',
    discordStatus: channel.discord_status,
    discordInvite: channel.discord_invite ?? null,
    channelRecord: channel,
    classificationPending: true,
  };
}

export async function processChannelThroughPipeline(
  candidate: IngestionCandidate,
  targetCountry: string,
  source: DiscoverySource,
  isManualScan: boolean = false,
  isEnrichmentPass: boolean = false,
  options?: PipelineExecutionOptions
): Promise<IngestionPipelineOutcome> {
  const resolvedOrigin = await resolvePipelineQuotaOrigin(candidate, options);
  if (resolvedOrigin === 'UNKNOWN') {
    throw new OfficialYouTubeQuotaFenceError(
      'UNKNOWN',
      'processChannelThroughPipeline',
      `could not establish quota origin for ${candidate.channelId || 'unknown channel'}`,
    );
  }
  candidate.quotaOrigin = resolvedOrigin;
  return runWithOfficialYouTubeQuotaOrigin(
    resolvedOrigin,
    'processChannelThroughPipeline',
    () => processChannelThroughPipelineInContext(
      candidate,
      targetCountry,
      source,
      isManualScan,
      isEnrichmentPass,
      options,
    ),
  );
}

async function processChannelThroughPipelineInContext(
  candidate: IngestionCandidate,
  targetCountry: string,
  source: DiscoverySource,
  isManualScan: boolean = false,
  isEnrichmentPass: boolean = false,
  options?: PipelineExecutionOptions
): Promise<IngestionPipelineOutcome> {
  const now = new Date().toISOString();
  if (await getAppSetting('decision_evaluation_sampling_enabled', 'false') === 'true') {
    const samplingPolicy = buildDecisionEvaluationSamplingPolicy(process.env.DECISION_EVALUATION_SAMPLING_SALT);
    if (samplingPolicy) {
      await observeRetrievalAssignmentReliably({
        type: 'RETRIEVAL_ASSIGNMENT',
        input: {
          channelId: candidate.channelId,
          targetCountry,
          discoveryOrigin: source,
          language: candidate.detectedLanguages?.[0]?.language,
          observedAt: now,
          context: { isManualScan, isEnrichmentPass },
        },
        policy: samplingPolicy,
      }).catch(error => console.warn(
        `[DecisionEvaluation] Cohort assignment failed for ${candidate.channelId}:`,
        error instanceof Error ? error.message : error
      ));
    }
  }

  // Step 0: Terminal State & Existing Channel Check
  const existing = await getChannelById(candidate.channelId);
  const existingStatusSnapshot = existing ? {
    country: existing.country,
    country_status: existing.country_status,
    scan_status: existing.scan_status,
    trading_status: existing.trading_status,
  } : undefined;
  if (existing) {
    if (existing.scan_status === 'FAILED_PERMANENT') {
      const trigger = shouldReactivateCommunityRecovery(existing, candidate, isManualScan);
      if (trigger.reactivate) {
        const reactivated = reactivateCommunityRecovery(existing, trigger.reasonCodes);
        await upsertChannel(reactivated);
        existing.scan_status = reactivated.scan_status;
        existing.discord_status = reactivated.discord_status;
        if (existingStatusSnapshot) existingStatusSnapshot.scan_status = reactivated.scan_status;
      }
    }
    // Preserve terminal rows for every ordinary discovery lane. Explicit
    // operator recheck is the only supported terminal override.
    const rediscoveryEvidenceChecksum = discoveryEvidenceChecksum({
      channelName: candidate.channelName,
      description: candidate.description,
    });
    if (shouldPreserveExistingChannel(existing, source, isManualScan, Date.now(), {
      allowActiveEnrichmentClassification: isEnrichmentPass === true && existing.trading_status === 'UNCERTAIN',
      currentEvidenceChecksum: rediscoveryEvidenceChecksum,
      currentDiscoveryFingerprint: {
        channelName: candidate.channelName,
        description: candidate.description,
      },
    }) && !shouldBypassPreservationForDiscordEvidence(existing, options?.forceClassification === true)) {
      let confirmedCountryChecked = false;
      const countryRevalidation = shouldRevalidateConfirmedCountry(existing, isManualScan);
      // Capture the policy this pass read; the write below must not overwrite
      // a concurrent rejection/confirmation committed while hydration ran.
      const countryPolicySnapshot = countryRevalidation
        ? {
            countryStatus: existing.country_status,
            country: existing.country,
            tradingStatus: existing.trading_status,
            scanStatus: existing.scan_status,
          }
        : undefined;
      // A guarded write can be skipped when another pass changed the country
      // decision. Re-read the committed row so the returned outcome and
      // sighting projection never report a value the database rejected.
      const persistPreservedRow = async (): Promise<void> => {
        const written = await upsertChannelWithResult(existing, countryPolicySnapshot ? { requireCountrySnapshot: countryPolicySnapshot } : undefined);
        if (!written) {
          const refreshed = await getChannelById(candidate.channelId);
          if (refreshed) Object.assign(existing, refreshed);
        }
      };
      if (countryRevalidation) {
        const revalidation = await revalidateConfirmedCountryForPreservedRow(
          candidate,
          existing,
          targetCountry,
          now,
          { aboutCallerClass: isEnrichmentPass ? 'enrichment' : 'search' },
        );
        confirmedCountryChecked = revalidation.countryChecked;
        if (revalidation.rejectionApplied) {
          await persistPreservedRow();
          return {
            channelId: candidate.channelId,
            channelName: candidate.channelName,
            isNew: false,
            wasKnown: true,
            persisted: true,
            countryStatus: existing.country_status,
            tradingStatus: existing.trading_status,
            discordStatus: existing.discord_status,
            discordInvite: existing.discord_invite || null,
            channelRecord: existing,
            skippedTerminalState: true,
          };
        }
      }

      const refreshedAudienceGate = evaluateLowAudienceGate(candidate.subscriberCount);
      if (shouldReclassifyPreservedCompletedChannel(existing.scan_status, refreshedAudienceGate, existing.trading_status)) {
        console.log(`[Unified Ingestion Pipeline] Refreshing preserved completed channel '${candidate.channelName}' as low-audience after fresh official subscriber metadata.`);
        existing.subscriber_count = candidate.subscriberCount;
        existing.scan_status = 'SKIPPED_LOW_AUDIENCE';
        existing.last_checked = now;
        existing.inspection_trail = [
          ...(existing.inspection_trail || []),
          {
            step: 'BIO',
            title: 'Low-Audience Budget Gate',
            status: 'SKIPPED',
            details: `Subscribers: ${candidate.subscriberCount} (< 30). Stored and skipped deep enrichment.`,
            timestamp: now,
          },
        ];
        await persistPreservedRow();
        return {
          channelId: candidate.channelId,
          channelName: candidate.channelName,
          isNew: false,
          wasKnown: true,
          persisted: true,
          countryStatus: existing.country_status,
          tradingStatus: existing.trading_status || 'UNCERTAIN',
          discordStatus: existing.discord_status,
          discordInvite: existing.discord_invite || null,
          channelRecord: existing,
          skippedTerminalState: true,
        };
      }
      console.log(
        `[Unified Ingestion Pipeline] Channel '${candidate.channelName}' (${candidate.channelId}) is already in database (Country: ${existing.country_status}, Trading: ${existing.trading_status}, Scan: ${existing.scan_status}). Preserving existing record.`
      );
      // Retry repair (see replayVocabularyForRetry): a retried job replays
      // vocabulary extraction so a save that failed after its observation
      // committed cannot strand missing rows behind this early return.
      await replayVocabularyForRetry(existing, candidate, source, options?.forceExtraction ?? false);
      // Update basic existing metadata if changed
      let updated = confirmedCountryChecked;
      if (candidate.subscriberCount && candidate.subscriberCount !== existing.subscriber_count) {
        existing.subscriber_count = candidate.subscriberCount;
        updated = true;
      }
      if (candidate.channelThumbnailUrl && candidate.channelThumbnailUrl !== existing.channel_thumbnail_url) {
        existing.channel_thumbnail_url = candidate.channelThumbnailUrl;
        updated = true;
      }
      let activeEnrichmentJob = false;
      if (existing.trading_status === 'TRADING_CONFIRMED') {
        try { activeEnrichmentJob = await hasActiveEnrichmentJob(existing.channel_id, options?.jobId); } catch { activeEnrichmentJob = true; }
      }
      const confirmedScanStatus = existing.trading_status === 'TRADING_CONFIRMED'
        ? terminalScanStatusForConfirmedRediscovery(existing.scan_status, activeEnrichmentJob)
        : existing.scan_status;
      if (confirmedScanStatus !== existing.scan_status) {
        existing.scan_status = confirmedScanStatus;
        updated = true;
      }
      if (updated) {
        await persistPreservedRow();
      }

      return {
        channelId: candidate.channelId,
        channelName: candidate.channelName,
        isNew: false,
        wasKnown: true,
        persisted: true,
        countryStatus: existing.country_status,
        tradingStatus: existing.trading_status || 'UNCERTAIN',
        discordStatus: existing.discord_status,
        discordInvite: existing.discord_invite || null,
        channelRecord: existing,
        skippedTerminalState: true
      };
    }
  }

  // Search-result content is routing provenance, not creator evidence. Before an
  // autonomous result can trigger country hydration, semantic AI, enrichment or
  // Discord work, require a cheap plausible trading hypothesis from the matched
  // retrieval document. Withheld candidates remain preserved in the nomination
  // ledger and can be rediscovered later by independent evidence.
  // A semantic admission decision supersedes the legacy lexical intake gate.
  // Admitted channels must not be re-deferred by the pre-admission heuristic.
  const durableAdmission = Boolean(candidate.admissionDecisionId)
    || existing?.admission_status === 'ADMITTED'
    || existing?.admission_status === 'ADMITTED_AMBIGUOUS'
    || Boolean(existing?.admission_decision_id);
  const retrievalTriage = options?.forceClassification === true || durableAdmission
    ? null
    : triageAutonomousSearchCandidate(candidate, source, isEnrichmentPass);
  if (retrievalTriage && retrievalTriage.disposition === 'WITHHOLD_NO_PLAUSIBLE_HYPOTHESIS') {
      console.log(`[Unified Ingestion Pipeline - Triage] Withholding '${candidate.channelName}' before provider spend: ${retrievalTriage.reasonCodes.join(', ')}.`);
      void recordAdmissionShadow({
        channelId:candidate.channelId, priorState:'NOT_EVALUATED', classificationStatus:'UNCERTAIN', investigationState:'COMPLETED',
        candidateHypothesis:{plausibleTradingHypothesis:false,triagePolicyVersion:CANDIDATE_TRIAGE_POLICY_VERSION,matchedSignals:retrievalTriage.matchedSignals},
        evidenceCoverage:{stage:'RETRIEVAL_TRIAGE',reasonCodes:retrievalTriage.reasonCodes,enrichmentStage:candidate.enrichmentStage||0}
      }).catch(error=>console.warn(`[CandidateAdmission] retrieval-triage shadow write failed for ${candidate.channelId}:`,error instanceof Error?error.message:error));
      return {
        channelId:candidate.channelId, channelName:candidate.channelName, isNew:!existing, wasKnown:!!existing, persisted:false,
        countryStatus:'UNCERTAIN', tradingStatus:'UNCERTAIN', discordStatus:'NOT_FOUND', discordInvite:null, channelRecord:undefined
      };
  }

  // A DEFER is not a rejection. The cheap evidence is insufficient to justify
  // enrichment, but the channel may still be a genuine creator in an
  // unfamiliar language or a sparse surface. Persist it as INTAKE_DEFERRED and
  // do not enqueue ENRICH_CHANNEL. This is not human review debt: the
  // authoritative review policy requires a plausible hypothesis, and the
  // channels table trigger would rewrite an unbacked NEEDS_REVIEW back to
  // ENRICHMENT_PENDING. A later rediscovery/review carries fresh evidence.
  if (retrievalTriage && retrievalTriage.disposition === 'DEFER_NO_CONFIDENT_EVIDENCE') {
    console.log(`[Unified Ingestion Pipeline - Triage] Deferring '${candidate.channelName}' from enrichment: ${retrievalTriage.reasonCodes.join(', ')}.`);
    void recordAdmissionShadow({
      channelId:candidate.channelId, priorState:'NOT_EVALUATED', classificationStatus:'UNCERTAIN', investigationState:'DEFERRED',
      candidateHypothesis:{plausibleTradingHypothesis:false,triagePolicyVersion:CANDIDATE_TRIAGE_POLICY_VERSION,matchedSignals:retrievalTriage.matchedSignals},
      evidenceCoverage:{stage:'RETRIEVAL_TRIAGE',reasonCodes:retrievalTriage.reasonCodes,enrichmentStage:candidate.enrichmentStage||0}
    }).catch(error=>console.warn(`[CandidateAdmission] retrieval-triage shadow write failed for ${candidate.channelId}:`,error instanceof Error?error.message:error));
    // Country policy still runs before the trading deferral is persisted: an
    // explicit excluded-country domicile must reject, not hide behind a
    // trading-evidence hold. This is the deterministic Gate 1 validator, not
    // the hydration/AI path.
    let deferredCountry: Awaited<ReturnType<typeof validateChannelCountry>> | null = null;
    try {
      deferredCountry = await validateChannelCountry({
        channelName: candidate.channelName,
        description: candidate.description,
        videoTitles: candidate.videoTitles,
        locationTag: candidate.locationTag,
        externalLinks: candidate.channelLinks,
        metadataStatus: candidate.countryMetadataStatus,
        videoDescriptions: candidate.videoDescriptions,
        videoDescriptionsAuthoritative: candidate.videoDescriptionsAuthoritative,
        playlists: candidate.playlists,
      }, targetCountry);
    } catch (error) {
      console.warn(`[Unified Ingestion Pipeline - Triage] Country validation failed for deferred '${candidate.channelName}'; preserving intake deferral:`, error instanceof Error ? error.message : error);
    }
    const deferredCreatorCountry = deferredCountry?.detectedCreatorCountry || existing?.country || '';
    if (existing && (existing.trading_status === 'TRADING_CONFIRMED' || existing.scan_status === 'COMPLETED' || isTerminalState(existing))) {
      // Preserve the trading decision but never skip fresh country evidence.
      if (deferredCountry?.status === 'REJECTED' && deferredCreatorCountry) {
        const preserved = { ...existing };
        applyGate1CountryRejectionToExisting(preserved, {
          creatorCountry: deferredCreatorCountry,
          score: deferredCountry.score,
          validationStep: {
            step: 'COUNTRY_VALIDATION',
            title: `Country Validation (${deferredCreatorCountry})`,
            status: 'REJECTED',
            details: deferredCountry.decisionLogs,
            timestamp: now,
          },
          now,
        }, candidate);
        await upsertChannel(preserved);
        return {
          channelId: candidate.channelId,
          channelName: candidate.channelName,
          isNew: false,
          wasKnown: true,
          persisted: true,
          countryStatus: 'REJECTED',
          detectedCountry: deferredCreatorCountry,
          rejectionReason: deferredCountry.rejectionReason,
          tradingStatus: preserved.trading_status || 'UNCERTAIN',
          discordStatus: preserved.discord_status,
          discordInvite: preserved.discord_invite || null,
          channelRecord: preserved,
        };
      }
      // Preserve the trading decision, but do not discard fresh country
      // evidence that Gate 1 routed to review. A mention-grade excluded
      // country is LIKELY, not REJECTED, so it must be visible to the review
      // path instead of being replaced by the old country status.
      const reviewableCountry = deferredCountry
        && deferredCreatorCountry
        && deferredCountry.gateDisposition === 'NEEDS_REVIEW';
      if (reviewableCountry) {
        existing.country = deferredCreatorCountry;
        existing.country_status = deferredCountry.status;
        existing.confidence_score = deferredCountry.score;
        existing.last_checked = now;
        existing.inspection_trail = [...(existing.inspection_trail || []), {
          step: 'COUNTRY_VALIDATION',
          title: `Country Validation (${deferredCreatorCountry})`,
          status: deferredCountry.status === 'CONFIRMED' || deferredCountry.status === 'LIKELY' ? 'FOUND' : 'PARTIAL',
          details: deferredCountry.decisionLogs,
          timestamp: now,
        }];
        // This pass intentionally updates country evidence, so guard only the
        // trading/scan ownership fields; a concurrent country rejection is
        // still preserved by the normal checked write below.
        await upsertChannelWithResult(existing, existingStatusSnapshot ? {
          requireStatusSnapshot: {
            scan_status: existingStatusSnapshot.scan_status,
            trading_status: existingStatusSnapshot.trading_status,
          },
        } : undefined);
      }
      const current = await getChannelById(candidate.channelId) || existing;
      return {
        channelId: candidate.channelId,
        channelName: candidate.channelName,
        isNew: false,
        wasKnown: true,
        persisted: true,
        countryStatus: current.country_status as IngestionPipelineOutcome['countryStatus'],
        detectedCountry: current.country || null,
        tradingStatus: current.trading_status || 'UNCERTAIN',
        discordStatus: current.discord_status,
        discordInvite: current.discord_invite || null,
        channelRecord: current,
      };
    }
    const intakeChannel = buildDeferredTradingIntakeChannel(
      candidate,
      existing,
      source,
      now,
      retrievalTriage.reasonCodes,
      deferredCountry ? {
        country: deferredCreatorCountry,
        status: deferredCountry.status,
        score: deferredCountry.score,
        gateDisposition: deferredCountry.gateDisposition,
      } : undefined,
    );
    if (deferredCountry?.status === 'REJECTED' && deferredCreatorCountry) {
      // Match the main Gate-1 path: an unknown candidate is reported as
      // rejected without creating a row; only an existing row is projected.
      if (!existing) {
        return {
          channelId: candidate.channelId,
          channelName: candidate.channelName,
          isNew: false,
          wasKnown: false,
          persisted: false,
          countryStatus: 'REJECTED',
          detectedCountry: deferredCreatorCountry,
          rejectionReason: deferredCountry.rejectionReason,
          tradingStatus: 'UNCERTAIN',
          discordStatus: 'NOT_FOUND',
          discordInvite: null,
          channelRecord: undefined,
        };
      }
      applyGate1CountryRejectionToExisting(intakeChannel, {
        creatorCountry: deferredCreatorCountry,
        score: deferredCountry.score,
        validationStep: {
          step: 'COUNTRY_VALIDATION',
          title: `Country Validation (${deferredCreatorCountry})`,
          status: 'REJECTED',
          details: deferredCountry.decisionLogs,
          timestamp: now,
        },
        now,
      }, candidate);
      const rejectionWrite = await upsertChannelWithResult(intakeChannel, existingStatusSnapshot ? { requireStatusSnapshot: existingStatusSnapshot } : undefined);
      const rejected = rejectionWrite ? intakeChannel : (await getChannelById(candidate.channelId) || intakeChannel);
      return {
        channelId: candidate.channelId,
        channelName: candidate.channelName,
        isNew: !existing,
        wasKnown: !!existing,
        persisted: true,
        countryStatus: rejected.country_status as IngestionPipelineOutcome['countryStatus'],
        detectedCountry: rejected.country || null,
        rejectionReason: rejected.country_status === 'REJECTED' ? deferredCountry.rejectionReason : undefined,
        tradingStatus: rejected.trading_status || 'UNCERTAIN',
        discordStatus: rejected.discord_status,
        discordInvite: rejected.discord_invite || null,
        channelRecord: rejected,
      };
    }
    const deferredWrite = await upsertChannelWithResult(intakeChannel, existingStatusSnapshot ? { requireStatusSnapshot: existingStatusSnapshot } : undefined);
    const deferred = deferredWrite ? intakeChannel : (await getChannelById(candidate.channelId) || intakeChannel);
    return {
      channelId: candidate.channelId,
      channelName: candidate.channelName,
      isNew: !existing,
      wasKnown: !!existing,
      persisted: true,
      countryStatus: deferred.country_status as IngestionPipelineOutcome['countryStatus'],
      detectedCountry: deferred.country || null,
      tradingStatus: deferred.trading_status || 'UNCERTAIN',
      discordStatus: deferred.discord_status || 'UNCERTAIN',
      discordInvite: deferred.discord_invite || null,
      channelRecord: deferred,
    };
  }

  // Step 1: GATE 1 - Country Validation Hard Gate
  // Country uncertainty and subscriber availability are both cheap official
  // channel-metadata concerns. Hydrate them together with one channels.list
  // request before semantic AI, enrichment, or Discord, then fall back to the
  // keyless public page when country evidence is still sparse.
  const countryVal = await validateCountryWithHydration(
    candidate,
    existing,
    targetCountry,
    now,
    { includeAudience: true, aboutCallerClass: isEnrichmentPass ? 'enrichment' : 'search' },
  );

  // ABSOLUTE INVARIANT:
  // creatorCountry represents creator-level evidence ONLY. It is null if no creator evidence exists.
  // targetCountry is retrieval context and NEVER populates creatorCountry or channels.country.
  const creatorCountry = countryVal.detectedCreatorCountry || null;

  const languageCandidateCountries = aggregatedLanguageCandidateSet(countryVal.evidence);
  const countryValidationStep = {
    step: 'COUNTRY_VALIDATION' as const,
    title: `Country Validation (${creatorCountry || 'Unknown'})`,
    status: countryVal.status === 'REJECTED'
      ? ('REJECTED' as const)
      : (countryVal.status === 'CONFIRMED' || countryVal.status === 'LIKELY')
      ? ('FOUND' as const)
      : ('NOT_FOUND' as const),
    details: `${countryVal.decisionLogs}${(candidate as any).publicAboutAttempted ? '\nPublic About page attempted.' : ''}`,
    // Structured candidate set for recovery reconciliation (no prose parsing).
    ...(languageCandidateCountries ? { candidateCountries: languageCandidateCountries } : {}),
    timestamp: now
  };

  if (countryVal.gateDisposition === 'REJECT_EXCLUDED' || countryVal.gateDisposition === 'REJECT_UNSUPPORTED' || countryVal.status === 'REJECTED') {
    bumpGate1Evaluation(countryVal.gateDisposition);
    console.log(
      `[Unified Ingestion Pipeline - Gate 1] Channel '${candidate.channelName}' REJECTED by Hard Exclusion Engine (${targetCountry}). Halting pipeline immediately.`
    );
    console.warn(JSON.stringify({
      event: 'excluded_channel_blocked',
      channelId: candidate.channelId,
      targetCountry,
      detectedCountry: creatorCountry,
      reason: countryVal.rejectionReason,
      context: 'ingestion_gate',
      timestamp: now
    }));

    void recordAdmissionShadow({channelId:candidate.channelId,priorState:'NOT_EVALUATED',classificationStatus:'COUNTRY_REJECTED',
      investigationState:'POLICY_REJECTED',terminalCountryPolicy:true,candidateHypothesis:{},evidenceCoverage:{countryDecision:countryVal.status}})
      .catch(error=>console.warn(`[CandidateAdmission] country-policy shadow write failed for ${candidate.channelId}:`,error instanceof Error?error.message:error));
    // Enrichment-hardening: an authoritative language rejection must durably
    // project onto an already-known row. Without this, an existing UNCERTAIN
    // channel stays UNCERTAIN after the ENRICH_CHANNEL job completes and can
    // reenter processing. No-row candidates stay write-free by design.
    if (existing) {
      applyGate1CountryRejectionToExisting(
        existing,
        { creatorCountry, score: countryVal.score, validationStep: countryValidationStep, now },
        candidate
      );
      await upsertChannel(existing);
      return {
        channelId: candidate.channelId,
        channelName: candidate.channelName,
        isNew: false,
        wasKnown: true,
        persisted: true,
        countryStatus: 'REJECTED',
        detectedCountry: creatorCountry,
        rejectionReason: countryVal.rejectionReason,
        // The row keeps its own trading/Discord ownership (never mutated
        // above); the outcome must mirror the persisted record so enrichment
        // and investigation consumers never contradict the channelRecord.
        tradingStatus: existing.trading_status || 'UNCERTAIN',
        discordStatus: existing.discord_status,
        discordInvite: existing.discord_invite || null,
        channelRecord: existing
      };
    }
    return {
      channelId: candidate.channelId,
      channelName: candidate.channelName,
      isNew: false,
      wasKnown: !!existing,
      persisted: false,
      countryStatus: 'REJECTED',
      detectedCountry: creatorCountry,
      rejectionReason: countryVal.rejectionReason,
      tradingStatus: 'UNCERTAIN',
      discordStatus: 'NOT_FOUND',
      discordInvite: null,
      channelRecord: undefined
    };
  }

  if (countryVal.gateDisposition === 'NEEDS_REVIEW') {
    bumpGate1Evaluation(countryVal.gateDisposition);
    console.log(`[Unified Ingestion Pipeline - Gate 1] Channel '${candidate.channelName}' routed to NEEDS_REVIEW by country gate disposition.`);
    const reviewChannel: ChannelRecord = existing || {
      channel_id: candidate.channelId,
      channel_name: candidate.channelName,
      youtube_url: candidate.youtubeUrl,
      country: creatorCountry,
      country_status: countryVal.status,
      confidence_score: countryVal.score,
      discord_status: 'UNCERTAIN',
      discord_invite: null,
      scan_status: 'NEEDS_REVIEW',
      scan_attempts: 0,
      discovery_source: source,
      first_seen: now,
      last_checked: now,
      inspection_trail: [countryValidationStep],
      subscriber_count: candidate.subscriberCount,
      channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
      trading_status: 'NEEDS_REVIEW'
    };
    reviewChannel.country_status = countryVal.status;
    reviewChannel.country = creatorCountry;
    reviewChannel.confidence_score = countryVal.score;
    reviewChannel.trading_status = 'NEEDS_REVIEW';
    reviewChannel.scan_status = 'NEEDS_REVIEW';
    reviewChannel.last_checked = now;
    applyCandidateObservability(reviewChannel, candidate);
    await upsertChannel(reviewChannel);

    return {
      channelId: candidate.channelId,
      channelName: candidate.channelName,
      isNew: !existing,
      wasKnown: !!existing,
      persisted: true,
      countryStatus: countryVal.status,
      tradingStatus: 'NEEDS_REVIEW',
      discordStatus: reviewChannel.discord_status,
      discordInvite: reviewChannel.discord_invite || null,
      channelRecord: reviewChannel
    };
  }

  // Phase 7: Low-Audience Budget Gate
  // Gate 1 allow-path telemetry: reached only when the channel was neither
  // rejected nor routed to review above.
  bumpGate1Evaluation(countryVal.gateDisposition);

  // Evidence-first discovery Phase 1 (flag `discovery_extraction_enabled`,
  // absent => OFF): harvest deterministic candidate signals from the metadata
  // already parsed above and stage screened PROBE_ELIGIBLE candidates.
  // Fire-and-forget, no new fetches, errors logged and swallowed; writes only
  // the staging domain and never touches serving/eligibility paths.
  if (discoveryExtractionBacklog >= MAX_DISCOVERY_EXTRACTION_BACKLOG) {
    // This observation is intentionally best-effort. Bound the number of
    // waiting runs so a stalled staging write cannot retain an unbounded list
    // of candidate payloads; drop the newest observation instead.
    console.warn(
      `[DiscoveryExtraction] backlog full (${MAX_DISCOVERY_EXTRACTION_BACKLOG}); skipping ${candidate.channelId}`
    );
  } else {
    discoveryExtractionBacklog += 1;
    discoveryExtractionTail = discoveryExtractionTail
      .catch(() => undefined)
      .then(() =>
        maybeRunDiscoveryEvidenceExtraction({
          channelId: candidate.channelId,
          channelName: candidate.channelName,
          description: candidate.description,
          pinnedComment: candidate.pinnedComment,
          videoTitles: candidate.videoTitles,
          videoDescriptions: candidate.videoDescriptions,
          videos: candidate.videos,
          detectedLanguages: candidate.detectedLanguages,
          transcriptExcerpts: candidate.transcriptExcerpts,
          creatorCountry,
          fallbackCountry: targetCountry,
        })
      )
      .catch(error =>
        console.warn(
          `[DiscoveryExtraction] run failed for ${candidate.channelId}:`,
          error instanceof Error ? error.message : error
        )
      )
      .finally(() => {
        discoveryExtractionBacklog -= 1;
      });
  }

  const lowAudienceGate = evaluateLowAudienceGate(candidate.subscriberCount);
  if (lowAudienceGate.shouldSkipDeepEnrichment) {
    console.log(`[Unified Ingestion Pipeline - Phase 7] Channel '${candidate.channelName}' (${candidate.channelId}) has ${candidate.subscriberCount} subscribers (< 30 threshold). Storing and marking low-audience skip.`);
    const lowAudienceChannel: ChannelRecord = existing || {
      channel_id: candidate.channelId,
      channel_name: candidate.channelName,
      youtube_url: candidate.youtubeUrl,
      country: creatorCountry,
      country_status: countryVal.status,
      confidence_score: countryVal.score,
      discord_status: 'NOT_FOUND',
      discord_invite: null,
      scan_status: 'SKIPPED_LOW_AUDIENCE',
      scan_attempts: 0,
      discovery_source: source,
      first_seen: now,
      last_checked: now,
      inspection_trail: [countryValidationStep, {
        step: 'BIO',
        title: 'Low-Audience Budget Gate',
        status: 'SKIPPED',
        details: `Subscribers: ${candidate.subscriberCount} (< 30). Stored and skipped deep enrichment.`,
        timestamp: now
      }],
      subscriber_count: candidate.subscriberCount,
      channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
      trading_status: 'UNCERTAIN'
    };

    // lowAudienceChannel aliases existing, so capture the prior lifecycle
    // state before the SKIPPED_LOW_AUDIENCE mutation below. Checking
    // existing.scan_status afterwards would always miss the provisional row.
    const wasClassificationPending = existing?.scan_status === 'CLASSIFICATION_PENDING';
    lowAudienceChannel.subscriber_count = candidate.subscriberCount;
    lowAudienceChannel.scan_status = 'SKIPPED_LOW_AUDIENCE';
    lowAudienceChannel.trading_status = existing?.trading_status || 'UNCERTAIN';
    lowAudienceChannel.last_checked = now;
    if (wasClassificationPending) {
      // A provisional classification row starts as country='UNKNOWN'. The
      // low-audience branch reuses that row, so the validated creator country
      // must be projected here or the durable row keeps the placeholder.
      // Restrict the projection to provisional rows: an uncertain rediscovery
      // must not downgrade country evidence on a completed channel. Without a
      // creator country, preserve the prior country/status pair because
      // downgrading only the status would leave a stale country looking
      // established to country-gated recovery paths.
      if (creatorCountry) {
        const verdictChanged = lowAudienceChannel.country !== creatorCountry
          || lowAudienceChannel.country_status !== countryVal.status;
        lowAudienceChannel.country = creatorCountry;
        lowAudienceChannel.country_status = countryVal.status;
        lowAudienceChannel.confidence_score = countryVal.score;
        // A low-audience row can be rediscovered repeatedly while its
        // classification is queued. Append the validation step only when the
        // country verdict actually changes so the trail stays bounded.
        if (verdictChanged) {
          lowAudienceChannel.inspection_trail = [
            ...(lowAudienceChannel.inspection_trail || []),
            countryValidationStep,
          ];
        }
      }
    }
    applyCandidateObservability(lowAudienceChannel, candidate);
    await upsertChannel(lowAudienceChannel);

    return {
      channelId: candidate.channelId,
      channelName: candidate.channelName,
      isNew: !existing,
      wasKnown: !!existing,
      persisted: true,
      // Report the country evidence that was actually persisted. When no new
      // creator country is available, the existing country/status pair is
      // retained, so returning the fresh countryVal.status would disagree
      // with the durable row (for example CONFIRMED row reported UNCERTAIN).
      countryStatus: lowAudienceChannel.country_status,
      detectedCountry: lowAudienceChannel.country_status === 'UNCERTAIN'
        ? null
        : lowAudienceChannel.country,
      tradingStatus: lowAudienceChannel.trading_status || 'UNCERTAIN',
      discordStatus: 'NOT_FOUND',
      discordInvite: null,
      channelRecord: lowAudienceChannel
    };
  }

  // Step 2: GATE 2 - Evidence-Based Trading Verification Engine
  const channelEntityId=deterministicUuid('youtube-channel',candidate.channelId),channelSourceFamilyId=sourceFamilyIdentity({provider:'youtube',nativeId:candidate.channelId}).familyId;
  const structuredVideos=(candidate.videos || candidate.videoTitles.map((title,index)=>({title,description:candidate.videoDescriptions?.[index],published_at:candidate.uploadTimestamps?.[index]}))).map((video,index)=>({...video,source_entity_id:video.source_entity_id||channelEntityId,source_family_id:video.source_family_id||sourceFamilyIdentity({provider:'youtube',nativeId:video.id||`${candidate.channelId}:slot:${index}`}).familyId}));
  const structuredExternalLinks=(candidate.externalLinkDetails||(candidate.channelLinks||[]).map(url=>({url}))).map(detail=>{let familyId='source_family_id' in detail&&typeof detail.source_family_id==='string'?detail.source_family_id:undefined;if(!familyId)try{familyId=sourceFamilyIdentity({provider:'external-link',canonicalUrl:detail.url}).familyId;}catch{familyId=sourceFamilyIdentity({provider:'external-link',artifactId:entityChecksum(detail.url)}).familyId;}return {...detail,source_family_id:familyId};});
  void observeYouTubeChannelEntity({channelId:candidate.channelId,channelName:candidate.channelName,youtubeUrl:candidate.youtubeUrl,observedAt:now,videos:structuredVideos,externalUrls:structuredExternalLinks.map(detail=>detail.url)}).catch(error=>console.warn(`[EntityResolution] Channel observation failed for ${candidate.channelId}:`,error instanceof Error?error.message:error));
  const languageInputs = classifierLanguageInputs(candidate, structuredVideos, isEnrichmentPass);
  // Resolve attribution once so provider events and the production diagnostic
  // describe the same active job/run. Candidate provenance remains the fallback.
  const activeJobId=options?.jobId||candidate.discoveryJobId;
  const activeRunId=options?.runId||candidate.queryRunId;
  const classifierInput:RawChannelInput={
    channel_id:candidate.channelId,channel_name:candidate.channelName,description:candidate.description||'',country:creatorCountry || undefined,
    job_id:activeJobId,run_id:activeRunId,
    channel_entity_id:channelEntityId,channel_source_family_id:channelSourceFamilyId,
    location_tag:candidate.locationTag,external_links:candidate.channelLinks||[],external_link_details:structuredExternalLinks,
    // Language inputs resolved above (classifierLanguageInputs): enrichment
    // passes strip enrichment-added hints, other passes preserve them.
    videos:languageInputs.videos,
    video_titles:candidate.videoTitles,video_descriptions:candidate.videoDescriptions||[],videoDescriptionsAuthoritative:candidate.videoDescriptionsAuthoritative,
    playlists:candidate.playlists,
    transcript_excerpts:candidate.transcriptExcerpts,detected_languages:languageInputs.detected_languages,visual_evidence:candidate.visualEvidence,
    pinned_comment:candidate.pinnedComment,enrichment_stage:classificationStageForCandidate(candidate),
    channelBioAuthoritative: classificationStageForCandidate(candidate) > 0 || candidate.admissionClassified === true,
    topic_details:candidate.channelTopics,
    // Completed Discord validation is stored evidence. Supply it to the
    // existing DiscordProvider so classification evaluates the complete
    // evidence set; the provider/policy still decides whether it is enough.
    discord_invite:validatedDiscordEvidenceInvite(existing) || undefined,
    subscriber_count:parseSubscriberCountNumber(candidate.subscriberCount),video_count:structuredVideos.length,
    search_match_context:candidate.matchedDocument?{type:candidate.matchedDocument.type,provider_native_id:candidate.matchedDocument.providerNativeId,title:candidate.matchedDocument.title,description:candidate.matchedDocument.description,published_at:candidate.matchedDocument.publishedAt,locator:candidate.matchedDocument.locator}:undefined,
    activity_metadata:{latest_upload_at:candidate.latestUploadAt,uploads_last_30_days:candidate.uploadsLast30Days,uploads_last_90_days:candidate.uploadsLast90Days,uploads_last_365_days:candidate.uploadsLast365Days,activity_band:candidate.activityBand,activity_score:candidate.activityScore,observed_at:candidate.activityObservedAt}
  };
  // Unified Lane classification consumption. A unified admission handoff whose
  // creator evidence is byte-for-byte the evaluated evidence reuses the
  // admission result (the shortcut below). Enrichment can change the checksum;
  // then classification asks the same shared evaluator (persisted row first,
  // one new evaluation otherwise) instead of letting a second semantic judge
  // re-decide the channel. A non-admit outcome stays a hold/non-trading result
  // and never falls through to the old ambiguity-admits path.
  const unifiedAdmissionSource = candidate.admissionDecisionSource === 'GEMINI_DECISION_2'
    || candidate.admissionDecisionSource === 'GLYPH_CLUSTER'
    || candidate.admissionDecisionSource === 'GLM';
  const unifiedLaneActive = unifiedLaneEnabled();
  const liveUnifiedChecksum = unifiedAdmissionSource ? unifiedEvidenceChecksum(classifierInput) : null;
  const unifiedChecksumMismatch = unifiedAdmissionSource
    && (!candidate.admissionEvidenceHash || liveUnifiedChecksum !== candidate.admissionEvidenceHash);
  const admissionShortcutEligibleRaw = await admissionShortcutEligible(candidate, await getAdmissionMode());
  // The admission shortcut only actually fires on a checksum match. On a
  // mismatch it is suppressed (below), so the validated local tiers must
  // still run here with their admission precedence (Qwen -> v13 -> unified
  // semantic re-evaluation) instead of being skipped behind the raw
  // eligibility flag.
  const admissionShortcutWillUse = admissionShortcutEligibleRaw && !unifiedChecksumMismatch;
  // Retrieval-only stage-0 candidates: search-match snippets are retrieval
  // provenance, not creator evidence. Mirror normalizeFieldAwareInput's
  // exclusion so v13/GLM never score (or enqueue) snippet videos; the engine
  // applies the same rule downstream.
  const { scoringInput, retrievalOnlyScoring } = gate2ScoringInput(classifierInput);
  const cascadeV13Enabled = classifierV13AdmissionEnabled();
  // New GLM work only when flag AND key are configured; queued jobs still
  // drain fail-open via the sweeper when the flag/key is removed.
  const cascadeGlmEnabled = glmCascadeOperational();
  // Validated direct Qwen decisions (flag-gated) keep precedence over the
  // unified semantic re-evaluation, mirroring admission precedence
  // (validated row -> v13 -> semantic judge): a stratum-validated local
  // classification stands through the decision policy with no cloud call.
  // Lookup is per-tier against the LIVE candidate snapshot: canonical
  // checksums must match the content the stored verdict actually classified.
  let qwenLookupFailed = false;
  const qwenDirect = !admissionShortcutWillUse && String(process.env.QWEN_DIRECT_APPLY_ENABLED || '').trim().toLowerCase() === 'true'
    ? await (async () => {
      const liveSnapshot = snapshotFromRawInput(classifierInput);
      const latestRow = await getLatestQwenResultRow(candidate.channelId);
      return directDecisionFromRow(latestRow, buildDirectLookupCandidates(liveSnapshot));
    })().catch(error => {
      qwenLookupFailed = true;
      console.warn(`[QwenLane] direct decision lookup failed for ${candidate.channelId}:`, error instanceof Error ? error.message : String(error));
      return null;
    })
    : null;
  // Tier 2 (v13 local classifier, shared Stage 1 kill switch/threshold/floor)
  // keeps admission precedence over the unified semantic re-evaluation: score
  // the candidate evidence as hydrated for this pass, BEFORE any cascade RSS
  // enrichment (RSS titles are merged only in the Tier-4 engine branch below,
  // so they can never change a v13 result). pT >= tau is TRADING_CONFIRMED
  // only; auto-N stays disabled. Any scorer/model failure — or a failed
  // higher-priority Qwen lookup — falls through instead of authorizing v13.
  const classifierV13Direct = (!admissionShortcutWillUse && !qwenDirect && !qwenLookupFailed && cascadeV13Enabled)
    ? await evaluateGate2V13Direct(scoringInput, {
      channelId: candidate.channelId,
      channelName: candidate.channelName,
    })
    : null;
  let unifiedReevaluation: UnifiedEvaluation | null = null;
  if (unifiedChecksumMismatch && unifiedLaneActive && !qwenDirect && !classifierV13Direct) {
    unifiedReevaluation = await findUnifiedEvaluation(candidate.channelId, liveUnifiedChecksum as string)
      .catch(error => {
        console.warn(`[UnifiedAdmission] classification lookup failed for ${candidate.channelId}:`, error instanceof Error ? error.message : String(error));
        return null;
      });
    if (!unifiedReevaluation) {
      const { configuredGeminiRoutes, geminiRouteOrg } = await import('./evidenceEngine/providers/GeminiSemanticProvider');
      const { peekSemanticCapacityAvailable } = await import('./providerCapacityState');
      const { DECISION_2_OPERATION } = await import('./unifiedAdmission/decision2');
      const accounts = configuredGeminiRoutes().map(route => ({ provider: 'gemini' as const, scopeKey: geminiRouteOrg(route) }));
      let capacityDenied = false;
      const capacityOk = accounts.length === 0
        ? true
        : await peekSemanticCapacityAvailable(accounts, Date.now(), undefined, DECISION_2_OPERATION)
            .then(ok => { if (!ok) capacityDenied = true; return ok; })
            .catch(() => false);
      if (capacityOk) {
        unifiedReevaluation = await evaluateUnifiedAdmission({
          channelId: candidate.channelId,
          evidence: classifierInput,
        }).catch(error => {
          console.warn(`[UnifiedAdmission] classification re-evaluation failed for ${candidate.channelId}:`, error instanceof Error ? error.message : String(error));
          return null;
        });
      } else if (capacityDenied) {
        const { getGeminiCapacityScopeBlocks } = await import('./providerCapacityState');
        const blocks = await getGeminiCapacityScopeBlocks(accounts.map(a => a.scopeKey), DECISION_2_OPERATION).catch(() => new Map());
        const allAuthBlocked = accounts.length > 0 && accounts.every(a => {
          const block = blocks.get(a.scopeKey);
          return block?.state === 'BLOCKED' && !block.probeEligible && block.reasonCode === 'PROVIDER_ROUTE_UNAUTHORIZED';
        });
        unifiedReevaluation = {
          evaluationKey: `${candidate.channelId}:${liveUnifiedChecksum}:${UNIFIED_ADMISSION_POLICY_VERSION}:${UNIFIED_ADMISSION_PROMPT_VERSION}`,
          channelId: candidate.channelId,
          evidenceChecksum: liveUnifiedChecksum as string,
          policyVersion: UNIFIED_ADMISSION_POLICY_VERSION,
          promptVersion: UNIFIED_ADMISSION_PROMPT_VERSION,
          decision: 'UNCERTAIN',
          source: 'GEMINI_DECISION_2',
          model: 'gemini-decision-2',
          provider: 'gemini',
          probability: 0,
          activityProbability: 0,
          citations: [],
          reasonCodes: [
            'DECISION2_UNAVAILABLE',
            'DECISION2_CAPACITY_EXHAUSTED',
            ...(allAuthBlocked ? ['PROVIDER_ROUTE_UNAUTHORIZED'] : []),
            'SEMANTIC_HOLD',
          ],
          secondOpinion: null,
          evidenceSnapshot: canonicalEvidenceSnapshot(classifierInput),
          latencyMs: 0,
          inputTokens: null,
          outputTokens: null,
          createdAt: new Date().toISOString(),
          reused: false,
        };
      }
    }
    // Mirror Admission's unprovisioned-lane degradation: when the lane has no
    // usable key (missing configuration or all keys rejected with 401/403),
    // classification falls through to the legacy cascade instead of holding
    // the channel indefinitely on UNCERTAIN.
    if (unifiedLaneUnavailable(unifiedReevaluation)) {
      unifiedReevaluation = null;
    } else if (!unifiedReevaluation) {
      // Changed evidence, but no evaluation could be obtained (provider or
      // store failure). Synthesize an explicit UNCERTAIN hold: classification
      // must never confirm from the superseded admission evidence, and must
      // not fall through to a second semantic judge on this handoff.
      unifiedReevaluation = {
        evaluationKey: `${candidate.channelId}:${liveUnifiedChecksum}:${UNIFIED_ADMISSION_POLICY_VERSION}:${UNIFIED_ADMISSION_PROMPT_VERSION}`,
        channelId: candidate.channelId,
        evidenceChecksum: liveUnifiedChecksum as string,
        policyVersion: UNIFIED_ADMISSION_POLICY_VERSION,
        promptVersion: UNIFIED_ADMISSION_PROMPT_VERSION,
        decision: 'UNCERTAIN',
        source: 'GEMINI_DECISION_2',
        model: 'gemini-decision-2',
        provider: 'gemini',
        probability: 0,
        activityProbability: 0,
        citations: [],
        reasonCodes: ['UNIFIED_REEVALUATION_UNAVAILABLE', 'DECISION2_UNAVAILABLE', 'SEMANTIC_HOLD'],
        secondOpinion: null,
        evidenceSnapshot: canonicalEvidenceSnapshot(classifierInput),
        latencyMs: 0,
        inputTokens: null,
        outputTokens: null,
        createdAt: new Date().toISOString(),
        reused: false,
      };
    }
  }
  // GLM-admitted cohort on changed evidence: a pure Decision 2 provider
  // exhaustion outcome (keys cooling / daily cap — no Decision 2 verdict
  // was rendered) must let the Tier 3 GLM cascade decide the CHANGED
  // evidence instead of parking the already-admitted channel as UNCERTAIN
  // ahead of the cascade. The evaluation is KEPT (not nulled): Tier 3
  // DIRECT_TRADING / batch-park takes precedence below, and a GLM
  // FALLTHROUGH (or cascade failure) lands back on this unified hold —
  // GLM N/U never rejects, so the legacy engine must not decide this
  // cohort. Scoped to GLM admissions + an operational cascade;
  // Decision-2/Glyph mismatches keep the unified-owned hold, a failed
  // Glyph opinion (real verdict) is never treated as outage, and the
  // synthetic lookup-failure hold is excluded by the predicate.
  const glmOutageFallback = candidate.admissionDecisionSource === 'GLM'
    && cascadeGlmEnabled
    && unifiedDecision2Unavailable(unifiedReevaluation);
  const unifiedEvaluationClassification = unifiedReevaluation
    ? buildUnifiedEvaluationClassification(classifierInput, unifiedReevaluation, {
      originalAdmissionDecisionId: candidate.admissionDecisionId,
      originalAdmissionSource: candidate.admissionDecisionSource,
      originalAdmissionModel: candidate.admissionModel,
      originalAdmissionChecksum: candidate.admissionEvidenceHash,
      originalAdmissionCategory: candidate.admissionCategory,
      originalAdmissionProbability: candidate.admissionTradingConfidence == null
        ? undefined
        : normalizeAdmissionTradingConfidence(candidate.admissionTradingConfidence) / 100,
      originalAdmissionEvaluatedAt: existing?.admitted_at || existing?.last_checked || undefined,
      originalAdmissionCitations: candidate.admissionCitations?.map(citation => citation.quote),
    })
    : null;
  // Only a deterministic, human or unified admission with a real confidence
  // may use the first-class confirmation shortcut. Legacy semantic admission
  // is a router: it must run the full classifier so the decision uses the
  // original evidence, content category and composition safeguards. An
  // undefined source or low confidence also falls through to the full
  // classifier.
  // A checksum mismatch means the evidence changed after admission. The
  // stale-admission shortcut is suppressed in that case: with the lane active
  // the re-evaluation above owns the verdict (hold included); with the lane
  // disabled the legacy cascade decides (rollback semantics).
  const admissionShortcut = admissionShortcutWillUse;
  // Tier 2 (v13) was already scored above, ahead of the unified
  // re-evaluation, to preserve admission precedence on changed evidence.
  const classificationDecisionReady = admissionShortcut || Boolean(qwenDirect) || Boolean(classifierV13Direct) || (Boolean(unifiedEvaluationClassification) && !glmOutageFallback);
  // Tier 3 (GLM cascade, flag-gated, durable async lane): a checksum-valid
  // GLM row applies DIRECT_TRADING here; a FALLTHROUGH row proceeds to the
  // engine without re-enqueueing. With no row, enqueue (or observe the
  // pending job) and park — the GLM lane owns the wakeup handoff.
  let glmDirect: ReturnType<typeof buildGlmDirectClassification> | null = null;
  let glmParkedForBatch = false;
  // Manual rescans are synchronous operator actions: never park them behind
  // an async batch; they run the engine inline exactly as before. Any GLM
  // job queued earlier for this channel is invalidated so its later handoff
  // cannot re-apply pre-scan evidence over the operator's fresher verdict.
  if (!classificationDecisionReady && !qwenDirect && !classifierV13Direct && cascadeGlmEnabled && isManualScan) {
    await invalidatePendingGlmJobs(candidate.channelId).catch((error) => {
      console.warn(`[GlmLane] manual-scan invalidation failed for ${candidate.channelId}:`, error instanceof Error ? error.message : String(error));
      return 0;
    });
  }
  if (!classificationDecisionReady && !qwenDirect && !classifierV13Direct && cascadeGlmEnabled && !isManualScan) {
    try {
      const liveSnapshot = snapshotFromRawInput(scoringInput);
      const glmRow = await findGlmDecisionForSnapshot(candidate.channelId, liveSnapshot);
      if (glmRow?.route_action === 'DIRECT_TRADING') {
        glmDirect = buildGlmDirectClassification(scoringInput, {
          evidenceChecksum: glmRow.evidence_checksum,
          modelVersion: glmRow.model_version,
        });
        console.log(`[GlmLane] GLM T verdict applied for '${candidate.channelName}'`);
      } else if (!glmRow) {
        const enqueued = await enqueueGlmClassification(candidate.channelId, 'cascade_abstained', {
          targetCountry,
          source,
          enrichmentStage: candidate.enrichmentStage || 0,
          quotaOrigin: currentOfficialYouTubeQuotaOrigin(),
          snapshot: liveSnapshot,
          // Retrieval-only candidates: retain a SANITIZED candidate too, so the
          // fail-open handoff cannot reintroduce search snippets via retention.
          candidate: boundGlmCandidate((retrievalOnlyScoring
            ? { ...candidate, videos: [], videoTitles: [], videoDescriptions: [] }
            : candidate) as unknown as Record<string, unknown>),
        }).catch((error) => {
          console.warn(`[GlmLane] enqueue failed for ${candidate.channelId}; falling through to engine:`, error instanceof Error ? error.message : String(error));
          return null;
        });
        const alreadyPending = enqueued === null ? await glmPendingJobExists(candidate.channelId).catch(() => false) : false;
        glmParkedForBatch = enqueued !== null || alreadyPending;
      }
      // glmRow FALLTHROUGH: proceed to Tier 4/5 engine below (never re-enqueue).
    } catch (error) {
      console.warn(`[GlmLane] cascade lookup failed for ${candidate.channelId}; falling through to engine:`, error instanceof Error ? error.message : String(error));
      glmParkedForBatch = false;
    }
  }
  // Tier 4 RSS (quota-free) for sparse channels reaching the engine, only
  // while a cascade tier is enabled; both tiers off = pipeline unchanged.
  const classifyWithCascadeRss = async () => {
    if (!shouldFetchCascadeRss({ v13Enabled: cascadeV13Enabled, glmEnabled: cascadeGlmEnabled })) {
      return classifyTradingRelevanceDetailed(classifierInput);
    }
    const titles = classifierInput.video_titles || [];
    const evidenceChars = (classifierInput.channel_name || '').length
      + (classifierInput.description || '').length
      + titles.reduce((sum, title) => sum + String(title || '').length, 0)
      + (classifierInput.video_descriptions || []).reduce((sum, text) => sum + String(text || '').length, 0);
    if (titles.some((title) => String(title || '').trim().length > 0) && evidenceChars >= 400) {
      return classifyTradingRelevanceDetailed(classifierInput);
    }
    // Retrieval-only stage-0 candidates: the normalizer clears videos, so
    // RSS titles could never reach the engine — skip the fetch entirely.
    const retrievalOnly = !!classifierInput.search_match_context
      && (classifierInput.enrichment_stage || 0) === 0
      && classifierInput.videoDescriptionsAuthoritative !== true;
    if (retrievalOnly) {
      return classifyTradingRelevanceDetailed(classifierInput);
    }
    const rssEntries = await fetchRssVideoEntries(candidate.channelId).catch(() => [] as Array<{ title: string; publishedAt?: string }>);
    if (!rssEntries.length) return classifyTradingRelevanceDetailed(classifierInput);
    const known = new Set(titles.map((title) => String(title || '').toLowerCase()));
    const freshEntries = rssEntries.filter((entry) => !known.has(entry.title.toLowerCase()));
    if (!freshEntries.length) return classifyTradingRelevanceDetailed(classifierInput);
    const freshTitles = freshEntries.map((entry) => entry.title);
    // The engine's normalizer rebuilds video_titles FROM videos, so titles
    // must ride in `videos` to reach it — appended WITHOUT ids (never
    // fabricate native YouTube IDs for feed entries; rolling feeds collide).
    console.log(`[CascadeRSS] enriched sparse channel '${candidate.channelName}' with ${freshTitles.length} RSS titles before Gemini`);
    const enrichedInput: RawChannelInput = {
      ...classifierInput,
      video_titles: [...titles, ...freshTitles],
      videos: [
        ...(classifierInput.videos || []),
        // Keep feed publication dates so the engine's recency checks apply.
        ...freshEntries.map((entry) => ({ title: entry.title, published_at: entry.publishedAt })),
      ],
    };
    return classifyTradingRelevanceDetailed(enrichedInput);
  };
  // GLM-outage cohort: a Tier 3 DIRECT_TRADING verdict or batch park wins
  // over the kept unified hold; FALLTHROUGH/cascade failure falls back to
  // that hold (below), never to the legacy engine.
  const productionClassification = glmOutageFallback && (glmDirect || glmParkedForBatch)
    ? (glmDirect || buildGlmParkedClassification(classifierInput, glmModelVersion()))
    : unifiedEvaluationClassification
    ? unifiedEvaluationClassification
    : admissionShortcut
    ? buildAdmissionConfirmedClassification(classifierInput, candidate)
    : qwenDirect
      ? buildQwenDirectClassification(classifierInput, qwenDirect)
      : classifierV13Direct
        ? classifierV13Direct
        : glmDirect
          ? glmDirect
          : glmParkedForBatch
            ? buildGlmParkedClassification(classifierInput, glmModelVersion())
            : await classifyWithCascadeRss();
  const classificationRouting = productionClassification.decision.deterministicRouting;
  const routingActive = resolveClassificationRoutingMode() === 'ACTIVE';
  const deterministicReview = routingActive && classificationRouting?.humanReview === true;
  const decisionReadyWithoutFailedProvider=hasDecisionGradeEvidenceWithoutFailedProviders(productionClassification.decision);
  const enrichmentProviderFailure=enrichmentOperationalFailure(
    productionClassification.decision.evidenceCollection,
    isEnrichmentPass,
    decisionReadyWithoutFailedProvider
  );
  if(enrichmentProviderFailure) throw enrichmentProviderFailure;
  if (source === 'recheck' && isManualScan && productionClassification.decision.evidenceCollection.degraded) {
    const recheckError = manualRecheckDegradedError(productionClassification.decision.evidenceCollection);
    if (recheckError) throw recheckError;
  }
  const classificationDiagnosticId=await observeProductionDiagnosticReliably({type:'PRODUCTION_DIAGNOSTIC',input:{channelId:candidate.channelId,input:productionClassification.input,decision:productionClassification.decision,jobId:activeJobId,queryRunId:activeRunId,nominationId:candidate.nominationId}})
    .catch(error=>{console.warn(`[ClassificationDiagnostics] write failed for ${candidate.channelId}:`,error instanceof Error?error.message:error);return undefined;});
  let tradingVal = productionClassification.result;
  // Persist the discovery-visible evidence fingerprint with the classification
  // breakdown. Machine NON_TRADING rows are only reconsidered when a later
  // sighting presents a different channel name/bio fingerprint.
  const classificationRediscoveryChecksum = discoveryEvidenceChecksum({
    channelName: classifierInput.channel_name,
    description: classifierInput.description,
  });
  const classificationRediscoveryFingerprint = discoveryEvidenceFingerprint({
    channelName: classifierInput.channel_name,
    description: classifierInput.description,
  });
  if (classificationRediscoveryChecksum) {
    tradingVal = {
      ...tradingVal,
      breakdown: {
        ...tradingVal.breakdown,
        // Prefer the structured two-surface fingerprint JSON; the legacy
        // single-hash checksum remains the fallback readers compare against
        // for rows written before structured fingerprints existed.
        rediscovery_evidence_checksum: tradingVal.breakdown.rediscovery_evidence_checksum
          || (classificationRediscoveryFingerprint
            ? serializeDiscoveryFingerprint(classificationRediscoveryFingerprint)
            : classificationRediscoveryChecksum),
      },
    };
  }
  void recordAdmissionShadow({channelId:candidate.channelId,priorState:'NOT_EVALUATED',classificationStatus:productionClassification.decision.status,
    investigationState:productionClassification.decision.status==='UNCERTAIN'?'ACTIVE':'COMPLETED',classificationDiagnosticId,
    candidateHypothesis:{category:productionClassification.decision.category,positiveEvidenceCount:productionClassification.decision.positiveEvidence.length},
    evidenceCoverage:{sufficiency:productionClassification.decision.evidenceCollection.sufficiency,degraded:productionClassification.decision.evidenceCollection.degraded,fieldsPresent:productionClassification.decision.evidenceCollection.fieldsPresent}})
    .catch(error=>console.warn(`[CandidateAdmission] shadow write failed for ${candidate.channelId}:`,error instanceof Error?error.message:error));
  try {
    const shadow=await runAndRecordAdaptiveShadow(candidate.channelId,productionClassification.input,productionClassification.decision);
    const governedEnabled=await getAppSetting('governed_classifier_production_enabled','false')==='true';
    if(governedEnabled&&shadow.evidence.length>0&&productionClassification.decision.positiveEvidence.length>0&&productionClassification.decision.negativeEvidence.length===0){
      const evidence=[...productionClassification.decision.positiveEvidence,...productionClassification.decision.negativeEvidence,...shadow.evidence];
      const governedReports=shadow.evidence.map(item=>item.source).filter((source,index,all)=>all.indexOf(source)===index).map(provider=>({provider,availability:'AVAILABLE' as const,evidenceCount:shadow.evidence.filter(item=>item.source===provider).length,outcome:'EXECUTED_WITH_EVIDENCE' as const,reasonCodes:['GOVERNED_PRODUCTION_EVIDENCE_TRANSPORTED']}));
      const collection:EvidenceCollectionReport={...productionClassification.decision.evidenceCollection,providers:[...productionClassification.decision.evidenceCollection.providers,...governedReports]};
      // evaluateChannel builds a corpus on a local copy, so the caller's input
      // never carries one. Rebuild it here and pass the same knowledge context
      // the production evaluator used; otherwise every governed composition is
      // empty and the creator's own content is ignored.
      const governedInput: RawChannelInput = { ...productionClassification.input, evidence_corpus: buildCanonicalEvidenceCorpus(productionClassification.input) };
      const governedContext = getLayeredKnowledgeContext(governedInput.country || 'UNKNOWN');
      const governedCodes = contentLanguagePacks(governedInput, governedContext).map(pack => pack.languageCode);
      governedContext.languageKnowledgePacks = [...new Map([
        ...(governedContext.languageKnowledgePacks || []),
        ...governedCodes.map(code => LANGUAGE_KNOWLEDGE_PACKS[code]).filter(Boolean),
      ].map(pack => [pack.languageCode, pack])).values()];
      const stages=evaluateClassificationStages(governedInput,evidence,collection,buildContextualComposition(governedInput,governedContext));
      const governedDecision=new ConfigurableWeightedStrategy().evaluateDecision(evidence,{globalInstruments:[],globalPlatformsPropFirms:[],globalAdvancedConcepts:[],globalNegativeTerms:[]},creatorCountry || undefined,collection,stages);
      tradingVal={...tradingVal,status:governedDecision.status,confidenceScore:governedDecision.confidenceScore,category:governedDecision.category,breakdown:{...tradingVal.breakdown,reasoning:[...(tradingVal.breakdown.reasoning||[]),...governedDecision.mathematicalJustification.split(' | '),'GOVERNED ROLLOUT: evidence traversed the production staged classifier; no decision bypass was used.']}};
    }
  } catch(error) { console.warn(`[AdaptiveClassifier] Shadow evaluation failed for ${candidate.channelId}:`,error instanceof Error?error.message:error); }

  if (routingActive && classificationRouting?.humanReview === true
    && (classificationRouting.reasonCodes.includes('NON_TERMINAL_NEGATIVE_EVIDENCE_REQUIRES_REVIEW')
      || classificationRouting.reasonCodes.includes('NON_TRADING_CONTENT_FOCUS_REQUIRES_REVIEW'))) {
    // The evidence policy already refuses keyword-only rejection; this is the
    // final pipeline guard so a malformed NON_TRADING decision, or a confirmed
    // decision whose video sample contradicts its bio, cannot skip human review.
    tradingVal = { ...tradingVal, status: 'UNCERTAIN' };
  }

  if (glmParkedForBatch) {
    return parkChannelForGlmBatch({
      candidate,
      existing: existing || null,
      countryVal,
      tradingVal,
      creatorCountry,
      source,
      now,
      countryValidationStep,
    });
  }

  if (tradingVal.status === 'NON_TRADING') {
    console.log(
      `[Unified Ingestion Pipeline - Gate 2] Channel '${candidate.channelName}' REJECTED as VERIFIED_NON_TRADING (${tradingVal.breakdown.classification_method || 'EVIDENCE'}, Score: ${tradingVal.confidenceScore}/100). Halting pipeline (Skipping Discord crawler).`
    );

    const nonTradingChannel: ChannelRecord = existing || {
      channel_id: candidate.channelId,
      channel_name: candidate.channelName,
      youtube_url: candidate.youtubeUrl,
      country: creatorCountry,
      country_status: countryVal.status,
      confidence_score: countryVal.score,
      discord_status: 'UNCERTAIN',
      discord_invite: null,
      scan_status: 'SKIPPED_NON_TRADING',
      scan_attempts: 0,
      discovery_source: source,
      first_seen: now,
      last_checked: now,
      inspection_trail: [countryValidationStep],
      subscriber_count: candidate.subscriberCount,
      channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
      trading_status: 'NON_TRADING',
      trading_confidence_score: tradingVal.confidenceScore,
      trading_category: tradingVal.category,
      trading_relevance_breakdown: tradingVal.breakdown
    };

    nonTradingChannel.country_status = countryVal.status;
    nonTradingChannel.country = creatorCountry;
    nonTradingChannel.confidence_score = countryVal.score;
    nonTradingChannel.trading_status = 'NON_TRADING';
    nonTradingChannel.trading_confidence_score = tradingVal.confidenceScore;
    nonTradingChannel.trading_category = tradingVal.category;
    nonTradingChannel.trading_relevance_breakdown = tradingVal.breakdown;
    nonTradingChannel.scan_status = 'SKIPPED_NON_TRADING';
    // The Discord crawler did not run for this trading-classification skip, so
    // the honest persisted Discord state is "untouched", not NON_TRADING. The
    // database trigger `normalize_upstream_skipped_discord_state` enforces the
    // same shape; mirror it here so the returned record matches what is stored.
    nonTradingChannel.discord_status = 'UNCERTAIN';
    nonTradingChannel.discord_invite = null;
    nonTradingChannel.discord_discovery_status = 'NOT_DISCOVERED';
    nonTradingChannel.discord_resolution_status = 'NOT_ATTEMPTED';
    nonTradingChannel.discord_liveness_status = 'NOT_CHECKED';
    nonTradingChannel.discord_relevance_status = 'NOT_CHECKED';
    nonTradingChannel.discord_validation_status = 'NOT_STARTED';
    nonTradingChannel.last_checked = now;
    applyCandidateObservability(nonTradingChannel, candidate);

    // Gate 2 is a fresh terminal classification, not a stale ordinary snapshot:
    // it must be allowed to clear a previously serving Discord invite. Without
    // this explicit option the locked-row retention guard would keep the old
    // ACTIVE projection while the row's trading status becomes NON_TRADING.
    const nonTradingWritten = await upsertChannelWithResult(nonTradingChannel, { allowDiscordClear: true });
    if (!nonTradingWritten) {
      const authoritative = await getChannelById(candidate.channelId);
      if (authoritative && isPermanentTradingConfirmation(authoritative.trading_status)) {
        return confirmedTradingOutcome(authoritative);
      }
    }

    return {
      channelId: candidate.channelId,
      channelName: candidate.channelName,
      isNew: !existing,
      wasKnown: !!existing,
      persisted: true,
      countryStatus: countryVal.status,
      tradingStatus: 'NON_TRADING',
      discordStatus: 'UNCERTAIN',
      discordInvite: null,
      channelRecord: nonTradingChannel
    };
  }

  if (tradingVal.status === 'UNCERTAIN') {
    console.log(
      `[Unified Ingestion Pipeline - Gate 2] Channel '${candidate.channelName}' classified as UNCERTAIN (${tradingVal.confidenceScore}/100). Evaluating the governed enrichment/review route.`
    );

    const adjudicatorDeferred = (productionClassification.decision.decisionPolicy?.reasonCodes || [])
      .includes(ADJUDICATOR_DEFERRAL_REASON);
    if (adjudicatorDeferred) {
      console.log(`[Unified Ingestion Pipeline - Gate 2] Deferring '${candidate.channelName}' for precision-adjudicator retry; no review row created.`);
      return deferAdjudicatorUnavailableClassification({
        candidate,
        existing: existing || null,
        countryVal,
        tradingVal,
        creatorCountry,
        source,
        targetCountry,
        now,
        countryValidationStep,
        input: productionClassification.input,
        classificationDiagnosticId,
      });
    }
    const currentStage=candidate.enrichmentStage||0;
    const independentHypothesis=hasIndependentTradingHypothesis(productionClassification.decision);
    // Trading classification is not Discord validation evidence. Capture any
    // already-established Discord projection before this branch mutates the
    // shared existing row, so a later UNCERTAIN/review reclassification cannot
    // clear a live invite or make it look unvalidated to the retry path.
    const preservedDiscordState=existing&&hasEstablishedValidatedDiscordSelection(existing)
      ?projectTradingReclassificationDiscordState(existing)
      :null;

    // Once creator-level enrichment has run, absence of any independent trading
    // hypothesis means machine evidence is exhausted without a safe terminal
    // classification. Do not silently present that state as COMPLETED: route it
    // to operator review so the channel can be explicitly approved or rejected,
    // and never run Discord inspection unless a trading decision is approved.
    if (currentStage > 0 && !independentHypothesis) {
      console.log(`[Unified Ingestion Pipeline - Gate 2] Routing '${candidate.channelName}' to human review after enrichment: no independent trading hypothesis and no safe terminal classifier decision.`);
      const withheldChannel: ChannelRecord = existing || {
        channel_id:candidate.channelId, channel_name:candidate.channelName, youtube_url:candidate.youtubeUrl,
        country:creatorCountry, country_status:countryVal.status, confidence_score:countryVal.score,
        discord_status:'UNCERTAIN', discord_invite:null, scan_status:'ENRICHMENT_PENDING', scan_attempts:0,
        discovery_source:source, first_seen:now, last_checked:now, inspection_trail:[countryValidationStep],
        subscriber_count:candidate.subscriberCount,
        channel_thumbnail_url:candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
        trading_status:'UNCERTAIN', trading_confidence_score:tradingVal.confidenceScore,
        trading_category:tradingVal.category, trading_relevance_breakdown:tradingVal.breakdown
      };
      withheldChannel.country=creatorCountry; withheldChannel.country_status=countryVal.status; withheldChannel.confidence_score=countryVal.score;
      withheldChannel.trading_status='UNCERTAIN'; withheldChannel.trading_confidence_score=tradingVal.confidenceScore;
      withheldChannel.trading_category=tradingVal.category; withheldChannel.trading_relevance_breakdown=tradingVal.breakdown;
      withheldChannel.scan_status='ENRICHMENT_PENDING';
      // This branch performs no Discord validation. Reuse the shared
      // classification-only projection so an existing invite is never cleared
      // merely because the row is not recognized as an established selection.
      Object.assign(withheldChannel,projectTradingReclassificationDiscordState(withheldChannel));
      withheldChannel.last_checked=now;
      applyCandidateObservability(withheldChannel,candidate);
      const withheldWritten = await upsertChannelWithResult(withheldChannel,{preserveDiscordOnUpdate:true});
      if (!withheldWritten) {
        const authoritative = await getChannelById(candidate.channelId);
        if (authoritative && isPermanentTradingConfirmation(authoritative.trading_status)) {
          return confirmedTradingOutcome(authoritative);
        }
      }
      void recordAdmissionShadow({channelId:candidate.channelId,priorState:'WITHHELD_INVESTIGATING',classificationStatus:'NEEDS_REVIEW',investigationState:'REVIEW_ELIGIBLE',classificationDiagnosticId,
        candidateHypothesis:{plausibleTradingHypothesis:false,positiveEvidenceCount:productionClassification.decision.positiveEvidence.length,triagePolicyVersion:CANDIDATE_TRIAGE_POLICY_VERSION},
        evidenceCoverage:{sufficiency:productionClassification.decision.evidenceCollection.sufficiency,degraded:productionClassification.decision.evidenceCollection.degraded,fieldsPresent:productionClassification.decision.evidenceCollection.fieldsPresent,enrichmentStage:currentStage,reasonCodes:['NO_INDEPENDENT_TRADING_HYPOTHESIS_AFTER_ENRICHMENT']}})
        .catch(error=>console.warn(`[CandidateAdmission] post-enrichment withholding write failed for ${candidate.channelId}:`,error instanceof Error?error.message:error));
      // Missing or insufficient evidence is an evidence-acquisition outcome,
      // not human review debt. Only a sufficient-evidence ambiguity may
      // materialize NEEDS_REVIEW; otherwise leave the row machine-owned and
      // retryable for a future discovery.
      if (productionClassification.decision.evidenceCollection.sufficiency !== 'SUFFICIENT') {
        // Missing evidence is not completed review work. Keep it in the
        // deferred intake state so recovery cannot materialize NEEDS_REVIEW
        // from an enrichment job that simply had no usable sample. A failed
        // projection must fail the job so the owning retry path can repair it.
        await projectBlockedEnrichmentScanStatus(candidate.channelId,'INTAKE_DEFERRED',now,options?.jobId);
        const evidenceUnavailable = (await getChannelById(candidate.channelId)) || withheldChannel;
        return {channelId:candidate.channelId,channelName:candidate.channelName,isNew:!existing,wasKnown:!!existing,persisted:true,countryStatus:countryVal.status,tradingStatus:evidenceUnavailable.trading_status,discordStatus:evidenceUnavailable.discord_status,discordInvite:evidenceUnavailable.discord_invite??null,channelRecord:evidenceUnavailable};
      }
      // One authoritative exhaustion path: create a review row and let the
      // review trigger project NEEDS_REVIEW. This replaces the previous race
      // between a direct NEEDS_REVIEW write and the eligibility reconciler.
      try {
        const review = await materializeExhaustedReview({
          channelId: candidate.channelId,
          classificationDiagnosticId,
          reasonCode: 'NO_INDEPENDENT_HYPOTHESIS_AFTER_ENRICHMENT',
          reasonCodes: ['MACHINE_EXHAUSTED_UNCERTAIN'],
          evidenceSummary: {
            confidence: tradingVal.confidenceScore,
            sufficiency: productionClassification.decision.evidenceCollection.sufficiency,
            independentHypothesis: false,
            enrichmentStage: currentStage,
          },
          decidedAt: productionClassification.decision.timestamp,
        });
        if (!review.materialized && review.reason === 'STALE_ELIGIBILITY_PROJECTION') {
          // A newer review projection may already own this channel. Only move
          // a still-pending scan state and never overwrite the newer status.
          await projectBlockedEnrichmentScanStatus(candidate.channelId,'FAILED',now,options?.jobId);
        }
      } catch (error) {
        console.error(`[ClassificationResolution] Exhausted review creation failed for ${candidate.channelId}:`, error instanceof Error ? error.message : error);
        await projectBlockedEnrichmentScanStatus(candidate.channelId,'FAILED',now,options?.jobId);
      }
      const authoritativeWithheld=(await getChannelById(candidate.channelId))||withheldChannel;
      return {channelId:candidate.channelId,channelName:candidate.channelName,isNew:!existing,wasKnown:!!existing,persisted:true,countryStatus:countryVal.status,tradingStatus:authoritativeWithheld.trading_status,discordStatus:authoritativeWithheld.discord_status,discordInvite:authoritativeWithheld.discord_invite??null,channelRecord:authoritativeWithheld};
    }

    const legacyAction:EvidenceActionType=currentStage>=2?'HUMAN_REVIEW':currentStage===1?'VIDEO_PLAYLIST_CORROBORATION':'CHANNEL_RECENT_METADATA';
    let evidencePlan:EvidenceActionPlan|undefined;
    try {const quota=await getQuota();evidencePlan=await planAndRecordEvidenceAction({channelId:candidate.channelId,diagnosticId:classificationDiagnosticId,decision:productionClassification.decision,rawInput:productionClassification.input,legacyAction,providerQuotaRemaining:Math.max(0,quota.dailyLimit-quota.unitsUsed)});} catch(error){console.warn(`[VOI Evidence] Planning failed for ${candidate.channelId}; preserving legacy enrichment.`,error instanceof Error?error.message:error);}
    const appliedAction=evidencePlan?.appliedAction||legacyAction;
    const shouldReview=appliedAction==='HUMAN_REVIEW'||deterministicReview;
    if(deterministicReview)console.log(`[Unified Ingestion Pipeline - Routing] Channel '${candidate.channelName}' reached human review: ${classificationRouting?.fallbackReason||'DETERMINISTIC_AMBIGUITY'}.`);
    const corroboration=productionClassification.decision.stagedClassification?.stages.find(stage=>stage.stage==='CORROBORATION');
    const reviewEligibilityInput={classificationStatus:'UNCERTAIN',investigationState:shouldReview?'UNRESOLVED':'ACTIVE',plausibleTradingHypothesis:independentHypothesis||deterministicReview,evidenceSufficient:productionClassification.decision.evidenceCollection.sufficiency==='SUFFICIENT',independentEvidence:corroboration?.disposition==='PASS',countryAllowed:true,operationalFailure:false,providerDegraded:resolveReviewProviderDegraded(productionClassification.decision.evidenceCollection),unsupportedLanguage:productionClassification.decision.evidenceCollection.providers.some(provider=>provider.outcome==='ABSTAINED_UNSUPPORTED_LANGUAGE'),terminalDecision:false};
    const reviewEligibility=evaluateReviewEligibilityV2(reviewEligibilityInput);
    const lifecycle = resolveUncertainLifecycle(shouldReview,reviewEligibility);
    // Preserve an evidence-complete human-ambiguity decision as NEEDS_REVIEW.
    // resolveUncertainLifecycle already keeps low-information, degraded, active,
    // and non-candidate cases machine-owned; remapping its review result to
    // UNCERTAIN/COMPLETED silently stranded useful human-adjudication work.
    const finalUncertainStatus = lifecycle.tradingStatus;
    const finalScanStatus = lifecycle.scanStatus;

    const uncertainChannel: ChannelRecord = existing || {
      channel_id: candidate.channelId,
      channel_name: candidate.channelName,
      youtube_url: candidate.youtubeUrl,
      country: creatorCountry,
      country_status: countryVal.status,
      confidence_score: countryVal.score,
      discord_status: 'UNCERTAIN',
      discord_invite: null,
      scan_status: finalScanStatus,
      scan_attempts: 0,
      discovery_source: source,
      first_seen: now,
      last_checked: now,
      inspection_trail: [countryValidationStep],
      subscriber_count: candidate.subscriberCount,
      channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
      trading_status: finalUncertainStatus,
      trading_confidence_score: tradingVal.confidenceScore,
      trading_category: tradingVal.category,
      trading_relevance_breakdown: tradingVal.breakdown
    };

    if (!shouldPreserveResolvedCountry(existing?.country_status, countryVal.status)) {
      uncertainChannel.country_status = countryVal.status;
      uncertainChannel.country = creatorCountry;
      uncertainChannel.confidence_score = countryVal.score;
    }
    uncertainChannel.trading_status = finalUncertainStatus;
    uncertainChannel.trading_confidence_score = tradingVal.confidenceScore;
    uncertainChannel.trading_category = tradingVal.category;
    uncertainChannel.trading_relevance_breakdown = tradingVal.breakdown;
    uncertainChannel.scan_status = finalScanStatus;
    uncertainChannel.discord_status = preservedDiscordState?.discord_status ?? 'UNCERTAIN';
    if (preservedDiscordState) uncertainChannel.discord_invite = preservedDiscordState.discord_invite;
    uncertainChannel.last_checked = now;
    applyCandidateObservability(uncertainChannel, candidate);

    // Classification-only write: the upsert keeps the locked row's Discord
    // projection so a validation committed during classification still wins.
    // A stale classification must never overwrite a confirmation committed
    // while this pass was running.
    const uncertainWritten = await upsertChannelWithResult(uncertainChannel,{preserveDiscordOnUpdate:true});
    if (!uncertainWritten) {
      const authoritative = await getChannelById(candidate.channelId);
      if (authoritative && isPermanentTradingConfirmation(authoritative.trading_status)) {
        return confirmedTradingOutcome(authoritative);
      }
    }
    await recordReviewEligibilityShadow({channelId:candidate.channelId,classificationDiagnosticId,...reviewEligibilityInput,decidedAt:productionClassification.decision.timestamp});
    const authoritativeChannel=(await getChannelById(candidate.channelId))||uncertainChannel;

    if (lifecycle.shouldEnqueue) {
      const action=ACTIONS.find(item=>item.action===appliedAction),nextStage=action?.enrichmentStage||Math.min(2,currentStage+1);
      if(isEnrichmentStageExhausted(isEnrichmentPass,currentStage,nextStage)){
        // The pass already executed this stage. Do not leave a machine-owned
        // COMPLETED/UNCERTAIN row: create the bounded human-review fallback.
        if(authoritativeChannel.trading_status==='UNCERTAIN'){
          try{
            const review=await materializeExhaustedReview({
              channelId:candidate.channelId,classificationDiagnosticId,
              reasonCode:'ENRICHMENT_STAGE_EXHAUSTED',
              reasonCodes:['MACHINE_EXHAUSTED_UNCERTAIN'],
              evidenceSummary:{
                confidence:tradingVal.confidenceScore,
                sufficiency:productionClassification.decision.evidenceCollection.sufficiency,
                independentHypothesis,
                enrichmentStage:currentStage,
              },
              decidedAt:productionClassification.decision.timestamp,
            });
            if(!review.materialized&&review.reason==='STALE_ELIGIBILITY_PROJECTION'){
              const blocked=await projectBlockedEnrichmentScanStatus(candidate.channelId,'FAILED',now,options?.jobId);
              if(blocked)Object.assign(authoritativeChannel,blocked);
            }else{
              const refreshed=await getChannelById(candidate.channelId);
              if(refreshed)Object.assign(authoritativeChannel,refreshed);
            }
          }catch(error){
            console.error(`[ClassificationResolution] Stage-exhausted review creation failed for ${candidate.channelId}:`,error instanceof Error?error.message:error);
            const refreshed=await projectBlockedEnrichmentScanStatus(candidate.channelId,'FAILED',now,options?.jobId);
            if(refreshed)Object.assign(authoritativeChannel,refreshed);
          }
        }else{
          const terminal=resolveEnrichmentReopenBlockedLifecycle(authoritativeChannel,{blockedJobStatus:'COMPLETED',hasOtherActiveEnrichmentJob:false});
          if(terminal.scanStatus!==authoritativeChannel.scan_status){
            const refreshed=await projectBlockedEnrichmentScanStatus(candidate.channelId,terminal.scanStatus,now,options?.jobId);
            if(refreshed)Object.assign(authoritativeChannel,refreshed);
          }
        }
      }else{
        const vitality=deriveVitalityScheduling(productionClassification.input.activity_metadata,productionClassification.decision.timestamp),priority=10+vitality.jobPriorityDelta,payload={ channelId: candidate.channelId, targetCountry, source, candidate, enrichmentStage:nextStage, quotaOrigin: currentOfficialYouTubeQuotaOrigin() === 'PROBE' ? 'PROBE' : 'NORMAL', evidenceAcquisitionDecisionId:evidencePlan?.decisionId, evidenceAction:appliedAction, vitalityScheduling:vitality };
        // Ordinary rediscovery must not turn completed enrichment back into
        // PENDING or create a second job beside active work. The stable
        // channel/stage identity makes enqueue naturally idempotent across day
        // boundaries; preventCompletedReopen keeps completed work terminal while
        // still allowing a FAILED job to retry. Explicit rechecks use a fresh
        // recheck key and are never blocked by an earlier completed pass.
        const explicitRecheck=isManualScan||source==='recheck';
        const enrichmentKey=enrichmentJobIdempotencyKey(candidate.channelId,nextStage,Date.now(),{explicitRecheck,recheckNonce:explicitRecheck?randomUUID():undefined});
        const enqueueEnrichment=(extra?:Record<string,unknown>)=>enqueueJob('ENRICH_CHANNEL',extra?{...payload,...extra}:payload,{priority,maxAttempts:4,idempotencyKey:enrichmentKey,...(explicitRecheck?{}:{preventCompletedReopen:true})});
        // Recover a failed workflow owner: restore its step before reopening the
        // stable job so the worker keeps investigation tracking. If admission is
        // refused or the enqueue fails, put the blocked projection back.
        const enqueueWorkflowRetry=async(failed:{id:string},investigationId:string,stepId:string)=>{
          let retryLinkage:Record<string,unknown>|undefined;
          if(investigationId&&stepId){
            try{if(await retryInvestigationStep({investigationId,stepId}))retryLinkage={investigationId,investigationStepId:stepId};}
            catch(error){console.warn(`[Investigation] Failed to reopen step for ${candidate.channelId}; retrying without workflow linkage:`,error instanceof Error?error.message:error);}
          }
          try{
            const job=await enqueueEnrichment(retryLinkage);
            if(retryLinkage&&job?.reopen_blocked===true){
              await restoreBlockedInvestigationStep({investigationId,stepId,jobId:failed.id,reason:'RETRY_NOT_ADMITTED'})
                .catch(error=>console.warn(`[Investigation] Failed to restore blocked step for ${candidate.channelId}:`,error instanceof Error?error.message:error));
            }
            return job;
          }catch(error){
            if(retryLinkage){
              await restoreBlockedInvestigationStep({investigationId,stepId,jobId:failed.id,reason:'RETRY_ENQUEUE_FAILED'})
                .catch(restoreError=>console.warn(`[Investigation] Failed to restore blocked step for ${candidate.channelId}:`,restoreError instanceof Error?restoreError.message:restoreError));
            }
            throw error;
          }
        };
        const scheduleWorkflowOwner=async()=>{
          const scheduled=await scheduleInvestigationStep({investigationId:candidate.investigationId,channelId:candidate.channelId,diagnosticId:classificationDiagnosticId,actionType:appliedAction,jobType:'ENRICH_CHANNEL',jobPayload:payload,priority,maxAttempts:4,idempotencyKey:enrichmentKey,policyVersion:INVESTIGATION_POLICY_VERSION,utilityContractVersion:'utility-constraints-v1',deadlineMinutes:Number(await getAppSetting('investigation_deadline_minutes','30'))||30});
          // A failed owner needs its step restored before the job reopen. An
          // already-claimed owner cannot accept a step and is reused through the
          // idempotent queue path; a completed owner drives the blocked lifecycle
          // projection.
          if(scheduled.job.status==='FAILED')return enqueueWorkflowRetry(scheduled.job,scheduled.investigationId,scheduled.stepId);
          if(!scheduled.stepId||scheduled.job.status!=='PENDING')return enqueueEnrichment();
          return undefined;
        };
        const workflowAssignment=await assignRelease5Serving('INVESTIGATION_WORKFLOW',candidate.channelId).catch(()=>({assigned:false,mode:'OFF'})),legacyWorkflowEnabled=await getAppSetting('investigation_workflow_enabled','false')==='true';
        let enqueued: Awaited<ReturnType<typeof enqueueJob>> | undefined;
        if(workflowAssignment.assigned||legacyWorkflowEnabled){
          // The workflow lane must reuse the stable channel/stage owner instead
          // of scheduling a second job under a per-classification key. An
          // existing active job already owns the work, a completed one is
          // terminal, and failed work retries through the ordinary reopen path.
          let existing: Awaited<ReturnType<typeof getJobByIdempotencyKey>> = null,lookupFailed=false;
          if(!explicitRecheck){
            try{existing=await getJobByIdempotencyKey(enrichmentKey);}
            catch(error){lookupFailed=true;console.warn(`[Investigation] Stable enrichment lookup failed for ${candidate.channelId}; using the idempotent queue path:`,error instanceof Error?error.message:error);}
          }
          const admission=resolveExistingEnrichmentAction(explicitRecheck?null:existing?.status,lookupFailed);
          if(admission==='REUSE_ACTIVE'&&existing)enqueued=existing;
          else if(admission==='PROJECT_TERMINAL'&&existing)enqueued={...existing,reopen_blocked:true};
          else if(admission==='RETRY_FAILED'&&existing){
            enqueued=await enqueueWorkflowRetry(existing,String(existing.payload?.investigationId||''),String(existing.payload?.investigationStepId||''));
          }
          else if(admission==='ENQUEUE_IDEMPOTENT'){
            // The stable-key read failed, but the scheduler can still find and
            // restore a failed workflow owner. Fall back to the idempotent queue
            // only when scheduling itself fails.
            try{enqueued=await scheduleWorkflowOwner();}
            catch(error){if(candidate.investigationId)throw error;console.error(`[Investigation] Lookup-recovery scheduling failed for ${candidate.channelId}; using compatible queue fallback.`,error);enqueued=await enqueueEnrichment();}
          }
          else{
            try{enqueued=await scheduleWorkflowOwner();}
            catch(error){if(candidate.investigationId)throw error;console.error(`[Investigation] Initial transactional scheduling failed for ${candidate.channelId}; using compatible queue fallback.`,error);enqueued=await enqueueEnrichment();}
          }
        }else enqueued=await enqueueEnrichment();
        if(enqueued?.reopen_blocked===true){
          // A blocked COMPLETED pass with unresolved semantics is exhausted,
          // not successfully resolved. Create the human-review fallback. A
          // blocked FAILED job remains FAILED for the bounded recovery sweep.
          if(String(enqueued.status).toUpperCase()==='COMPLETED'&&authoritativeChannel.trading_status==='UNCERTAIN'){
            try{
              await materializeExhaustedReview({
                channelId:candidate.channelId,classificationDiagnosticId,
                reasonCode:'ENRICHMENT_REOPEN_BLOCKED_COMPLETED',
                reasonCodes:['MACHINE_EXHAUSTED_UNCERTAIN'],
                evidenceSummary:{confidence:tradingVal.confidenceScore,sufficiency:productionClassification.decision.evidenceCollection.sufficiency,independentHypothesis,enrichmentStage:currentStage},
                decidedAt:productionClassification.decision.timestamp,
              });
              const refreshed=await getChannelById(candidate.channelId);
              if(refreshed)Object.assign(authoritativeChannel,refreshed);
            }catch(error){
              console.error(`[ClassificationResolution] Blocked-completed review creation failed for ${candidate.channelId}:`,error instanceof Error?error.message:error);
              const refreshed=await projectBlockedEnrichmentScanStatus(candidate.channelId,'FAILED',now,options?.jobId);
              if(refreshed)Object.assign(authoritativeChannel,refreshed);
            }
          }else{
            const blocked=resolveEnrichmentReopenBlockedLifecycle(authoritativeChannel,{blockedJobStatus:enqueued.status,hasOtherActiveEnrichmentJob:false});
            if(blocked.scanStatus!==authoritativeChannel.scan_status){
              const refreshed=await projectBlockedEnrichmentScanStatus(candidate.channelId,blocked.scanStatus,now,options?.jobId);
              if(refreshed)Object.assign(authoritativeChannel,refreshed);
            }
          }
        }
      }
    }

    return {
      channelId: candidate.channelId,
      channelName: candidate.channelName,
      isNew: !existing,
      wasKnown: !!existing,
      persisted: true,
      countryStatus: authoritativeChannel.country_status,
      tradingStatus: authoritativeChannel.trading_status || finalUncertainStatus,
      discordStatus: authoritativeChannel.discord_status,
      discordInvite: authoritativeChannel.discord_invite ?? null,
      channelRecord: authoritativeChannel
    };
  }

  // Step 3: GATE 3 - Deep Inspection, Discord Crawler & Quality Analysis
  console.log(
    `[Unified Ingestion Pipeline - Gate 3] Channel '${candidate.channelName}' [Status: ${tradingVal.status}] (${tradingVal.category}, ${tradingVal.breakdown.classification_method || 'CONFIRMED'}). Executing Discord crawler...`
  );

  const activeChannel: ChannelRecord = existing || {
    channel_id: candidate.channelId,
    channel_name: candidate.channelName,
    youtube_url: candidate.youtubeUrl,
    country: creatorCountry,
    country_status: countryVal.status,
    confidence_score: countryVal.score,
    discord_status: 'PENDING',
    discord_invite: null,
    scan_status: 'LOCKED',
    scan_attempts: 0,
    discovery_source: source,
    first_seen: now,
    last_checked: null,
    inspection_trail: [countryValidationStep],
    subscriber_count: candidate.subscriberCount,
    channel_thumbnail_url: candidate.channelThumbnailUrl || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
    trading_status: tradingVal.status,
    trading_confidence_score: tradingVal.confidenceScore,
    trading_category: tradingVal.category,
    trading_relevance_breakdown: tradingVal.breakdown
  };

  activeChannel.country_status = countryVal.status;
  activeChannel.country = creatorCountry;
  activeChannel.confidence_score = countryVal.score;
  activeChannel.trading_status = tradingVal.status;
  activeChannel.trading_confidence_score = tradingVal.confidenceScore;
  activeChannel.trading_category = tradingVal.category;
  activeChannel.trading_relevance_breakdown = tradingVal.breakdown;
  activeChannel.scan_status = 'LOCKED';
  applyCandidateObservability(activeChannel, candidate);

  await upsertChannel(activeChannel);

  // Run Discord Inspection Engine. Lane attribution is observational only and
  // defaults to the pipeline shape when the caller does not supply one.
  await inspectAndValidateChannel(activeChannel, candidate, isManualScan, false, true, undefined, {
    lane: options?.lane || (isManualScan ? 'MANUAL' : isEnrichmentPass ? 'ENRICHMENT' : 'DISCOVERY'),
    ...(options?.jobType ? { jobType: options.jobType } : {}),
    ...(options?.jobId ? { jobId: options.jobId } : {}),
    slicePass: 1,
    ...renderedWaitAttribution(options?.renderedFallbackMaxWaitMs),
  });

  const finalChannel = (await getChannelById(candidate.channelId)) || activeChannel;

  // Compute Quality Score & Extract Vocabulary if Quality >= 55
  const qualityResult = calculateCreatorQualityScore(finalChannel, candidate.videoTitles, candidate.description);
  finalChannel.quality_score = qualityResult.score;
  finalChannel.quality_breakdown = qualityResult.breakdown;
  await upsertChannel(finalChannel);

  // Expanded extraction split (CDL §7.8): the candidate-corpus path stays
  // quality-gated exactly as before, while the native terminology path may
  // also admit country-valid CONFIRMED + TRADING_CONFIRMED creators below the
  // quality bar. Those lower-quality observations are promotion-ineligible
  // and never write legacy extracted_vocabulary rows.
  // Independent settings: one query and one round trip avoids three serial
  // setting reads on the successful-ingestion path.
  // A settings-read failure must not fail the channel ingestion after the
  // channel row was already upserted. Missing or unreadable gates fail closed
  // to the legacy quality path; migration 161 seeds all three to 'true' for
  // the normal CDL path.
  let extractionValues = new Map<string, string>();
  try {
    const extractionSettings = await (await getDb()).query(
      `SELECT setting_key,setting_value FROM app_settings WHERE setting_key = ANY($1)`,
      [['country_discovery_loop_enabled', 'native_vocabulary_extraction_enabled', 'native_evidence_promotion_v2_enabled']],
    );
    extractionValues = new Map<string, string>((extractionSettings.rows || []).map(
      (row: Record<string, unknown>) => [String(row.setting_key), String(row.setting_value)],
    ));
  } catch (error) {
    console.warn('[Ingestion] CDL extraction settings read failed; falling back to the legacy extraction path:', error);
  }
  const extractionFlag = (key: string): boolean => (extractionValues.get(key) ?? 'false') === 'true';
  const cdlEnabled = extractionFlag('country_discovery_loop_enabled');
  const nativeExtractionFlagEnabled = extractionFlag('native_vocabulary_extraction_enabled');
  const promotionV2Enabled = extractionFlag('native_evidence_promotion_v2_enabled');
  const extraction = resolveNativeExtractionEligibility({
    cdlEnabled,
    nativeExtractionFlagEnabled,
    promotionV2Enabled,
    qualityScore: qualityResult.score,
    source,
    countryStatus: finalChannel.country_status,
    countryInScope: resolveScopeEligibility(finalChannel.country) === 'IN_SCOPE',
    tradingStatus: finalChannel.trading_status,
  });

  // Candidate-corpus shadow path: unchanged, quality-gated only. Operator
  // rechecks are not autonomous corpus evidence: their observations stay in
  // the channel/terminology audit trail and must not feed AUTONOMOUS lineage.
  if (extraction.termHarvestEnabled && !isManualScan) {
    await enqueueTermHarvest({channelId:finalChannel.channel_id,text:[candidate.description,...candidate.videoTitles].filter(Boolean).join('\n'),lineage:'AUTONOMOUS'});
  }

  // Native terminology path: existing quality path or expanded confirmed-
  // trader path. Provenance: aligned YouTube video IDs trace title-backed
  // terminology observations to their source video.
  if (extraction.nativeEligible) {
    await invokeChannelVocabularyExtraction(finalChannel, candidate, selectExplicitTerminologyLanguageContext(candidate), undefined, {
      promotionEligible: extraction.promotionEligible,
      persistLegacyTerm: extraction.persistLegacyTerm,
      queryRunId: options?.runId || candidate.queryRunId,
      queryPageNumber: candidate.queryPageNumber,
    });
  }

  return {
    channelId: candidate.channelId,
    channelName: candidate.channelName,
    isNew: !existing,
    wasKnown: !!existing,
    persisted: true,
    countryStatus: countryVal.status,
    tradingStatus: finalChannel.trading_status || tradingVal.status,
    discordStatus: finalChannel.discord_status,
    discordInvite: finalChannel.discord_invite || null,
    channelRecord: finalChannel
  };
}

/**
 * Project a blocked enrichment owner's terminal scan state without clobbering
 * a later-stage active job. One statement keeps the ownership check and write
 * in the same snapshot.
 */
async function projectBlockedEnrichmentScanStatus(
  channelId: string,
  targetScanStatus: ChannelRecord['scan_status'],
  now: string,
  excludeJobId?: string | null,
): Promise<ChannelRecord | null> {
  const db = await getDb();
  await db.query(
    `UPDATE channels c SET scan_status=$2,last_checked=$3,updated_at=now()
      WHERE c.channel_id=$1 AND c.scan_status = ANY($4::text[])
        AND NOT EXISTS (
          SELECT 1 FROM jobs j
           WHERE j.type='ENRICH_CHANNEL'
             AND j.status IN ('PENDING','PROCESSING')
             AND j.payload->>'channelId'=c.channel_id
             AND ($5::uuid IS NULL OR j.id<>$5::uuid)
        )`,
    [channelId, targetScanStatus, now, ['ENRICHMENT_PENDING','ENRICHING','LOCKED'], excludeJobId || null],
  );
  return getChannelById(channelId);
}

function applyCandidateObservability(channel: ChannelRecord, candidate: IngestionCandidate): void {
  channel.quota_origin = persistedQuotaOrigin(
    channel.quota_origin,
    candidate.quotaOrigin,
    currentOfficialYouTubeQuotaOrigin(),
  );
  channel.country_metadata_status = candidate.countryMetadataStatus || channel.country_metadata_status || 'NOT_REQUESTED';
  channel.country_metadata_checked_at = candidate.countryMetadataCheckedAt || channel.country_metadata_checked_at || null;
  channel.public_about_status = (candidate as any).publicAboutStatus || channel.public_about_status || 'NOT_ATTEMPTED';
  channel.public_about_checked_at = (candidate as any).publicAboutCheckedAt || channel.public_about_checked_at || null;
  channel.public_about_attempts = (candidate as any).publicAboutAttempts ?? channel.public_about_attempts ?? 0;
  channel.latest_upload_at = candidate.latestUploadAt || channel.latest_upload_at || null;
  channel.uploads_last_30_days = candidate.uploadsLast30Days ?? channel.uploads_last_30_days ?? 0;
  channel.uploads_last_90_days = candidate.uploadsLast90Days ?? channel.uploads_last_90_days ?? 0;
  channel.uploads_last_365_days = candidate.uploadsLast365Days ?? channel.uploads_last_365_days ?? 0;
  channel.activity_band = candidate.activityBand || channel.activity_band || 'UNKNOWN';
  channel.activity_score = candidate.activityScore ?? channel.activity_score ?? 50;
  channel.activity_observed_at = candidate.activityObservedAt || channel.activity_observed_at || null;
}