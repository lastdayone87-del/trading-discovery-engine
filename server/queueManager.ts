import { browserCapabilityIsUnavailable } from './browserCapability';
import { OPERATIONAL_ENRICHMENT_RECOVERY_PRIORITY } from './operationalEnrichmentRecovery';
import { setRunningEnrichmentWorkerCount } from './enrichmentScaleGate';
import {
  getDb,
  databasePoolMax,
  enqueueJob,
  enqueueClassificationJobAtomic,
  claimNextJob,
  type ClaimBudgetGuard,
  completeJob,
  rescheduleJob,
  failJob,
  recoverStaleJobs,
  getChannelById,
  getChannelsByIds,
  getQueriesByCountry,
  upsertChannel,
  upsertChannelWithResult,
  updateChannelQuality,
  getCountryVocabularies,
  getQueuePauseStates,
  getQueryById,
  startQueryRun,
  completeQueryRun,
  reservePortfolioContinuationPage,
  failQueryRun,
  addQueryExecutionLog,
  tryReserveQuota,
  finishQuotaReservation,
  topUpQuotaReservation,
  reserveProviderRequest,
  settleProviderRequest,
  getAppSetting,
  getAppSettings,
  getActiveJobsForChannels,
  ACTIVE_CLASSIFICATION_JOB_TYPES,
  ACTIVE_ENRICHMENT_JOB_TYPES,
  stage1PageBatchingEnabled,
  setAppSetting,
  heartbeatJob,
  recordQueryRunSightings,
  getDailyYouTubeQuotaBudget,
  getYouTubeKeyPool,
  appendDiscordCheckAttempts,
  persistDiscordCandidates,
  claimDiscordInvites,
  releaseDiscordInviteClaim,
  deleteDiscordCandidates,
  getDbStatementNow,
  listOrphanDiscordCandidates,
  deleteOrphanDiscordCandidates,
  selectDiscordCandidate,
  countDiscordInvalidObservations,
  countDiscordProviderFailureObservations,
  appendExternalAcquisitionObservations,
  getNeighborhoodForQueryRun,
  getExcludedCountries,
  getAutonomousQuotaAvailability,
  getQueryRunProgress,
  getQuotaFallbackRunState,
  isInnertubeQuotaFallbackAvailable,
  retargetQuotaBlockedRunToInnertube,
  updateQueryRunProgress,
  markQueryRunDeferred,
  markQueryRunResumeUnavailable,
  createContinuationRunSegment,
  setQueryRunJobId,
  holdQueryForResultConsistency,
  markCommunityInspectionStarted,
  markSiteInspectionsClaimed,
  markSiteInspectionsDiscarded,
  markSiteInspectionsRejected,
  type DiscordAttemptCandidate,
  type DiscordInviteClaim,
  type OrphanDiscordCandidateRow,
  type DurableJob,
  insertChannelIfAbsent,
  deleteClassificationPlaceholder,
  getClassificationBackpressureState,
  hasActiveClassificationJob,
  hasActiveEnrichmentJob,
  reconcileClassificationSighting,
  projectClassificationFailureIfPending,
  isRetryableInfrastructureFailure,
  isGeminiOrgBucketFull,
  coolQueryForProviderQuarantine,
} from './db';
import { recomputeNeighborhoodRetrievalEvidence } from './retrievalPolicyEvidence';
import { reserveIncrementalTreatmentPageQuota, releaseIncrementalTreatmentPageReservation, enqueueChildAndCommitPageReservation } from './retrievalPolicyCanary';
import { resolveExecutionSearchWindow } from './retrievalExperiment';
import { assessQueryResultConsistency, shouldContinueSearchAfterConsistency } from './queryResultConsistency';
import { trialContinuationCap } from './discoveryFrontierTrials';
import { aggregatedLanguageCandidateSet, mergeCountryValidationResults, validateChannelCountry } from './countryValidator';
import { runChannelInspection, hasProcessedAcquisitionEvidence, creatorWebsiteHostsFromLinks } from './inspector';
import { hasRetryableCommunityAcquisitionFailure } from './communityRetryPolicy';
import { recordAcquisitionInspectionEvent } from './acquisitionLaneTelemetry';
import { acquisitionLaneForJobType, summarizeAcquisitionInspection, type AcquisitionAttribution, type AcquisitionLane, type AcquisitionLaneInspection } from './acquisitionLaneTaxonomy';
import { applyCommunityIntentEvidence } from './communityIntent';
import { validateDiscordInvite } from './discordValidator';
import {
  createRetryStageTimer,
  emitRetryStageTiming,
  mergeLegacyRetryState,
  resolveLegacyRetryBudget,
  resolveLegacyRetryState,
  shouldDeferLegacyRetrySlice,
  type LegacyRetryBudget,
  type LegacyRetryProgress,
  type LegacyRetryState,
  type RetryStageTimer,
} from './retryAttemptBudget';
import {canProjectDiscordValidation,hasEstablishedValidatedDiscordSelection,hasRetainedLastKnownGoodDiscordInvite,isSameSelectedDiscordCandidate,projectDiscordValidation,reconcileDiscordDiscoveryFromInspection} from './discordProjection';
import { searchYouTubeChannels, searchYouTubeChannelPage, generateCountryQueries, fetchYouTubeChannelEnrichment, fetchYouTubeChannelCountryMetadata, DiscoveredChannelRaw, RetrievalLane } from './youtube';
import { isYouTubeSearchQueryQuarantineFailure } from './youtubeInputQuarantine';
import {buildProviderRequestBaseId,executeAllocatedRetrievalPage,providerSnapshot,YOUTUBE_SEARCH_PROVIDER,type ProviderAllocation} from './providerAwareRetrieval';
import './braveSearch';
import './youtubeInnertubeProvider';
import { calculateCreatorQualityScore, evaluateQueryPerformance, extractVocabularyFromCreator, invokeChannelVocabularyExtraction, isExtractedStandaloneQueryRow, loadExtractedQueryDiscoveryEnabled, replayVocabularyForRetry } from './queryIntelligence';
import { calculateQueryFunnel, countDeferredRawResults, manualSearchContinuationMetrics, type FunnelOutcome, type QueryFunnelMetrics, type QueryObservation } from './queryPerformance';
import { resolveScopeEligibility } from './scopeEligibility';
import { processChannelThroughPipeline, isTerminalState, applyGate1CountryRejectionToExisting, resolveNativeExtractionEligibility, type PipelineExecutionOptions } from './ingestionPipeline';
import { evaluateLowAudienceGate, shouldReclassifyPreservedCompletedChannel } from './lowAudienceGate';
import { applyPublicAboutToCandidate, fetchLiveYouTubeChannelData } from './youtubePublicAbout';
import { countryPolicySnapshotFromRow, shouldBypassPreservationForDiscordEvidence, shouldPreserveExistingChannel, shouldRevalidateConfirmedCountry, terminalScanStatusForConfirmedRediscovery } from './terminalPreservationPolicy';
import { discoveryEvidenceChecksum } from './unifiedAdmission';
import { shouldEnqueueDiscordEvidenceReclassification, validatedDiscordEvidenceInvite } from './discordEvidence';
import { resolveTerminalEnrichmentFailure } from './enrichmentLifecycle';
import { recordEvidenceActionOutcome } from './voiEvidenceController';
import { completeInvestigationStep, failInvestigationStep, heartbeatInvestigationStep, startInvestigationStep } from './investigationWorkflow';
import { ChannelRecord, CountryStatus, DiscoverySource, SearchJob, InspectionStep, DiscordStatus } from '../src/types';
import {
  OfficialYouTubeQuotaFenceError,
  currentOfficialYouTubeQuotaOrigin,
  runWithOfficialYouTubeQuotaOrigin,
} from './officialYouTubeQuotaFence';
import { resolveJobQuotaOrigin } from './quotaOrigin';
import { isProbeQuotaControlError, YouTubeKeyCapUnavailableError } from './quotaKeyCapShadow';
import { isYouTubeQuotaAccountingError } from './youtubeKeyHealth';
import { assertCountryAllowed, ExcludedCountryError, getCountryExclusion, shouldBlockEnrichClaimForCountry } from './countryExclusion';
import { randomUUID } from 'node:crypto';
import { createManualSearchSession, getManualSearchSession, recordManualSearchPage, failManualSearch, cancelManualSearch } from './manualSearchStore';
import { computeEffectivePageBudget, evaluateContinuation, evaluateContinuationV2, planPersistedPageRecovery, resumeModeForProvider, shouldCreateContinuationSegment, type ContinuationDecisionV2, type ContinuationResumeMode } from './continuationPolicy';
import { evaluateAutonomousQueryAuthority, isDemandSignalRecord, isScopePromotedRecord } from './autonomousQueryAuthority';
import { recordQueryArmOutcome } from './queryDiscoveryArms';
import { getDiscoveryScope, resolveAutonomousCountries, resolveDiscoveryTargetQueueDepth, resolveScopePromotionForScope } from './autonomousDiscovery';
import { getAutonomousQueueDepth } from './quotaRolloverReconciliation';
import { INNERTUBE_TOKEN_CURSOR_PREFIX, YOUTUBE_INNERTUBE_PROVIDER, YOUTUBE_INNERTUBE_REWALK_SAFE_PAGES, INNERTUBE_TIMEOUT_CODE } from './youtubeInnertubeProvider';
import { getNextYouTubeQuotaResetAt } from './youtubeQuotaDay';
import {
  evaluateInnertubeQuotaFallback,
  innertubeFallbackCursor,
  quotaFallbackMetadata,
  requiresContinuationHandoff,
} from './quotaFallback';
import { shouldReactivateCommunityRecovery, reactivateCommunityRecovery, projectTerminalCommunityRetryFailure } from './communityRecovery';
import { isProviderDeferredEnrichmentError } from './enrichmentOperationalFailure';
import {
  AUTONOMOUS_CONTINUATION_CANDIDATES_PER_COUNTRY,
  autonomousPageExists,
  countNovelCandidateTermsForPage,
  getAutonomousContinuationState,
  getAutonomousPageMarginalMetrics,
  getAutonomousResultEvidencePriors,
  getAutonomousPageObservation,
  getAutonomousPageSettledGuardMetrics,
  getPageNoveltyMetrics,
  getAutonomousRunMetrics,
  getAutonomousRunSettledYield,
  listAdmissionDeferredPages,
  listPendingAutonomousRuns,
  markAutonomousPageDeferredForAdmission,
  markAutonomousPageDeferredForAdmissionReview,
  recordAutonomousPage,
  updateAutonomousPagePhaseTimings,
  settleAutonomousPageAdmissionDeferral,
} from './autonomousPageStore';
import { recordPassivePage, recordShadowFailure } from './passiveExploration';
import { enqueueTermHarvest, processTermHarvestJob, readCorpusBudgetForUpdate } from './candidateCorpus';
import { selectExplicitTerminologyLanguageContext, type ExplicitTerminologyLanguageContext } from './terminologyLanguageContext';
import {
  CLASSIFICATION_JOB_TYPE,
  buildClassificationJobPayload,
  buildProvisionalClassificationChannel,
  classificationAdmission,
  classificationJobIdempotencyKey,
  classificationDayBucket,
  classificationQueryScopeKey,
  mapClassificationOutcomeToFunnelOutcome,
  resolveClassificationDecouplingConfig,
  resolveDiscoveryWorkerLanePlan,
  resolveEnrichmentWorkerSplit,
  classificationRenderedFallbackMaxWaitMs,
  resolveSearchWorkerCount,
  routeSearchPageChannel,
  type ClassificationBackpressureState,
  type ClassificationJobPayload,
} from './classificationDecoupling';
import { admissionModeFromOverrides, enqueueAdmissionRediscoveryVerification, enqueueAdmissionVerification, getAdmissionMode, hasActiveAdmissionJob, upsertAdmissionCandidate } from './channelAdmission/store';
import { admissionRediscoveryDisposition, type AdmissionMode } from './channelAdmission/types';
import { ADMISSION_VERIFICATION_JOB_TYPE, processAdmissionVerificationJob } from './channelAdmission/worker';
import { startQwenLane, stopQwenLane } from './qwenLane/worker';
import { startGlmLane, stopGlmLane } from './glmLane/worker';
import { glmCascadeOperational, glmEnabled } from './glmLane/policy';
export { stopQwenLane, stopGlmLane };
import { evaluateQueryAdmissionGuard } from './channelAdmission/queryGuard';
import { allRoutesCoolingDown } from './channelAdmission/routeHealth';
export { allRoutesCoolingDown, judgeRoutePoolHealthy } from './channelAdmission/routeHealth';
import { getAdmissionPageOutcomes, getAdmissionRunOutcomes, quarantineQuery, replayAdmissionOutcomesForPage } from './channelAdmission/store';
import { processAiAdjudicationJob, processCandidateScoringJob, SCORING_BATCH_GROUPS } from './candidateScoring';
import { processConceptResolutionJob } from './conceptGraph';
import { processOfflineEvaluationJob } from './offlineEvaluation';
import { getActiveCatalogPin } from './catalogPublication';
import { processStructuredProviderJob } from './persistentResearchPhase5';
import { recordExternalNominations } from './persistentResearchController';
import { processPlaylistInspectionJob } from './playlistAdapterWorker';
import { processFeaturedChannelInspectionJob } from './featuredChannelAdapterWorker';
import { processCountryBoundaryReprocessJob } from './countryBoundaryRecovery';
import { QuotaAllocationExhaustedError } from './quotaCapacity';
import { isGeminiSemanticCooldownActive, isGeminiOrgCooldownActive, isGeminiFreeSemanticCooldownActive } from './providerResilience';
import { peekSemanticCapacityAvailableCached } from './providerCapacityState';
import { configuredGeminiRoutes, geminiRouteOrg } from './evidenceEngine/providers/GeminiSemanticProvider';
import { shouldUseGeminiFreeSemantic, configuredGeminiFreeRoutes, geminiFreeCredentialExhausted } from './evidenceEngine/providers/GeminiFreeSemanticProvider';
import { recordExecutionStage, withExecutionTrace } from './executionTrace';
import { recordNomination } from './candidateAdmission/store';
import {recordAdmissionShadow} from './candidateAdmission/shadowEvaluator';
import { bumpCommunitySaturationDeferral } from './operationsTelemetry';
import { acquisitionEvidenceFromObservations } from './acquisitionFailureClassification';
import { canContinueCommunityInspectionAfterDegradedManualClassification } from './manualRecheckPolicy';
import {COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE, COMMUNITY_ACQUISITION_REQUIRED, COMMUNITY_ACQUISITION_RETRY_PRIORITY, COMMUNITY_RETRY_REASON, FOUND_GAP_RETRYABLE_FAILURE_CLASSES, boundCommunityCachedRawDetails, buildCommunityRetryJobMetadata, communityAcquisitionRetryKey, isAttemptFreeCommunityFailure, isFreshAuthoritativeAboutEvidence, attemptFreeDiscordValidation, communityDeferralCodeForError, communityRetryDirectiveOwnsDurableWork, rawDetailsFromCommunityRetryPayload, retryAtFromUnknown, retryReasonFromError, type CommunityRetryDirective} from './communityRetryPolicy';
export { communityAcquisitionRetryKey } from './communityRetryPolicy';
import { classifyProviderRunOutcome, type ProviderRunOutcome } from './providerCapacityDiagnostics';
import { discordCandidateCompositeRank } from './discordOwnershipSelection';
import { admitDiscordCandidates, buildLegacyDiscordCandidate, canonicalDiscordInviteId, detectDiscordInviteCaseCollisions, discordInviteCodeOf, extractDiscordInviteCodeRaw, inferDiscordOwnership, isUnownedSurfaceDiscordCandidate, mergeDiscordCandidates, type DiscordCandidate } from './discordCandidates';
import { isNonTradingReferenceOrApplicationUrl } from './acquisitionRelevance';
import {
  candidatesFromYouTubeSnapshot,
  collectYouTubeSurfaceSnapshot,
  createYouTubeSurfaceClient,
  isYouTubeSurfaceCanarySelected,
  isYouTubeSurfaceExpansionEligible,
  mergeYouTubeSurfaceCandidates,
} from './youtubeSurfaceCandidates';
import { processPendingStagedCandidates } from './candidateStaging';
import { normalizeCommunityWorkUrl } from './communityAcquisitionWorkLedger';
import {
  claimCommunityWorkSlice,
  communityWorkSummary,
  completeCommunityWorkSlice,
  hasCommunityWorkRows,
  materializeCommunityWorkForChannel,
  promoteDueCommunityWorkForChannel,
  releaseCommunityWorkSlice,
  resolveSkippedCommunityParkReasons,
  retireTerminalChannelCommunityWork,
  retireUnusableCommunityWork,
} from './communityAcquisitionWorkStore';
import { bloodTierConfigFromEnv, isBloodTierCoolingDown } from './bloodTier';
import { isMoliTierCoolingDown, moliTierConfigFromEnv } from './browserCommunityFallback';
import { isLightpandaTierCoolingDown, lightpandaTierConfigFromEnv } from './lightpandaTier';
import { localChromiumFallbackEnabled, remoteBrowserTierConfigFromEnv } from './remoteBrowserTier';

const WORKER_ID = `worker_${process.pid}`;

/**
 * Continuation-first scheduling priority. Deferred page continuations are
 * already-admitted work for a country that earned a slot; they must be
 * claimed before a brand-new query for another country. Job claiming orders
 * by priority DESC, so the continuation priority is strictly higher than the
 * new-query priority (20, see addSearchJob) while staying below operator
 * manual searches (100).
 */
export const AUTONOMOUS_NEW_QUERY_JOB_PRIORITY = 20;
export const AUTONOMOUS_CONTINUATION_JOB_PRIORITY = 25;

/**
 * Pushes a new search query job to the Search Jobs Queue.
 */
export interface JobProvenance { actorId: string; requestId?: string }
export async function addSearchJob(query: string, country: string, source: DiscoverySource, provenance: JobProvenance = {actorId:'system:scheduler'}, queryId?: number): Promise<SearchJob> {
  await assertCountryAllowed(country, `queue:${source}`);
  const catalogPin=await getActiveCatalogPin(country);
  await recordExecutionStage('JOB_CREATION','REACHED',{type:'SEARCH_YOUTUBE',source},provenance.requestId);
  const job = await enqueueJob(
    'SEARCH_YOUTUBE',
    { query, country, source, provenance, catalogPin, traceId:provenance.requestId, queryId },
    {
      idempotencyKey: `search:${source}:${country.toLowerCase()}:${query.toLowerCase()}`,
      priority: source === 'manual_search' ? 100 : AUTONOMOUS_NEW_QUERY_JOB_PRIORITY
    }
  );
  await recordExecutionStage('QUEUE_PERSISTENCE','REACHED',{jobId:job.id,type:'SEARCH_YOUTUBE',source},provenance.requestId);
  return {
    id: job.id,
    query,
    country,
    source,
    status: job.status === 'PROCESSING' ? 'PROCESSING' : job.status === 'COMPLETED' ? 'COMPLETED' : job.status === 'FAILED' ? 'FAILED' : 'PENDING',
    attempts: job.attempts,
    createdAt: job.created_at
  };
}

/**
 * Enqueues a manual search query and expands it using the country vocabulary engine.
 */
export async function addManualCountrySearch(userQuery: string, countryName: string): Promise<{ baseJob: SearchJob; expandedQueries: string[] }> {
  await assertCountryAllowed(countryName, 'manual_search_queue_expansion');
  const baseJob = await addSearchJob(userQuery, countryName, 'manual_search');

  const expandedQueries: string[] = [userQuery];
  const vocabs = await getCountryVocabularies();
  const vocab = vocabs.find(v => v.country.toLowerCase() === countryName.toLowerCase());

  if (vocab) {
    const nativeTerms = vocab.native_trading_terminology || [];
    const formats = vocab.common_content_format_names || [];

    if (nativeTerms.length > 0) {
      const q1 = `${userQuery} ${nativeTerms[0]}`;
      await addSearchJob(q1, countryName, 'manual_search');
      expandedQueries.push(q1);
    }
    if (formats.length > 0) {
      const q2 = `${userQuery} ${formats[0]}`;
      await addSearchJob(q2, countryName, 'manual_search');
      expandedQueries.push(q2);
    }
  }

  return { baseJob, expandedQueries };
}

export function preferredLanguageFromQueryMetadata(metadata: Record<string, unknown>): string | undefined {
  return [metadata.preferredLanguage, metadata.language, metadata.locale, metadata.dominantLocale]
    .find(value => typeof value === 'string' && value.trim().length > 0) as string | undefined;
}

/**
 * InnerTube run-outcome resolution from ledger counts plus observed results.
 * Success-event emission is best-effort (a dropped DB write resolves to a
 * no-op), so the ledger can show zero successes for a run that actually
 * returned results. A provider that returned valid results necessarily
 * responded successfully: in exactly that case (rawResults > 0 with zero
 * ledger successes and a failure outcome) the derived outcome is repaired to
 * SUCCESS_NON_EMPTY. Everything else is untouched — ledger counts stay
 * exact (nothing fabricated), genuine failures with no results keep their
 * failure outcome, and consistent ledgers flow through the shared
 * classifier unchanged.
 */
export function resolveInnertubeRunOutcome(input: {
  rawResults: number;
  providerRequestsAttempted: number;
  providerRequestsSucceeded: number;
  providerRequestsFailed: number;
  providerRateLimited: number;
}): ProviderRunOutcome {
  const outcome = classifyProviderRunOutcome({
    rawResults: input.rawResults,
    providerRequestsAttempted: input.providerRequestsAttempted,
    providerRequestsSucceeded: input.providerRequestsSucceeded,
    providerRequestsFailed: input.providerRequestsFailed,
    providerRateLimited: input.providerRateLimited,
  });
  if (
    input.rawResults > 0 &&
    input.providerRequestsSucceeded === 0 &&
    (outcome === 'FAILED_PROVIDER_RESPONSE' || outcome === 'FAILED_ALL_PROVIDERS')
  ) {
    return 'SUCCESS_NON_EMPTY';
  }
  return outcome;
}

/**
 * Pure ENRICH_CHANNEL claim gate over the active semantic route's cooldown.
 * Free-Gemini-selected claims pause while the free-Gemini cooldown is active,
 * and paid-Gemini claims pause while both paid Gemini and any healthy
 * free-Gemini fallback are unavailable.
 */
export function enrichChannelClaimableDuringCooldown(input: {
  geminiFreeSelected?: boolean;
  geminiCooldownActive: boolean;
  geminiFreeCooldownActive?: boolean;
  freeTierFallbackHealthy?: boolean;
}): boolean {
  if (input.geminiFreeSelected) return !(input.geminiFreeCooldownActive ?? false);
  return !input.geminiCooldownActive || Boolean(input.freeTierFallbackHealthy);
}

/** Bounded probe cadence while every semantic route is cooling. The probe
 * exists so stage-1/2 evidence acquisition can persist its YouTube payload and
 * the next attempt can skip the provider fetch. It is not a general claim
 * throttle and does not bypass the queue pause. */
export const SEMANTIC_COOLDOWN_ENRICH_PROBE_INTERVAL_MS = 15_000;
export function semanticCooldownProbeAllowed(lastProbeAt: number, now = Date.now(), intervalMs = SEMANTIC_COOLDOWN_ENRICH_PROBE_INTERVAL_MS): boolean {
  return lastProbeAt <= 0 || now - lastProbeAt >= Math.max(1_000, intervalMs);
}

/** True only for the pre-migration semantic-admission schema. */
function isMissingAdmissionSchemaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const namesAdmissionRelation = /semantic_admission_(candidates|decisions|sightings|model_calls)/i.test(message);
  const missingRelation = /relation ["']?[^"']*["']? does not exist/i.test(message);
  return namesAdmissionRelation && ((error as { code?: unknown })?.code === '42P01' || missingRelation);
}

/**
 * Page-scoped admission replay is an accounting repair, not a retrieval
 * dependency. The pre-admission schema must behave exactly as before; any
 * other failure is real and must reach the worker retry path.
 */
async function replayPageAdmissionOutcomesSafe(queryRunId: string, pageNumber: number, strict = false): Promise<void> {
  try {
    await replayAdmissionOutcomesForPage({ queryRunId, pageNumber });
  } catch (error) {
    if (isMissingAdmissionSchemaError(error)) return;
    if (strict) throw error;
    // Before the page observation is durable, a replay failure must not turn
    // into a provider re-fetch. The post-observation replay and recovery path
    // both retry the repair strictly.
    console.warn(JSON.stringify({
      event: 'admission_sighting_replay_failed',
      queryRunId,
      pageNumber,
      error: error instanceof Error ? error.message : String(error),
      timestamp: new Date().toISOString(),
    }));
  }
}

/**
 * Maps a worker execution marker to the coverage-borrow bypass flag. Only an
 * explicit retry-owned reacquisition marker bypasses borrowed coverage; every
 * other path (absent marker, false flag) borrows normally. Strict equality
 * keeps unknown marker shapes fail-safe toward borrowing.
 */
export function resolveBorrowBypassForInspectionMarker(marker?: { isRetryOwnedReacquire?: boolean }): boolean {
  return marker?.isRetryOwnedReacquire === true;
}

/**
 * Choke-point orchestration for global canonical Discord discard. Crash-safe
 * ordering per call: persist provisional rows (idempotent upsert), claim all
 * codes, delete losers. Deletion is execution-scoped by exact candidate id AND
 * a DB-clock watermark captured before persisting, so pre-existing rows for the
 * same channel are never collateral. Dependencies are injectable so invocation
 * order, payloads, and admission outcomes are unit-testable without a database;
 * production passes the real persist/claim/delete implementations.
 */
export interface DiscordChokeDeps {
  persist(channelId: string, candidates: DiscordAttemptCandidate[]): Promise<void>;
  claim(items: Array<{ code: string; sourceSurface?: string | null; sourceUrl?: string | null }>, channelId: string): Promise<DiscordInviteClaim[]>;
  removeLosers(channelId: string, codes: string[], candidateIds: string[], onlyNewerThan: string): Promise<number>;
  /** Execution clock seam (E10). Production reads the DB statement clock so
   * the deletion watermark shares the clock that wrote `discovered_at`. */
  executionNow(): Promise<string>;
}
/** Keep the provenance protections that still matter: viewer comments and
 * curated playlist items are not creator-controlled, and a static candidate
 * whose only website provenance is an obvious docs/wiki/app-store host is not a
 * trading community source. Ownership is a ranking/attribution signal, not a
 * blanket admission requirement: legitimate creator, affiliate, broker,
 * prop-firm and partner websites proceed to Discord relevance validation. */
function isReferenceOnlyStaticCandidate(candidate: DiscordCandidate): boolean {
  const observations = candidate.observations?.length
    ? candidate.observations
    : [{ sourceSurface: candidate.sourceSurface, sourceUrl: candidate.sourceUrl }];
  const controlledSurfaces = new Set(['YOUTUBE_ABOUT', 'CHANNEL_EXTERNAL_LINKS', 'PINNED_COMMENT', 'RECENT_VIDEO_DESCRIPTIONS']);
  if (observations.some(observation => controlledSurfaces.has(observation.sourceSurface))) return false;
  if (candidate.ownershipStatus === 'CREATOR_OWNED') return false;
  const unownedSurfaces = new Set(['YOUTUBE_COMMENTS', 'YOUTUBE_PLAYLIST_ITEMS']);
  const provenance = observations.filter(observation => !unownedSurfaces.has(observation.sourceSurface));
  if (!provenance.length) return true;
  const websites = provenance.filter(observation => observation.sourceSurface === 'CREATOR_WEBSITES');
  if (!websites.length || websites.length !== provenance.length) return false;
  // Missing URL provenance cannot be classified as a legitimate website.
  if (websites.some(observation => !observation.sourceUrl)) return true;
  return websites.every(observation => isNonTradingReferenceOrApplicationUrl(observation.sourceUrl!));
}

export async function admitInspectionDiscordCandidates(
  structuredCandidates: DiscordCandidate[],
  foundInvite: string | null | undefined,
  channelId: string,
  deps: DiscordChokeDeps = {
    persist: (targetChannelId, candidates) => persistDiscordCandidates(targetChannelId, candidates),
    claim: (items, targetChannelId) => claimDiscordInvites(items, targetChannelId),
    removeLosers: (targetChannelId, codes, candidateIds, onlyNewerThan) => deleteDiscordCandidates(targetChannelId, codes, candidateIds, onlyNewerThan),
    executionNow: () => getDbStatementNow(),
  },
): Promise<{ candidates: DiscordCandidate[]; discoveredInvite: string | null; discardedCount: number; discardedOwnerChannelIds: string[]; deferredCandidateIds: string[] }> {
  // Viewer comments and curated playlist-item text are not creator-controlled.
  // Keep them out of the global claim path until a creator-owned surface
  // corroborates the same code; otherwise a viewer can permanently claim
  // another creator's invite before ownership is known.
  const deferredCandidates = structuredCandidates.filter(candidate =>
    isUnownedSurfaceDiscordCandidate(candidate) || isReferenceOnlyStaticCandidate(candidate));
  const deferredIds = new Set(deferredCandidates.map(candidate => candidate.candidateId));
  const claimableCandidates = structuredCandidates.filter(candidate => !deferredIds.has(candidate.candidateId));
  const foundCode = discordInviteCodeOf(foundInvite);
  const foundIsUnownedOnly = !!foundCode
    && deferredCandidates.some(candidate => discordInviteCodeOf(candidate.nativeInviteCode) === foundCode)
    && !claimableCandidates.some(candidate => discordInviteCodeOf(candidate.nativeInviteCode) === foundCode);
  const effectiveFoundInvite = foundIsUnownedOnly ? null : foundInvite;
  if (deferredCandidates.length) {
    console.info(JSON.stringify({
      event: 'discord_unowned_surface_candidates_deferred',
      channelId,
      count: deferredCandidates.length,
      codes: deferredCandidates.map(candidate => candidate.nativeInviteCode).filter(Boolean),
      timestamp: new Date().toISOString(),
    }));
  }
  const toPersist = (list: DiscordCandidate[]) => list.map(candidate => ({
    candidateId: candidate.candidateId,
    rawLocator: candidate.rawLocator,
    locatorType: candidate.locatorType,
    resolvedLocator: candidate.normalizedLocator,
    sourceSurface: candidate.sourceSurface,
    sourceUrl: candidate.sourceUrl,
    observations: candidate.observations,
  }));
  // Provisional watermark: loser cleanup only removes rows created by this
  // execution (discovered_at at/after the DB statement clock read below).
  // DB-side time keeps the window consistent with persisted discovered_at.
  const provisionalSince = await deps.executionNow();
  const preLegacy = !claimableCandidates.length && effectiveFoundInvite
    ? buildLegacyDiscordCandidate(effectiveFoundInvite, discordInviteCodeOf(effectiveFoundInvite))
    : null;
  const provisional = [...claimableCandidates, ...(preLegacy ? [preLegacy] : [])];
  if (provisional.length) await deps.persist(channelId, toPersist(provisional));
  const provisionalIdsForCode = (want: Set<string>) => [...new Set(provisional
    .filter(candidate => { const code = discordInviteCodeOf(candidate.nativeInviteCode); return !!code && want.has(code); })
    .map(candidate => candidate.candidateId)
    .filter(Boolean))];
  const claimSources = new Map<string, {
    surface: string | null;
    url: string | null;
    sources: Array<{ sourceSurface: string | null; sourceUrl: string | null }>;
  }>();
  for (const candidate of provisional) {
    const code = discordInviteCodeOf(candidate.nativeInviteCode);
    if (!code) continue;
    const observations = candidate.observations?.length
      ? candidate.observations
      : [{ sourceSurface: candidate.sourceSurface, sourceUrl: candidate.sourceUrl }];
    const sources = observations.map(observation => ({
      sourceSurface: observation.sourceSurface || null,
      sourceUrl: observation.sourceUrl || null,
    }));
    const existing = claimSources.get(code);
    if (!existing) {
      claimSources.set(code, {
        surface: candidate.sourceSurface || null,
        url: candidate.sourceUrl || null,
        sources,
      });
      continue;
    }
    const keys = new Set(existing.sources.map(source => `${source.sourceSurface || ''}\u0000${source.sourceUrl || ''}`));
    for (const source of sources) {
      const key = `${source.sourceSurface || ''}\u0000${source.sourceUrl || ''}`;
      if (!keys.has(key)) {
        keys.add(key);
        existing.sources.push(source);
      }
    }
  }
  const inviteClaims = await deps.claim([...claimSources.entries()].map(([code, src]) => ({
    code,
    sourceSurface: src.surface,
    sourceUrl: src.url,
    sources: src.sources,
  })), channelId);
  // Provenance only: owner ids of codes this inspection found but could not
  // claim. The code itself is deliberately not persisted on the affected
  // channel (no invite assignment, no candidate row).
  const discardedOwnerChannelIds = inviteClaims
    .filter(claim => !claim.admitted && claim.firstChannelId && claim.firstChannelId !== channelId)
    .map(claim => String(claim.firstChannelId));
  let admittedCodes = new Set(inviteClaims.filter(claim => claim.admitted).map(claim => claim.code));
  let admission = admitDiscordCandidates(claimableCandidates, effectiveFoundInvite, admittedCodes);
  // A trail-level foundInvite naming a code outside the structured set is
  // claimed only when nothing was admitted: claiming it unconditionally
  // would park codes that are never processed, blackholing later channels.
  if (!admission.candidates.length && foundCode && !claimSources.has(foundCode)) {
    // Persist-before-claim (crash-safe ordering) also applies here: the
    // legacy row must exist before its code can be claimed.
    const legacyFallback = buildLegacyDiscordCandidate(effectiveFoundInvite, foundCode);
    if (legacyFallback) {
      await deps.persist(channelId, toPersist([legacyFallback]));
      const [legacyClaim] = await deps.claim([{ code: foundCode, sourceSurface: null, sourceUrl: null }], channelId);
      if (legacyClaim.admitted) {
        admittedCodes = new Set([...admittedCodes, foundCode]);
        admission = admitDiscordCandidates(claimableCandidates, effectiveFoundInvite, admittedCodes);
      } else {
        if (legacyClaim.firstChannelId && legacyClaim.firstChannelId !== channelId) discardedOwnerChannelIds.push(String(legacyClaim.firstChannelId));
        await deps.removeLosers(channelId, [foundCode], [legacyFallback.candidateId], provisionalSince);
      }
    }
  }
  const loserCodes = [...claimSources.keys()].filter(code => !admittedCodes.has(code));
  if (loserCodes.length) await deps.removeLosers(channelId, loserCodes, provisionalIdsForCode(new Set(loserCodes)), provisionalSince);
  return { candidates: admission.candidates, discoveredInvite: admission.discoveredInvite, discardedCount: admission.discardedCount, discardedOwnerChannelIds: [...new Set(discardedOwnerChannelIds)], deferredCandidateIds: deferredCandidates.map(candidate => candidate.candidateId).filter(Boolean) };
}
/**
 * Duplicate-owner provenance projection (E8/E9 follow-up). A fresh duplicate
 * claim always replaces the saved owner id. When no duplicate was observed,
 * only complete, fresh website/social coverage can prove the prior duplicate
 * disappeared. Absence needs aggregate completeness, not one successful seed:
 *  - cache-only borrows are never proof (they return no candidates);
 *  - any failed, partial, or unprocessed seed leaves the prior owner intact
 *    because that seed could still contain the duplicate;
 *  - the owner clears only when every relevant observation is a fresh
 *    processed negative or a FOUND row from this execution.
 * A single FOUND alongside a failed seed therefore preserves provenance.
 * Pure and unit-tested.
 */
export function nextDiscordDuplicateOwnerChannelId(input: {
  discardedOwnerChannelIds: string[];
  previousOwnerChannelId?: string | null;
  observations: Array<{
    surface?: string;
    outcome?: string;
    telemetry?: { pagesInspected?: number; requestsStarted?: number; redirectsFollowed?: number };
    sharedEvidenceFrom?: string;
    siteCacheHit?: unknown;
  }>;
}): string | null {
  const replacement = input.discardedOwnerChannelIds.find(Boolean);
  if (replacement) return replacement;
  const relevant = (input.observations || []).filter(observation =>
    observation && (observation.surface === 'CREATOR_WEBSITES' || observation.surface === 'SOCIAL_PROFILES'));
  if (!relevant.length) return input.previousOwnerChannelId || null;
  const completeAbsenceEvidence = relevant.every(observation => {
    if (observation.siteCacheHit === true) return false;
    if (observation.outcome === 'FOUND') return true;
    return observation.outcome === 'INSPECTED_NO_MATCH'
      && hasProcessedAcquisitionEvidence(observation as Parameters<typeof hasProcessedAcquisitionEvidence>[0]);
  });
  return completeAbsenceEvidence ? null : (input.previousOwnerChannelId || null);
}
/**
 * Orphan drain (E6). Candidates persisted by an execution that never reached
 * validation (crash window between persist and claim) sit as
 * candidate_status='DISCOVERED'/validation_status='NOT_STARTED' forever unless
 * the exact code is rediscovered. The next inspection of the owning channel
 * re-admits them through the same global claim: codes still available (or
 * already owned by this channel) join the normal validation set; codes owned
 * by another channel are residue and are removed by exact candidate id.
 */
export async function drainOrphanDiscordCandidates(
  channelId: string,
  deps: Pick<DiscordChokeDeps, 'claim'> & {
    list(channelId: string, limit?: number, offset?: number): Promise<OrphanDiscordCandidateRow[]>;
    removeOrphans(channelId: string, candidateIds: string[]): Promise<number>;
  } = {
    claim: (items, targetChannelId) => claimDiscordInvites(items, targetChannelId),
    list: (targetChannelId, limit, offset) => listOrphanDiscordCandidates(targetChannelId, limit, offset),
    removeOrphans: (targetChannelId, candidateIds) => deleteOrphanDiscordCandidates(targetChannelId, candidateIds),
  },
  limit = 5,
  ownership: { creatorName?: string; creatorWebsiteHosts?: string[] } = {},
): Promise<{ candidates: DiscordCandidate[]; removed: number; discardedOwnerChannelIds: string[] }> {
  // Deferred rows are intentionally kept for later evidence, but they must not
  // monopolize the oldest-N window forever. Scan bounded pages past them so a
  // claimable invite saved after a crash still reaches validation.
  const scanLimit = Math.min(100, Math.max(limit, 25));
  const maxScanRows = 100;
  const rows: OrphanDiscordCandidateRow[] = [];
  const seenCandidateIds = new Set<string>();
  for (let offset = 0; offset < maxScanRows; offset += scanLimit) {
    const batch = await deps.list(channelId, scanLimit, offset);
    if (!batch.length) break;
    let fresh = 0;
    for (const row of batch) {
      if (seenCandidateIds.has(row.candidateId)) continue;
      seenCandidateIds.add(row.candidateId);
      rows.push(row);
      fresh++;
    }
    // Stop on a short page, a non-advancing injected source, or the cap.
    if (batch.length < scanLimit || fresh === 0 || rows.length >= maxScanRows) break;
  }
  if (!rows.length) return { candidates: [], removed: 0, discardedOwnerChannelIds: [] };
  // Recover each persisted orphan with its original provenance and ownership
  // before claiming. Old rows written before the ownership guard must not be
  // re-admitted merely because they were persisted once.
  const recovered = rows.map(row => {
    const persistedObservations = Array.isArray(row.observations)
      ? row.observations.filter((observation): observation is NonNullable<DiscordCandidate['observations']>[number] =>
        Boolean(observation) && typeof observation === 'object')
      : [];
    const observationSurface = persistedObservations.find(observation => observation.sourceSurface)?.sourceSurface;
    const observationUrl = persistedObservations.find(observation => observation.sourceUrl)?.sourceUrl;
    // Never invent channel-controlled provenance for an old row. Rows with no
    // recorded surface stay unprovenanced and are deferred rather than claimed.
    const sourceSurface = (row.sourceSurface as DiscordCandidate['sourceSurface'] | null)
      || observationSurface
      || null;
    const sourceUrl = row.sourceUrl || observationUrl || undefined;
    const code = discordInviteCodeOf(row.canonicalCode || row.normalizedLocator);
    const nativeInviteCode = extractDiscordInviteCodeRaw(row.rawLocator)
      || extractDiscordInviteCodeRaw(row.normalizedLocator)
      || code
      || '';
    const candidate: DiscordCandidate = {
      candidateId: row.candidateId,
      canonicalInviteId: code ? canonicalDiscordInviteId(code) : undefined,
      locatorType: (row.locatorType as DiscordCandidate['locatorType']) || 'NATIVE_INVITE',
      sourceSurface: sourceSurface || 'CREATOR_WEBSITES',
      rawLocator: row.rawLocator || row.normalizedLocator,
      normalizedLocator: row.normalizedLocator,
      nativeInviteCode,
      sourceUrl,
      extractionConfidence: 'EXPLICIT',
      observations: persistedObservations,
    };
    return {
      row,
      code,
      sourceSurface,
      sourceUrl: sourceUrl || null,
      hasProvenance: Boolean(sourceSurface),
      candidate: { ...candidate, ...inferDiscordOwnership(candidate, ownership) },
    };
  });
  // Orphans are deferred (left in place for a later inspection) only when
  // their provenance is missing or their only evidence is an unowned viewer
  // surface / obvious reference host.
  const skipped = recovered.filter(item =>
    !item.hasProvenance || (item.code && (isUnownedSurfaceDiscordCandidate(item.candidate) || isReferenceOnlyStaticCandidate(item.candidate))));
  const skippedIds = new Set(skipped.map(item => item.candidate.candidateId).filter(Boolean));
  const sources = new Map<string, { surface: string | null; url: string | null }>();
  const activeIds = new Set<string>();
  for (const item of recovered) {
    if (!item.code || skippedIds.has(item.candidate.candidateId)) continue;
    // Keep the scan window large enough to page past deferred rows, but never
    // expand the registry batch beyond the caller's limit. Count unique codes,
    // not rows: duplicate-code orphans must not crowd out distinct invites.
    if (!sources.has(item.code)) {
      if (sources.size >= Math.max(1, limit)) break;
      sources.set(item.code, { surface: item.sourceSurface, url: item.sourceUrl });
    }
    activeIds.add(item.candidate.candidateId);
  }
  // Deferred rows never touch the registry (and an empty claim would still be
  // an unnecessary write-path round trip). No-code rows still flow through the
  // loser cleanup below instead of being stranded.
  const claims = sources.size
    ? await deps.claim([...sources.entries()].map(([code, src]) => ({ code, sourceSurface: src.surface, sourceUrl: src.url })), channelId)
    : [];
  const admitted = new Set(claims.filter(claim => claim.admitted).map(claim => claim.code));
  // A discarded orphan is still positive evidence that the channel publishes
  // this invite, so retain the foreign owner for dashboard provenance even
  // though the code and candidate row are deleted below.
  const foreignOwnerByCode = new Map<string, string>();
  for (const claim of claims) {
    if (!claim.admitted && claim.firstChannelId && claim.firstChannelId !== channelId) {
      foreignOwnerByCode.set(claim.code, claim.firstChannelId);
    }
  }
  const discardedOwnerChannelIds = new Set<string>();
  const loserIds: string[] = [];
  const candidates: DiscordCandidate[] = [];
  const returnedCodes = new Set<string>();
  for (const item of recovered) {
    const { code, candidate } = item;
    if (skippedIds.has(candidate.candidateId)) continue;
    if (!code) {
      if (candidate.candidateId) loserIds.push(candidate.candidateId);
      continue;
    }
    // Rows beyond this pass's bounded batch stay in place for the next drain.
    if (!activeIds.has(candidate.candidateId)) continue;
    if (!admitted.has(code)) {
      const owner = foreignOwnerByCode.get(code);
      if (owner) discardedOwnerChannelIds.add(owner);
      if (candidate.candidateId) loserIds.push(candidate.candidateId);
      continue;
    }
    // One validation candidate per canonical code; a duplicate-code orphan is
    // redundant residue once the code has been admitted for this channel.
    if (returnedCodes.has(code)) {
      if (candidate.candidateId) loserIds.push(candidate.candidateId);
      continue;
    }
    returnedCodes.add(code);
    candidates.push(candidate);
  }
  const removed = loserIds.length ? await deps.removeOrphans(channelId, loserIds) : 0;
  return { candidates, removed, discardedOwnerChannelIds: [...discardedOwnerChannelIds] };
}
/**
 * Pure SEARCH worker wall-time split (observability only): quota-wait vs
 * retrieval vs per-channel processing vs total worker time. Persisted in
 * query-run performance_details; never affects scoring or behavior.
 */
export type SearchPhaseTimingsMs = {
  nominationMs: number;
  nominationLookupMs: number;
  nominationStage1Ms: number;
  nominationSettingMs: number;
  nominationWriteMs: number;
  routingMs: number;
  channelPrefetchMs: number;
  channelLookupMs: number;
  admissionModeMs: number;
  admissionPersistMs: number;
  admissionEnqueueMs: number;
  backpressureMs: number;
  inlineProcessingMs: number;
  channelLoopOtherMs: number;
  sightingsPersistMs: number;
  pageInputsMs: number;
  pagePersistMs: number;
  finalizeMs: number;
  workerOtherMs: number;
};

export type SearchLatencyBreakdownMs = {
  workerTotalMs: number;
  quotaWaitMs: number;
  retrievalMs: number;
  channelProcessingMs: number;
  phases?: Record<string, number>;
};

export function createSearchPhaseTimingsMs(): SearchPhaseTimingsMs {
  return {
    nominationMs: 0,
    nominationLookupMs: 0,
    nominationStage1Ms: 0,
    nominationSettingMs: 0,
    nominationWriteMs: 0,
    routingMs: 0,
    channelPrefetchMs: 0,
    channelLookupMs: 0,
    admissionModeMs: 0,
    admissionPersistMs: 0,
    admissionEnqueueMs: 0,
    backpressureMs: 0,
    inlineProcessingMs: 0,
    channelLoopOtherMs: 0,
    sightingsPersistMs: 0,
    pageInputsMs: 0,
    pagePersistMs: 0,
    finalizeMs: 0,
    workerOtherMs: 0,
  };
}

/**
 * Fill the two residual buckets after the main spans are known. Residuals are
 * clamped at zero because Date.now() sampling can overlap by a millisecond at
 * phase boundaries.
 */
export function completeSearchPhaseTimingsMs(
  phases: Record<string, number>,
  breakdown: { workerTotalMs: number; quotaWaitMs: number; retrievalMs: number; channelProcessingMs: number },
): SearchPhaseTimingsMs {
  const base = createSearchPhaseTimingsMs();
  for (const key of Object.keys(base) as Array<keyof SearchPhaseTimingsMs>) {
    const value = Number(phases[key]);
    if (Number.isFinite(value)) base[key] = Math.max(0, Math.round(value));
  }
  const knownPostLoopMs = base.sightingsPersistMs + base.pageInputsMs + base.pagePersistMs + base.finalizeMs;
  return {
    ...base,
    channelLoopOtherMs: Math.max(0, Math.round(breakdown.channelProcessingMs - base.nominationMs - base.routingMs - base.channelPrefetchMs)),
    workerOtherMs: Math.max(0, Math.round(
      breakdown.workerTotalMs
      - breakdown.quotaWaitMs
      - breakdown.retrievalMs
      - breakdown.channelProcessingMs
      - knownPostLoopMs,
    )),
  };
}

export function buildSearchLatencyBreakdownMs(searchWorkerStartMs: number, searchQuotaWaitMs: number, searchRetrievalGrossMs: number, searchTopUpWaitMs: number, channelLoopStartMs: number, channelLoopEndMs: number, nowMs = Date.now(), phases?: Record<string, number>): SearchLatencyBreakdownMs {
  return {
    workerTotalMs: nowMs - searchWorkerStartMs,
    quotaWaitMs: searchQuotaWaitMs + searchTopUpWaitMs,
    retrievalMs: Math.max(0, searchRetrievalGrossMs - searchTopUpWaitMs),
    channelProcessingMs: channelLoopEndMs - channelLoopStartMs,
    ...(phases ? { phases } : {}),
  };
}

interface AutonomousRunFinalizationArgs {
  job: { id: string; payload: any };
  workerId: string;
  queryRunId: string;
  queryId?: number;
  query: string;
  country: string;
  pageNumber: number;
  retrievalLane: RetrievalLane;
  searchOrdering: import('./searchOrdering').SearchOrdering;
  retrievalConfigKey?: string | null;
  pageMetrics: QueryFunnelMetrics;
  allocatedProvider: ProviderAllocation;
  providerCostUsd: number;
  searchWorkerStartMs: number;
  searchQuotaWaitMs: number;
  searchRetrievalGrossMs: number;
  searchTopUpWaitMs: number;
  channelLoopStartMs: number;
  channelLoopEndMs: number;
  trial?: { trialId?: string } | null;
  nextPageToken: string | null;
  createContinuation: boolean;
  continuationExplorationPagesRemaining: number;
  continuationResumeMode: ContinuationResumeMode;
  queryHold?: import('./queryResultConsistency').QueryResultConsistencyDecision | null;
  /**
   * Official pages actually charged when a quota-denied page hands off to
   * InnerTube. Absent on ordinary finalization (current page was retrieved).
   */
  quotaChargedPages?: number;
  /** Provider override for the continuation handoff (quota fallback). */
  childProviderOverride?: ProviderAllocation;
  childMetadataPatch?: Record<string, unknown>;
  /** Observability only: per-phase wall-time breakdown captured by the worker/page. */
  phaseTimingsMs?: Record<string, number> | null;
}

/**
 * Complete one autonomous search run from its persisted pages. Shared by the
 * normal worker path and the saved-page retry replay so the parent's final
 * counts, provider telemetry, query learning and linked child handoff cannot
 * drift between the two entry points.
 */
async function finalizeAutonomousSearchRun(args: AutonomousRunFinalizationArgs): Promise<void> {
  const finalizeWorkStartedMs = Date.now();
  const finalMetrics = await getAutonomousRunMetrics(args.queryRunId);
  let providerCostUsd = Math.max(0, Number(args.providerCostUsd) || 0);
  let providerRequestsAttempted = 0;
  let providerRequestsSucceeded = 0;
  let providerRequestsFailed = 0;
  let providerRateLimited = 0;
  let providerPagesRetrieved = 0;
  if (args.job.payload.provider?.costDomain === 'BRAVE_SEARCH_API') {
    const providerTotals = await (await getDb()).query(`SELECT provider_cost_usd,provider_requests_attempted,provider_requests_succeeded,provider_requests_failed,provider_rate_limited,provider_pages_retrieved FROM query_runs WHERE id=$1`, [args.queryRunId]);
    const totals = providerTotals.rows[0] || {};
    providerCostUsd = Number(totals.provider_cost_usd || providerCostUsd);
    providerRequestsAttempted = Number(totals.provider_requests_attempted || 0);
    providerRequestsSucceeded = Number(totals.provider_requests_succeeded || 0);
    providerRequestsFailed = Number(totals.provider_requests_failed || 0);
    providerRateLimited = Number(totals.provider_rate_limited || 0);
    providerPagesRetrieved = Number(totals.provider_pages_retrieved || 0);
  }
  let providerRunOutcome: ProviderRunOutcome | undefined;
  if (args.allocatedProvider.providerKey === 'youtube-innertube') {
    const providerCounts = await (await getDb()).query(`SELECT COUNT(*)::int AS attempted, COUNT(*) FILTER (WHERE status='SUCCESS')::int AS succeeded, COUNT(*) FILTER (WHERE status NOT IN ('SUCCESS','RATE_LIMITED'))::int AS failed, COUNT(*) FILTER (WHERE status='RATE_LIMITED')::int AS rate_limited FROM provider_call_events WHERE run_id=$1::text AND provider='youtube-innertube' AND operation='search'`, [args.queryRunId]);
    const counts = providerCounts.rows[0] || {};
    providerRequestsAttempted = Number(counts.attempted || 0);
    providerRequestsSucceeded = Number(counts.succeeded || 0);
    providerRequestsFailed = Number(counts.failed || 0);
    providerRateLimited = Number(counts.rate_limited || 0);
    providerPagesRetrieved = providerRequestsSucceeded;
    providerRunOutcome = resolveInnertubeRunOutcome({
      rawResults: finalMetrics.rawResults,
      providerRequestsAttempted,
      providerRequestsSucceeded,
      providerRequestsFailed,
      providerRateLimited,
    });
  } else if (args.allocatedProvider.providerKey !== 'brave-search') {
    const providerCounts = await (await getDb()).query(`SELECT COUNT(*)::int AS attempted, COUNT(*) FILTER (WHERE status='SUCCESS')::int AS succeeded, COUNT(*) FILTER (WHERE status NOT IN ('SUCCESS','RATE_LIMITED'))::int AS failed, COUNT(*) FILTER (WHERE status='RATE_LIMITED')::int AS rate_limited FROM provider_call_events WHERE run_id=$1::text AND provider='youtube' AND operation='search'`, [args.queryRunId]);
    const counts = providerCounts.rows[0] || {};
    providerRequestsAttempted = Number(counts.attempted || 0);
    providerRequestsSucceeded = Number(counts.succeeded || 0);
    providerRequestsFailed = Number(counts.failed || 0);
    providerRateLimited = Number(counts.rate_limited || 0);
    providerPagesRetrieved = providerRequestsSucceeded;
    providerRunOutcome = classifyProviderRunOutcome({
      rawResults: finalMetrics.rawResults,
      providerRequestsAttempted,
      providerRequestsSucceeded,
      providerRequestsFailed,
      providerRateLimited,
    });
  } else {
    providerRunOutcome = classifyProviderRunOutcome({
      rawResults: finalMetrics.rawResults,
      providerRequestsAttempted,
      providerRequestsSucceeded,
      providerRequestsFailed,
      providerRateLimited,
    });
  }
  const quotaChargedPages = args.quotaChargedPages === undefined ? args.pageNumber : args.quotaChargedPages;
  const quotaConsumed = providerCostUsd > 0 || args.allocatedProvider.costDomain === 'YOUTUBE_INNERTUBE_FREE' ? 0 : quotaChargedPages * 100;
  const queryRecord = args.queryId ? await getQueryById(args.queryId) : null;
  const performance = queryRecord
    ? await evaluateQueryPerformance(queryRecord, finalMetrics, {
      retrievalLane: args.retrievalLane,
      searchOrdering: args.searchOrdering,
      quotaConsumed,
      queryRunId: args.queryRunId,
      persist: false,
      providerRequestsFailed,
      providerRunOutcome,
    })
    : { performanceScore: 0, newCollection: undefined as 'PROVEN' | 'EXPERIMENTAL' | 'REJECTED' | undefined };
  const latencyBreakdownMs = buildSearchLatencyBreakdownMs(
    args.searchWorkerStartMs, args.searchQuotaWaitMs, args.searchRetrievalGrossMs,
    args.searchTopUpWaitMs, args.channelLoopStartMs, args.channelLoopEndMs, Date.now(),
  );
  if (args.phaseTimingsMs) {
    // Include the work this finalizer has done up to the point the breakdown
    // is persisted, so finalizeMs is real rather than always zero.
    args.phaseTimingsMs.finalizeMs = Math.max(0, Number(args.phaseTimingsMs.finalizeMs) || 0)
      + Math.max(0, Date.now() - finalizeWorkStartedMs);
    latencyBreakdownMs.phases = completeSearchPhaseTimingsMs(args.phaseTimingsMs, latencyBreakdownMs);
  }
  if (args.createContinuation && args.nextPageToken) {
    // The child is a new run: it computes and persists its own fair-share
    // quota budget on its first page. Passing the parent's full budget here
    // would let the segment spend the same fair-share allocation twice.
    const segment = await createContinuationRunSegment({
      parentRunId: args.queryRunId,
      nextPageToken: args.nextPageToken,
      resumeMode: args.continuationResumeMode,
      explorationPagesRemaining: args.continuationExplorationPagesRemaining,
      ...(args.childProviderOverride ? { providerOverride: args.childProviderOverride } : {}),
      ...(args.childMetadataPatch ? { metadataPatch: args.childMetadataPatch } : {}),
    });
    const childJob = await enqueueJob('SEARCH_YOUTUBE', {
      ...args.job.payload,
      ...(args.childProviderOverride ? { provider: args.childProviderOverride } : {}),
      queryRunId: segment.childRunId,
      pageNumber: 1,
      pageToken: args.nextPageToken,
    }, {
      priority: AUTONOMOUS_CONTINUATION_JOB_PRIORITY,
      maxAttempts: 3,
      idempotencyKey: `search-run:${segment.childRunId}:page:1`,
    });
    await setQueryRunJobId(segment.childRunId, childJob.id);
    console.log(JSON.stringify({
      event: args.childProviderOverride
        ? 'autonomous_provider_fallback_continuation'
        : 'autonomous_page_ceiling_continuation',
      parentRunId: args.queryRunId,
      childRunId: segment.childRunId,
      childJobId: childJob.id,
      segment: segment.segment,
      pageNumber: args.pageNumber,
      resumeMode: segment.resumeMode,
      ...(args.childProviderOverride ? { childProvider: args.childProviderOverride.providerKey } : {}),
      timestamp: new Date().toISOString(),
    }));
  }
  await completeQueryRun(args.queryRunId, {
    ...finalMetrics,
    ...(args.queryHold?.hold ? { queryHold: args.queryHold } : {}),
    uniqueChannels: finalMetrics.newChannels,
    qualityChannels: finalMetrics.qualityChannels,
    communitiesDiscovered: finalMetrics.communitiesDiscovered,
    quotaUsed: quotaConsumed,
    providerCostUsd,
    providerRequestsAttempted,
    providerRequestsSucceeded,
    providerRequestsFailed,
    providerRateLimited,
    providerPagesRetrieved,
    providerRunOutcome,
    averageQualityScore: finalMetrics.averageQualityScore,
    performanceScore: performance.performanceScore,
    newCollection: performance.newCollection,
    latencyBreakdownMs,
    // Opt-in trial linkage recorded on the job payload at schedule time.
    // Absent on every legacy run.
    ...(typeof args.trial?.trialId === 'string' && args.trial.trialId ? { trialCompletion: { trialId: args.trial.trialId } } : {}),
  });
  await recordQueryArmOutcome(args.queryRunId).catch(error => {
    console.warn('[Novelty] Query arm outcome persistence failed:', error instanceof Error ? error.message : String(error));
  });
  if (args.queryId) {
    await addQueryExecutionLog({
      query_run_id: args.queryRunId,
      query_id: args.queryId, query: args.query, country: args.country, executed_at: new Date().toISOString(),
      channels_discovered: finalMetrics.distinctResults, unique_new_channels: finalMetrics.newChannels,
      quality_creators_discovered: finalMetrics.qualityChannels, communities_discovered: finalMetrics.communitiesDiscovered,
      cycle_quality_score: performance.performanceScore,
      logs: [`Durable autonomous ${args.retrievalLane} lane run ${args.queryRunId} completed by ${args.workerId} via ${args.allocatedProvider.costDomain === 'YOUTUBE_INNERTUBE_FREE' ? 'YOUTUBE_INNERTUBE_FREE' : 'YOUTUBE_DATA_API'}.`, `Provider outcome: ${providerRunOutcome || 'UNAVAILABLE'}`, `Funnel: ${JSON.stringify(Object.keys(args.pageMetrics || {}).length ? args.pageMetrics : finalMetrics)}`],
    });
  }
  const neighborhoodInfo = await getNeighborhoodForQueryRun(args.queryRunId);
  if (neighborhoodInfo && args.retrievalConfigKey) {
    await recomputeNeighborhoodRetrievalEvidence(neighborhoodInfo.neighborhood_key, args.retrievalConfigKey)
      .catch(err => console.warn('[RetrievalPolicyEvidence] Post-run evidence recomputation error:', err));
  }
}

interface PersistedPageRecoveryArgs {
  job: { id: string; payload: any };
  workerId: string;
  queryRunId: string;
  pageNumber: number;
  query: string;
  country: string;
  queryId?: number;
  retrievalLane: RetrievalLane;
  searchOrdering: import('./searchOrdering').SearchOrdering;
  retrievalConfigKey?: string | null;
}

/**
 * Complete a parent whose safety-ceiling child was already linked. The child
 * owns the remaining cursor and is scheduled as its own run; the parent must
 * still persist its final page counts instead of staying RUNNING forever.
 */
async function finalizeLinkedAutonomousParent(run: {
  runId: string;
  queryId: number;
  query: string;
  country: string;
  pagesCompleted: number;
  nextPageToken: string | null;
  resumeMode: ContinuationResumeMode;
  explorationPagesRemaining: number;
  retrievalLane: string | null;
  searchOrdering: string | null;
  retrievalConfigKey: string | null;
  runMetadata: Record<string, unknown> | null;
  providerAllocationSnapshot: unknown;
}): Promise<void> {
  const observation = run.pagesCompleted > 0
    ? await getAutonomousPageObservation(run.runId, run.pagesCompleted)
    : null;
  const metadata = run.runMetadata || {};
  const trial = metadata.trial && typeof metadata.trial === 'object'
    ? metadata.trial as { trialId?: string }
    : null;
  const allocatedProvider = run.providerAllocationSnapshot
    ? providerSnapshot(run.providerAllocationSnapshot as ProviderAllocation)
    : YOUTUBE_SEARCH_PROVIDER;
  await finalizeAutonomousSearchRun({
    job: { id: '', payload: { provider: run.providerAllocationSnapshot || undefined, trial } },
    workerId: 'autonomous-reconciler',
    queryRunId: run.runId,
    queryId: run.queryId,
    query: run.query,
    country: run.country,
    pageNumber: run.pagesCompleted,
    retrievalLane: (run.retrievalLane || 'VIDEO') as RetrievalLane,
    searchOrdering: (run.searchOrdering || 'RELEVANCE') as import('./searchOrdering').SearchOrdering,
    retrievalConfigKey: run.retrievalConfigKey,
    pageMetrics: observation?.pageMetrics || ({} as QueryFunnelMetrics),
    allocatedProvider,
    providerCostUsd: observation?.providerPageCostUsd || 0,
    searchWorkerStartMs: Date.now() - (observation?.elapsedMs || 0),
    searchQuotaWaitMs: 0,
    searchRetrievalGrossMs: observation?.retrievalMs || 0,
    searchTopUpWaitMs: 0,
    channelLoopStartMs: Date.now() - (observation?.processingMs || 0),
    channelLoopEndMs: Date.now(),
    phaseTimingsMs: observation?.phaseTimingsMs || null,
    trial,
    nextPageToken: run.nextPageToken,
    createContinuation: false,
    continuationExplorationPagesRemaining: run.explorationPagesRemaining,
    continuationResumeMode: run.resumeMode,
  });
}

/**
 * Replay the post-page handoff for a page that is already durable. The retry
 * must never re-execute the provider page, but it must finish the parent or
 * ensure its linked child instead of exiting at the page-exists guard.
 */
async function recoverPersistedAutonomousPage(args: PersistedPageRecoveryArgs): Promise<void> {
  const progress = await getQueryRunProgress(args.queryRunId);
  if (!progress) return;
  const observation = await getAutonomousPageObservation(args.queryRunId, args.pageNumber);
  // Repair the insert-vs-admission race on replay as well: the page may have
  // committed before an admission verdict and then crashed before the worker's
  // post-insert replay ran.
  await replayPageAdmissionOutcomesSafe(args.queryRunId, args.pageNumber, true);
  const [paginationSetting, cdlSetting] = await Promise.all([
    getAppSetting('autonomous_pagination_enabled', 'true'),
    getAppSetting('country_discovery_loop_enabled', 'true'),
  ]);
  const paginationEnabled = paginationSetting === 'true' && cdlSetting === 'true';
  // Never overwrite a status that already owns its outcome. The planner below
  // has the same terminal/deferred guard; the deferral path must respect it too.
  const recoveryOwnsStatus = !['COMPLETE', 'FAILED', 'RESUME_UNAVAILABLE', 'DEFERRED_QUOTA', 'DEFERRED_TIME']
    .includes(String(progress.continuationStatus || ''));
  // A duplicate retry of a page already parked for admission review must not
  // finalize the parent from its provisional should_continue=false decision.
  // Keep it deferred; the orphan sweep owns the settled re-evaluation. When
  // continuation is disabled there is no sweep owner, so finalize instead of
  // stranding the run.
  if (paginationEnabled && recoveryOwnsStatus && observation?.deferredReason === 'ADMISSION') {
    await deferAutonomousRunForAdmissionReview(
      args.queryRunId,
      args.pageNumber,
      'PERSISTED_PAGE_ADMISSION_REVIEW',
    );
    return;
  }
  // Close the crash window between recording the provisional stop and writing
  // the review marker. A provisional stop with a cursor is always re-evaluated
  // by the orphan sweep, whether its admissions are still pending or settled
  // productive while the worker was down. Hard ceilings never use this path.
  if (paginationEnabled
    && recoveryOwnsStatus
    && observation
    && observation.shouldContinue === false
    && observation.nextPageToken
    && !ADMISSION_REVIEW_HARD_STOP_REASONS.has(observation.primaryReason)
    && !ADMISSION_REVIEW_HARD_STOP_REASONS.has(String(observation.stoppingReason || ''))) {
    await deferAutonomousRunForAdmissionReview(
      args.queryRunId,
      args.pageNumber,
      'PERSISTED_PAGE_PROVISIONAL_STOP',
    );
    return;
  }
  const action = planPersistedPageRecovery({
    pageNumber: args.pageNumber,
    pagesCompleted: progress.pagesCompleted,
    continuationStatus: progress.continuationStatus,
    continuedToRunId: progress.continuedToRunId,
    nextPageToken: progress.nextPageToken,
    resumeMode: progress.resumeMode,
    explorationPagesRemaining: progress.explorationPagesRemaining,
    effectiveBindingBound: progress.effectiveBindingBound,
    paginationEnabled,
    observation: observation ? {
      pageNumber: observation.pageNumber,
      nextPageToken: observation.nextPageToken,
      shouldContinue: observation.shouldContinue,
      primaryReason: observation.primaryReason,
      resumeMode: observation.resumeMode,
      continuationDecisionV2: observation.continuationDecisionV2,
    } : null,
  });
  if (action.kind === 'NONE') return;
  if (action.kind === 'DEFER') {
    if (action.reason === 'QUOTA') await deferAutonomousRunForQuota(args.queryRunId, 'PERSISTED_PAGE_RECOVERY');
    else await deferAutonomousRunForTime(args.queryRunId, 'PERSISTED_PAGE_RECOVERY');
    return;
  }
  let nextPageToken = observation?.nextPageToken || progress.nextPageToken;
  let resumeMode: ContinuationResumeMode = progress.resumeMode !== 'NONE' ? progress.resumeMode : (observation?.resumeMode || 'NONE');
  let explorationPagesRemaining = progress.explorationPagesRemaining;
  let createContinuation = false;
  if (action.kind === 'ENSURE_CHILD') {
    const child = await getQueryRunProgress(action.childRunId);
    const childNeedsJob = Boolean(child) && !['COMPLETE', 'FAILED', 'RESUME_UNAVAILABLE', 'DEFERRED_QUOTA', 'DEFERRED_TIME'].includes(child!.continuationStatus);
    const childToken = action.nextPageToken || child?.nextPageToken || null;
    if (childNeedsJob) {
      const childJob = await enqueueJob('SEARCH_YOUTUBE', {
        ...args.job.payload,
        queryRunId: action.childRunId,
        pageNumber: 1,
        pageToken: childToken,
      }, {
        priority: AUTONOMOUS_CONTINUATION_JOB_PRIORITY,
        maxAttempts: 3,
        idempotencyKey: `search-run:${action.childRunId}:page:1`,
      });
      await setQueryRunJobId(action.childRunId, childJob.id);
    }
    nextPageToken = childToken;
    resumeMode = action.resumeMode;
  } else if (action.kind === 'CREATE_CHILD') {
    createContinuation = true;
    nextPageToken = action.nextPageToken;
    resumeMode = action.resumeMode;
    explorationPagesRemaining = action.explorationPagesRemaining;
  }
  await finalizeAutonomousSearchRun({
    job: args.job,
    workerId: args.workerId,
    queryRunId: args.queryRunId,
    queryId: args.queryId,
    query: args.query,
    country: args.country,
    pageNumber: args.pageNumber,
    retrievalLane: args.retrievalLane,
    searchOrdering: args.searchOrdering,
    retrievalConfigKey: args.retrievalConfigKey,
    pageMetrics: observation?.pageMetrics || ({} as QueryFunnelMetrics),
    allocatedProvider: providerSnapshot(args.job.payload.provider || YOUTUBE_SEARCH_PROVIDER),
    providerCostUsd: observation?.providerPageCostUsd || 0,
    searchWorkerStartMs: Date.now() - (observation?.elapsedMs || 0),
    searchQuotaWaitMs: 0,
    searchRetrievalGrossMs: observation?.retrievalMs || 0,
    searchTopUpWaitMs: 0,
    channelLoopStartMs: Date.now() - (observation?.processingMs || 0),
    channelLoopEndMs: Date.now(),
    phaseTimingsMs: observation?.phaseTimingsMs || null,
    trial: args.job.payload.trial || null,
    nextPageToken,
    createContinuation,
    continuationExplorationPagesRemaining: explorationPagesRemaining,
    continuationResumeMode: resumeMode,
  });
}

/**
 * Durable job types claimable through processNextSearchJob overrides.
 * RELATIONSHIP_CANARY_EXPANSION rides the existing SEARCH pool (same YouTube
 * provider profile, same tick lifecycle) behind its own settings gate, so no
 * new worker architecture is required for continuous canary consumption.
 */
export type ClaimableSearchJobType = 'SEARCH_YOUTUBE' | 'ENRICH_CHANNEL' | 'VERIFY_CHANNEL_ADMISSION' | 'CLASSIFY_DISCOVERED_CHANNEL' | 'PROCESS_DISCOVERED_CHANNEL' | 'RESOLVE_STAGED_CANDIDATE' | 'MANUAL_SEARCH_PAGE' | 'POST_APPROVAL_ENRICH' | 'FORCE_REVIEW_RESCAN' | 'RETRY_COMMUNITY_ACQUISITION' | 'TERM_HARVEST' | 'SCORE_CANDIDATES' | 'AI_ADJUDICATE_CANDIDATE' | 'PROPOSE_CONCEPT_RESOLUTION' | 'OFFLINE_CANDIDATE_EVALUATION' | 'INSPECT_PLAYLIST' | 'INSPECT_FEATURED_CHANNELS' | 'PERSISTENT_RESEARCH_EXTERNAL_PROVIDER' | 'COUNTRY_BOUNDARY_REPROCESS' | 'RELATIONSHIP_CANARY_EXPANSION';

/**
 * Browser-bound community retries belong to the dedicated consumer only.
 * Generic search/enrichment/classification pools must never claim them while
 * channel processing is paused or without an explicit override.
 */
export function canClaimCommunityRetry(
  claimableOverride: ClaimableSearchJobType[] | undefined,
  paused: boolean,
): boolean {
  return !paused && claimableOverride?.includes('RETRY_COMMUNITY_ACQUISITION') === true;
}

const AUTONOMOUS_TIME_DEFER_MS = 5 * 60_000;
let lastSemanticCooldownEnrichProbeAt = 0;
let geminiBucketPressureCache: { at: number; value: Map<string, boolean> } | null = null;
const GEMINI_BUCKET_PRESSURE_CACHE_MS = 5_000;
/**
 * Claim-time stale recovery used to run a FOR UPDATE scan on every worker
 * tick. With a dozen lanes that is a transaction storm that can starve
 * heartbeats. Run it at most once per interval, with one shared in-flight
 * promise so concurrent workers do not duplicate the scan.
 */
function boundedPositiveEnv(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name] || fallback);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.floor(parsed))) : fallback;
}
const CLAIM_STALE_RECOVERY_INTERVAL_MS = boundedPositiveEnv('CLAIM_STALE_RECOVERY_INTERVAL_MS', 60_000, 5_000, 15 * 60_000);
const JOB_STALE_AFTER_MINUTES = boundedPositiveEnv('JOB_STALE_AFTER_MINUTES', 5, 2, 60);
let lastClaimStaleRecoveryAt = 0;
let claimStaleRecoveryInFlight: Promise<number> | null = null;
function recoverStaleJobsIfDue(): Promise<number> {
  if (claimStaleRecoveryInFlight) return claimStaleRecoveryInFlight;
  if (Date.now() - lastClaimStaleRecoveryAt < CLAIM_STALE_RECOVERY_INTERVAL_MS) {
    return Promise.resolve(0);
  }
  lastClaimStaleRecoveryAt = Date.now();
  claimStaleRecoveryInFlight = recoverStaleJobs(JOB_STALE_AFTER_MINUTES)
    .finally(() => { claimStaleRecoveryInFlight = null; });
  return claimStaleRecoveryInFlight;
}
let lastAutonomousResumeSweepAt = 0;

/** Persist a resumable quota deferral. The run is not completed and the
 * next-page cursor is retained on the run/page rows. */
async function deferAutonomousRunForQuota(runId: string, reason: string): Promise<void> {
  const deferredUntil = new Date(getNextYouTubeQuotaResetAt()).toISOString();
  await markQueryRunDeferred(runId, 'DEFERRED_QUOTA', deferredUntil);
  console.log(JSON.stringify({
    event: 'autonomous_run_deferred_quota',
    runId,
    deferredUntil,
    reason: reason.slice(0, 300),
    timestamp: new Date().toISOString(),
  }));
}

async function deferAutonomousRunForTime(runId: string, reason: string): Promise<void> {
  const deferredUntil = new Date(Date.now() + AUTONOMOUS_TIME_DEFER_MS).toISOString();
  await markQueryRunDeferred(runId, 'DEFERRED_TIME', deferredUntil);
  console.log(JSON.stringify({
    event: 'autonomous_run_deferred_time',
    runId,
    deferredUntil,
    reason: reason.slice(0, 300),
    timestamp: new Date().toISOString(),
  }));
}

/**
 * Pending admission verdicts are a temporary evidence wait, not a terminal
 * page outcome. Keep the run resumable on the existing DEFERRED_TIME path: the
 * page observation is re-opened for continuation when the page actually has a
 * next cursor, so the reconciler enqueues the next page once admissions settle
 * instead of finalizing the run on a stale low-novelty decision.
 */
async function deferAutonomousRunForAdmission(runId: string, pageNumber: number, reason: string): Promise<void> {
  await markAutonomousPageDeferredForAdmission(runId, pageNumber);
  const deferredUntil = new Date(Date.now() + AUTONOMOUS_TIME_DEFER_MS).toISOString();
  await markQueryRunDeferred(runId, 'DEFERRED_TIME', deferredUntil);
  console.log(JSON.stringify({
    event: 'autonomous_run_deferred_admission',
    runId,
    pageNumber,
    deferredUntil,
    reason: reason.slice(0, 300),
    timestamp: new Date().toISOString(),
  }));
}

const ADMISSION_REVIEW_HARD_STOP_REASONS = new Set([
  'PAGE_CEILING',
  'RUN_BUDGET_EXHAUSTED',
  'PROVIDER_EXHAUSTED',
  'NO_NEXT_PAGE',
  'TIME_BUDGET_EXHAUSTED',
  'QUOTA_DEFERRED',
  'CREATOR_CEILING',
  // Duplicate-heavy is already measured from real channel IDs on this page:
  // the production audit found zero unseen and zero confirmed traders on 220
  // InnerTube and 49 official duplicate-heavy pages. Waiting for unrelated
  // admission verdicts cannot turn a fully repeated page into fresh yield, so
  // this stop stays immediate while low-value/novelty/country stops wait.
  'DUPLICATE_HEAVY',
]);

/**
 * A page that already looks low-value/duplicate/novelty-poor is not terminal
 * while its own admission verdicts are unresolved. Keep the provisional stop
 * recorded and defer the run; the resume boundary re-evaluates the page after
 * settlement. Hard ceilings and budget stops never use this path.
 */
async function deferAutonomousRunForAdmissionReview(runId: string, pageNumber: number, reason: string): Promise<void> {
  await markAutonomousPageDeferredForAdmissionReview(runId, pageNumber);
  const deferredUntil = new Date(Date.now() + AUTONOMOUS_TIME_DEFER_MS).toISOString();
  await markQueryRunDeferred(runId, 'DEFERRED_TIME', deferredUntil);
  console.log(JSON.stringify({
    event: 'autonomous_run_deferred_admission_review',
    runId,
    pageNumber,
    deferredUntil,
    reason: reason.slice(0, 300),
    timestamp: new Date().toISOString(),
  }));
}

/**
 * Normalized keys for the configured active autonomous sweep scope. The
 * reconciler uses this to enforce report §6.7: it never resumes a run whose
 * country left the active scope (scope narrowing, dormancy, or exclusion), even
 * when the run still carries a valid provider cursor.
 */
async function resolveActiveAutonomousCountryKeys(): Promise<Set<string>> {
  const [vocabs, excluded, scope] = await Promise.all([
    getCountryVocabularies(),
    getExcludedCountries(),
    getDiscoveryScope(),
  ]);
  const countries = resolveAutonomousCountries(
    vocabs.map(vocab => vocab.country),
    excluded.map(item => item.country_name),
    scope.selectedCountries,
    scope.scope,
  );
  return new Set(countries.map(country => country.normalize('NFKC').trim().toLocaleLowerCase('en')));
}

function autonomousCountryKey(country: string): string {
  return country.normalize('NFKC').trim().toLocaleLowerCase('en');
}

/** Count the configured active countries for fair-share quota budgeting. */
async function countActiveAutonomousCountries(): Promise<number> {
  return Math.max(1, (await resolveActiveAutonomousCountryKeys()).size);
}

/** Page cap imposed by the provider itself, independent of the safety ceiling. */
export function providerPageCap(providerKey: string, _safetyMaxPages: number): number {
  // InnerTube has no provider page ceiling. The configurable run safety
  // ceiling owns the bound, and a real continuation at that bound becomes a
  // linked TOKEN segment instead of a false PROVIDER_EXHAUSTED stop.
  if (providerKey === 'youtube-innertube') return Number.MAX_SAFE_INTEGER;
  if (providerKey === 'brave-search') return Math.max(1, Number(process.env.BRAVE_MAX_OFFSET || 9) + 1);
  // Official YouTube token pagination (and any provider without a real
  // cursor/offset ceiling) has no separate provider page cap. Returning the
  // safety ceiling here would tie PROVIDER with SAFETY in
  // computeEffectivePageBudget; the provider tie-break would then label the
  // safety stop PROVIDER and suppress the linked continuation segment that
  // preserves the cursor. Keep the provider bound unbounded so SAFETY remains
  // the binding bound at the configured ceiling.
  return Number.MAX_SAFE_INTEGER;
}


/**
 * Atomic daily-budget guards evaluated inside the claim transaction (see
 * claimNextJob): each takes its control row FOR UPDATE — serializing
 * check-then-claim across replicas/processes — then admits only with
 * remaining headroom counting both completed units and in-flight claims
 * made today. Denial filters the guarded types out of the claim (jobs stay
 * queued); pause/kill-switch semantics are unchanged and evaluated first by
 * the claim builder. No other caller is affected: guards apply only when the
 * claim filter overlaps their types.
 */
export const TERM_HARVEST_BUDGET_GUARD: ClaimBudgetGuard = {
  types: ['TERM_HARVEST'],
  lockSql: `SELECT * FROM corpus_controls WHERE singleton=true FOR UPDATE`,
  isAdmitted: async (client) => {
    // Shared authoritative budget: same control row, same consumed ledger,
    // same decision helper as the processors and persistent research.
    // Harvest always costs exactly one unit (one extraction run per job), so
    // denial always means global exhaustion: no smaller request exists.
    const state = await readCorpusBudgetForUpdate(client);
    if (!state || state.paused) return { admitted: false, exhausted: true };
    const inFlight = await client.query(`SELECT count(*)::int AS n FROM jobs WHERE type='TERM_HARVEST' AND status='PROCESSING' AND locked_at>=date_trunc('day',now())`);
    const remaining = state.dailyBudget - state.consumedToday - Number(inFlight.rows[0]?.n || 0);
    if (!Number.isFinite(remaining)) return { admitted: false, exhausted: true };
    return { admitted: remaining >= 1, exhausted: remaining < 1 };
  },
};

export const SCORE_CANDIDATES_BUDGET_GUARD: ClaimBudgetGuard = {
  types: ['SCORE_CANDIDATES'],
  lockSql: `SELECT * FROM candidate_scoring_controls WHERE singleton=true FOR UPDATE`,
  isAdmitted: async (client, job) => {
    // The processor works one bounded cursor slice at a time. Admission must
    // reserve that slice, not the entire document: a 685-span document cannot
    // fit a 100-snapshot budget, but its first 50-span slice can.
    const documentId = job?.payload?.documentId;
    if (typeof documentId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(documentId)) {
      return { admitted: false, exhausted: false };
    }
    const control = await client.query(`SELECT scoring_paused AS paused,daily_scoring_candidates AS budget FROM candidate_scoring_controls WHERE singleton=true FOR UPDATE`);
    if (!control.rows.length) return { admitted: false, exhausted: true };
    const budget = Number(control.rows[0].budget);
    if (Boolean(control.rows[0].paused) || !Number.isFinite(budget)) {
      return { admitted: false, exhausted: true };
    }
    const cursor = typeof job?.payload?.cursor === 'string' && job.payload.cursor ? job.payload.cursor : null;
    const spent = await client.query(`SELECT count(*)::int AS n FROM candidate_feature_snapshots WHERE computed_at>=date_trunc('day',now())`);
    const inFlight = await client.query(
      `SELECT COALESCE(sum(g.n),0)::int AS u FROM jobs p LEFT JOIN LATERAL
       (SELECT LEAST(count(DISTINCT o.normalized_span)::int,$1::int) AS n FROM corpus_candidate_occurrences o
        WHERE o.document_id::text=(p.payload->>'documentId')
          AND (COALESCE(p.payload->>'cursor','')='' OR o.normalized_span>(p.payload->>'cursor'))) g ON true
       WHERE p.type='SCORE_CANDIDATES' AND p.status='PROCESSING' AND p.locked_at>=date_trunc('day',now())`,
      [SCORING_BATCH_GROUPS],
    );
    const remaining = budget - Number(spent.rows[0]?.n || 0) - Number(inFlight.rows[0]?.u || 0);
    if (remaining < 1) return { admitted: false, exhausted: true };
    // Admit even when this cursor slice is empty: harvest can enqueue a
    // document with no occurrences, and the processor must reach its
    // empty-job completion path instead of remaining pending forever.
    return { admitted: true, exhausted: false };
  },
};
export const CORPUS_CLAIM_BUDGET_GUARDS: ClaimBudgetGuard[] = [TERM_HARVEST_BUDGET_GUARD, SCORE_CANDIDATES_BUDGET_GUARD];

/**
 * Concept-resolution daily budget guard: one admitted job costs exactly one
 * unit (at most one proposal row per job, idempotent by proposal_key), mirroring
 * the processor which inserts a single surface + proposal pair. Counts today's
 * completed proposals plus in-flight PROCESSING resolution claims under the
 * same control-row lock; denial leaves jobs queued without consuming attempts.
 */
export const RESOLUTION_BUDGET_GUARD: ClaimBudgetGuard = {
  types: ['PROPOSE_CONCEPT_RESOLUTION'],
  lockSql: `SELECT * FROM concept_graph_controls WHERE singleton=true FOR UPDATE`,
  isAdmitted: async (client, job) => {
    const control = await client.query(
      `SELECT resolution_paused AS paused,daily_resolution_documents AS budget FROM concept_graph_controls WHERE singleton=true FOR UPDATE`
    );
    if (!control.rows.length) return { admitted: false, exhausted: true };
    const budget = Number(control.rows[0].budget);
    if (Boolean(control.rows[0].paused) || !Number.isFinite(budget)) {
      return { admitted: false, exhausted: true };
    }
    const done = await client.query(
      `SELECT count(*)::int AS n FROM concept_resolution_proposals WHERE created_at>=date_trunc('day',now())`
    );
    // In-flight counts every live PROCESSING claim with no date bound: a unit
    // stays reserved until the job completes or fails, so a pre-midnight
    // claim cannot silently drop out of today's accounting at rollover.
    // Stale locks are recovered to PENDING by recoverStaleJobs on every tick,
    // so only genuinely live claims hold units here.
    const inFlight = await client.query(
      `SELECT count(*)::int AS n FROM jobs WHERE type='PROPOSE_CONCEPT_RESOLUTION' AND status='PROCESSING'`
    );
    const remaining = budget - Number(done.rows[0]?.n || 0) - Number(inFlight.rows[0]?.n || 0);
    if (remaining < 1) {
      // Idempotent-retry escape hatch: if this exact job's proposal is already
      // recorded (persist succeeded but completion never landed, e.g. crash
      // between the insert and completeJob), re-running creates nothing new
      // (proposal_key is idempotent), so admit with zero additional units and
      // let the job reach its terminal state instead of stranding it forever
      // behind a budget its own prior persistence consumed. New literals still
      // require headroom because they would create new proposal rows.
      const candidateKey = job?.payload?.candidateKey;
      if (typeof candidateKey === 'string' && candidateKey) {
        const prior = await client.query(
          `SELECT 1 FROM concept_resolution_proposals WHERE candidate_key=$1 LIMIT 1`,
          [candidateKey]
        );
        if (prior.rows.length) return { admitted: true, exhausted: true };
      }
      return { admitted: false, exhausted: true };
    }
    return { admitted: true, exhausted: false };
  },
};

export const RESOLUTION_CLAIM_BUDGET_GUARDS: ClaimBudgetGuard[] = [RESOLUTION_BUDGET_GUARD];

/**
 * Outcome synthesised for a preserved row exactly as the legacy inline loop
 * would report it. Preserved rows are known-complete: their terminal outcome
 * is already durable and must not spend semantic capacity again.
 */
export function preservedChannelOutcome(existing: ChannelRecord): ProcessDiscoveredChannelOutcome {
  return {
    channelId: existing.channel_id,
    channelName: existing.channel_name,
    isNew: false,
    wasKnown: true,
    persisted: true,
    countryStatus: existing.country_status,
    detectedCountry: existing.country_status === 'UNCERTAIN' ? null : existing.country,
    tradingStatus: existing.trading_status || 'UNCERTAIN',
    discordStatus: existing.discord_status,
    discordInvite: existing.discord_invite || null,
    channelRecord: existing,
  };
}

/**
 * Provisional outcome for a discovery whose durable classification has not
 * finished yet. Page accounting counts it as a persisted new creator but not
 * as an evaluated semantic verdict; reconciliation fills in the truth later.
 */
export function classificationPendingOutcome(
  raw: DiscoveredChannelRaw,
  existing?: ChannelRecord | null,
): ProcessDiscoveredChannelOutcome {
  return {
    channelId: raw.channelId,
    channelName: raw.channelName,
    isNew: !existing,
    wasKnown: Boolean(existing),
    persisted: true,
    countryStatus: existing?.country_status || 'UNCERTAIN',
    detectedCountry: existing && existing.country_status !== 'UNCERTAIN' ? existing.country : null,
    tradingStatus: existing?.trading_status || 'UNCERTAIN',
    discordStatus: existing?.discord_status || 'UNCERTAIN',
    discordInvite: existing?.discord_invite || null,
    channelRecord: existing || undefined,
  };
}

/**
 * Phase 3 admission for one discovered channel.
 *
 * - Preserved terminal/known-complete rows are reported without any work.
 * - Under backpressure the legacy inline pipeline runs (never drop).
 * - Otherwise a provisional insert-only row plus a durable
 *   CLASSIFY_DISCOVERED_CHANNEL job carry the observation.
 *
 * A terminal job from the same UTC day cannot be reopened by the day-bucketed
 * idempotency key, so that rediscovery is classified inline instead of waiting
 * until tomorrow. Enqueue failure also falls back inline: the discovery is
 * never lost to a queue write error.
 */
function admissionPendingOutcome(raw: DiscoveredChannelRaw): ProcessDiscoveredChannelOutcome {
  return {
    channelId: raw.channelId,
    channelName: raw.channelName,
    isNew: true,
    wasKnown: false,
    persisted: false,
    countryStatus: 'UNCERTAIN',
    tradingStatus: 'UNCERTAIN',
    discordStatus: 'UNCERTAIN',
    discordInvite: null,
    channelRecord: undefined,
  };
}

export type AdmissionPhase = 'existingLookup' | 'admissionMode' | 'admissionPersist' | 'admissionEnqueue' | 'inlineProcessing';
export type AdmissionPhaseObserver = (phase: AdmissionPhase, elapsedMs: number) => void;

export type RefreshExistingChannel = (
  channelId: string,
  options?: { fresh?: boolean },
) => Promise<ChannelRecord | null>;

/**
 * Page-scoped channel refresh shared by the preserved-row reconciliation path.
 * One batched read serves the whole page; a write conflict or a failed batch
 * read falls back to a single authoritative lookup for that row.
 */
export function createPageChannelRefresh(
  channelIds: string[],
  deps: {
    getChannelsByIds?: typeof getChannelsByIds;
    getChannelById?: typeof getChannelById;
    onBatchError?: (error: unknown) => void;
  } = {},
): RefreshExistingChannel {
  const batchLoad = deps.getChannelsByIds || getChannelsByIds;
  const singleLoad = deps.getChannelById || getChannelById;
  let batchPromise: Promise<Map<string, ChannelRecord>> | null = null;
  let batchErrorReported = false;
  return async (channelId, options) => {
    if (options?.fresh) return singleLoad(channelId);
    if (!batchPromise) batchPromise = batchLoad(channelIds);
    try {
      return (await batchPromise).get(channelId) ?? null;
    } catch (error) {
      if (!batchErrorReported) {
        batchErrorReported = true;
        deps.onBatchError?.(error);
      }
      return singleLoad(channelId);
    }
  };
}

export async function admitDiscoveredChannel(input: {
  raw: DiscoveredChannelRaw;
  targetCountry: string;
  source: DiscoverySource;
  query: string;
  queryRunId?: string;
  queryId?: number;
  discoveryJobId: string;
  catalogPin?: unknown;
  forceExtraction: boolean;
  pageNumber?: number;
  resultRank?: number;
  backpressure: ClassificationBackpressureState;
  existing?: ChannelRecord | null;
  /** Optional phase-scoped refresh seam; omitted callers re-read the row directly. */
  refreshExistingChannel?: RefreshExistingChannel;
  /** Optional seam; production omits it so the live admission mode is read per channel. */
  admissionMode?: AdmissionMode;
  /** Optional page-scoped active job types per channel; omitted callers query per channel. */
  activeJobTypesByChannel?: Map<string, Set<string>>;
  /** Observability only: wall time of serial admission phases. */
  observePhase?: AdmissionPhaseObserver;
}): Promise<{ outcome: ProcessDiscoveredChannelOutcome | null; pending: boolean }> {
  const { raw, targetCountry, source, backpressure, observePhase, activeJobTypesByChannel } = input;
  const existingLookupStart = Date.now();
  let existing = input.existing === undefined ? await getChannelById(raw.channelId) : input.existing;
  if (input.existing === undefined) observePhase?.('existingLookup', Date.now() - existingLookupStart);
  // New creators are admitted by the semantic gate before any channels row is
  // written. Existing rows keep their normal preservation/recheck path.
  if (!existing) {
    let admissionMode = input.admissionMode;
    if (admissionMode === undefined) {
      const modeStart = Date.now();
      admissionMode = await getAdmissionMode();
      observePhase?.('admissionMode', Date.now() - modeStart);
    }
    if (admissionMode === 'ACTIVE') {
    try {
      const persistStart = Date.now();
      const row = await upsertAdmissionCandidate({
        candidate: raw,
        targetCountry,
        source,
        query: input.query,
        queryId: input.queryId,
        queryRunId: input.queryRunId,
        discoveryJobId: input.discoveryJobId,
        pageNumber: input.pageNumber,
        resultRank: input.resultRank,
      });
      observePhase?.('admissionPersist', Date.now() - persistStart);
      const activeLookupStart = Date.now();
      const activeAdmissionJob = activeJobTypesByChannel
        ? (activeJobTypesByChannel.get(raw.channelId)?.has('VERIFY_CHANNEL_ADMISSION') ?? false)
        : await hasActiveAdmissionJob(raw.channelId);
      observePhase?.('admissionEnqueue', Date.now() - activeLookupStart);
      const disposition = admissionRediscoveryDisposition(row.status, activeAdmissionJob);
      if (disposition === 'TERMINAL') {
        return { outcome: admissionPendingOutcome(raw), pending: false };
      }
      if (disposition === 'ACTIVE_JOB') {
        return { outcome: admissionPendingOutcome(raw), pending: true };
      }
      const candidateInput = {
        candidate: raw,
        targetCountry,
        source,
        query: input.query,
        queryId: input.queryId,
        queryRunId: input.queryRunId,
        discoveryJobId: input.discoveryJobId,
        pageNumber: input.pageNumber,
        resultRank: input.resultRank,
      };
      if (disposition === 'RESUME_ADMITTED') {
        // The admission decision exists but the channel write was interrupted.
        // Resume the admission lifecycle; never fall through to the ungated
        // legacy path.
        const enqueueStart = Date.now();
        await enqueueAdmissionVerification({
          candidate: candidateInput,
          attempt: Math.max(2, Number(row.attempts || 0) + 1),
        });
        observePhase?.('admissionEnqueue', Date.now() - enqueueStart);
        return { outcome: admissionPendingOutcome(raw), pending: true };
      }
      const enqueueStart = Date.now();
      await enqueueAdmissionRediscoveryVerification({
        candidate: candidateInput,
        row,
      });
      observePhase?.('admissionEnqueue', Date.now() - enqueueStart);
      return { outcome: admissionPendingOutcome(raw), pending: true };
    } catch (error) {
      if (!isMissingAdmissionSchemaError(error)) throw error;
      console.warn(JSON.stringify({
        event: 'channel_admission_unavailable_legacy_fallback',
        channelId: raw.channelId,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        timestamp: new Date().toISOString(),
      }));
    }
    }
  }
  // A confirmed trading row must not be classified again, but an unresolved
  // creator country still gets the deterministic Gate-1 pass through the
  // normal pipeline. This keeps country policy current without semantic spend.
  if (existing && shouldRevalidateConfirmedCountry(existing, false)) {
    const revalidateStart = Date.now();
    try {
      const outcome = await processDiscoveredChannelContained(raw, targetCountry, source, {
        forceExtraction: input.forceExtraction,
        jobId: input.discoveryJobId,
        runId: input.queryRunId,
      });
      return { outcome, pending: false };
    } catch (error) {
      // Quota policy and accounting failures are retryable infrastructure
      // signals, not evidence. Do not convert them into a successful
      // preserved outcome that skips the unfinished country check.
      if (error instanceof OfficialYouTubeQuotaFenceError
        || error instanceof YouTubeKeyCapUnavailableError
        || isProbeQuotaControlError(error)
        || isYouTubeQuotaAccountingError(error)
        || isRetryableInfrastructureFailure(error)) {
        throw error;
      }
      console.warn(`[TerminalPreservation] confirmed country revalidation failed for ${raw.channelId}; preserving confirmed row:`, error instanceof Error ? error.message : error);
    } finally {
      observePhase?.('inlineProcessing', Date.now() - revalidateStart);
    }
  }
  const isPreservedDiscoveryState = (row: ChannelRecord | null | undefined): row is ChannelRecord => Boolean(
    row
    && shouldPreserveExistingChannel(row, source, false, Date.now(), {
      currentEvidenceChecksum: discoveryEvidenceChecksum({
        channelName: raw.channelName,
        description: raw.description,
      }),
      currentDiscoveryFingerprint: {
        channelName: raw.channelName,
        description: raw.description,
      },
    })
    && !shouldReclassifyPreservedCompletedChannel(row.scan_status, evaluateLowAudienceGate(raw.subscriberCount), row.trading_status),
  );
  if (existing && isPreservedDiscoveryState(existing)) {
    // Capture the policy snapshot this pass read before the repair pass and
    // mutations below. The guarded write must not overwrite a concurrent
    // country decision committed while this branch was running.
    const countryPolicySnapshot = countryPolicySnapshotFromRow(existing);
    // Preserved rows still need the legacy repair pass: a retried search job
    // may be repairing vocabulary that failed after its observation committed,
    // and fresh provider metadata must not be stranded behind the early return.
    await replayVocabularyForRetry(existing, raw, source, input.forceExtraction);
    let metadataUpdated = false;
    if (raw.subscriberCount && raw.subscriberCount !== existing.subscriber_count) {
      existing.subscriber_count = raw.subscriberCount;
      metadataUpdated = true;
    }
    if (raw.channelThumbnailUrl && raw.channelThumbnailUrl !== existing.channel_thumbnail_url) {
      existing.channel_thumbnail_url = raw.channelThumbnailUrl;
      metadataUpdated = true;
    }
    let activeEnrichmentJob = false;
    if (existing.trading_status === 'TRADING_CONFIRMED') {
      if (activeJobTypesByChannel) {
        const types = activeJobTypesByChannel.get(existing.channel_id);
        activeEnrichmentJob = Boolean(types && ACTIVE_ENRICHMENT_JOB_TYPES.some(type => types.has(type)));
        // Never overwrite an active scan to terminal from a potentially stale
        // page-start snapshot: only hit the live DB when the transition would
        // actually change scan_status.
        if (!activeEnrichmentJob && terminalScanStatusForConfirmedRediscovery(existing.scan_status, false) !== existing.scan_status) {
          try { activeEnrichmentJob = await hasActiveEnrichmentJob(existing.channel_id); } catch { activeEnrichmentJob = true; }
        }
      } else {
        try { activeEnrichmentJob = await hasActiveEnrichmentJob(existing.channel_id); } catch { activeEnrichmentJob = true; }
      }
    }
    const confirmedScanStatus = existing.trading_status === 'TRADING_CONFIRMED'
      ? terminalScanStatusForConfirmedRediscovery(existing.scan_status, activeEnrichmentJob)
      : existing.scan_status;
    if (confirmedScanStatus !== existing.scan_status) {
      existing.scan_status = confirmedScanStatus;
      metadataUpdated = true;
    }
    let writeConflict = false;
    if (metadataUpdated) {
      const written = await upsertChannelWithResult(existing, countryPolicySnapshot
        ? { requireCountrySnapshot: countryPolicySnapshot }
        : undefined);
      if (written) return { outcome: preservedChannelOutcome(existing), pending: false };
      // Another pass changed the authoritative row (for example rejected,
      // rescanned, or confirmed the country) while this branch was running.
      // Do not report the refused snapshot; reconcile below with a fresh read
      // because the page-scoped refresh snapshot may predate the conflict.
      writeConflict = true;
    }
    // Even when no metadata write was needed, a concurrent review action may
    // have replaced the prefetched row (for example HUMAN_REJECTED or a review
    // rescan). Reconcile with the page-scoped batched refresh and re-evaluate
    // preservation, including unresolved country policy, before returning; if
    // the row now needs normal processing, fall through with the authoritative row.
    const refreshed = input.refreshExistingChannel
      ? await input.refreshExistingChannel(existing.channel_id, writeConflict ? { fresh: true } : undefined)
      : await getChannelById(existing.channel_id);
    if (refreshed
      && isPreservedDiscoveryState(refreshed)
      && !shouldRevalidateConfirmedCountry(refreshed, false)) {
      return { outcome: preservedChannelOutcome(refreshed), pending: false };
    }
    existing = refreshed;
  }
  const inline = () => processDiscoveredChannelContained(raw, targetCountry, source, {
    forceExtraction: input.forceExtraction,
    jobId: input.discoveryJobId,
    runId: input.queryRunId,
    admissionBypass: true,
  }, (elapsedMs) => observePhase?.('inlineProcessing', elapsedMs));
  // A durable job already owns this channel. Check it before the backpressure
  // decision: at a cap, rediscovery must reuse the in-flight work instead of
  // running a second inline pipeline that races the job's writes.
  const hasActiveClassification = activeJobTypesByChannel
    ? Boolean((() => {
      const types = activeJobTypesByChannel.get(raw.channelId);
      return types && ACTIVE_CLASSIFICATION_JOB_TYPES.some(type => types.has(type));
    })())
    : await hasActiveClassificationJob(raw.channelId);
  if (hasActiveClassification) {
    const channel = existing || await getChannelById(raw.channelId);
    return { outcome: classificationPendingOutcome(raw, channel), pending: true };
  }
  if (classificationAdmission(backpressure) === 'INLINE') {
    // Do not run the full enrichment/classification pipeline inside the
    // retrieval worker at the cap. Persist a durable overflow job and let the
    // enrichment lane drain it; the nomination and channel identity remain
    // the deduplication boundary.
    let queued: Awaited<ReturnType<typeof enqueueJob>> | null = null;
    try {
      queued = await enqueueClassificationJobAtomic(raw.channelId, {
        channelId: raw.channelId,
        raw,
        targetCountry,
        source,
        query: input.query,
        queryId: input.queryId,
        queryRunId: input.queryRunId,
        discoveryJobId: input.discoveryJobId,
        pageNumber: input.pageNumber,
        resultRank: input.resultRank,
        forceExtraction: input.forceExtraction,
        quotaOrigin: currentOfficialYouTubeQuotaOrigin() === 'PROBE' ? 'PROBE' : 'NORMAL',
      }, {
        // Below classification and admission, above ENRICH backfill.
        priority: 14,
        maxAttempts: 3,
        idempotencyKey: `discovery-overflow:${raw.channelId}:${new Date().toISOString().slice(0, 10)}`,
        preventCompletedReopen: true,
      }, { jobType: 'PROCESS_DISCOVERED_CHANNEL' });
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'discovery_overflow_enqueue_failed',
        channelId: raw.channelId,
        reason: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      }));
    }
    if (queued && !queued.reopen_blocked && (queued.status === 'PENDING' || queued.status === 'PROCESSING')) {
      return { outcome: classificationPendingOutcome(raw, existing), pending: true };
    }
    if (queued === null) {
      // The atomic ownership helper returns null when a concurrent
      // classification or overflow job already owns this channel. Re-check
      // before falling back inline so the race cannot create two owners.
      let owned = false;
      try { owned = await hasActiveClassificationJob(raw.channelId); } catch { owned = false; }
      if (owned) return { outcome: classificationPendingOutcome(raw, existing), pending: true };
    }
    return { outcome: await inline(), pending: false };
  }
  const config = resolveClassificationDecouplingConfig();
  const ambientOrigin = currentOfficialYouTubeQuotaOrigin();
  const quotaOrigin = ambientOrigin === 'PROBE' ? 'PROBE' : 'NORMAL';
  let insertedPlaceholder = false;
  try {
    if (!existing) {
      insertedPlaceholder = await insertChannelIfAbsent(
        buildProvisionalClassificationChannel(raw, source),
      );
    }
    const queued = await enqueueClassificationJobAtomic(raw.channelId, buildClassificationJobPayload({
      candidate: raw,
      targetCountry,
      source,
      queryRunId: input.queryRunId,
      queryId: input.queryId,
      queryScopeKey: classificationQueryScopeKey({
        queryRunId: input.queryRunId,
        queryId: input.queryId,
        query: input.query,
        country: targetCountry,
      }),
      discoveryJobId: input.discoveryJobId,
      nominationId: raw.nominationId,
      catalogPin: input.catalogPin,
      quotaOrigin,
      forceExtraction: input.forceExtraction,
    }), {
      priority: config.priority,
      maxAttempts: config.maxAttempts,
      idempotencyKey: classificationJobIdempotencyKey(raw.channelId),
      preventReopen: true,
    });
    if (!queued) {
      // A concurrent worker may own the active classification, but if this
      // worker won the insert-only placeholder, the row is still this query's
      // novel discovery. Re-reading it would report wasKnown=true.
      const channel = insertedPlaceholder
        ? existing
        : (existing || await getChannelById(raw.channelId));
      return { outcome: classificationPendingOutcome(raw, channel), pending: true };
    }
    if (queued.status === 'PENDING' || queued.status === 'PROCESSING') {
      backpressure.globalPending += 1;
      backpressure.scopedPending += 1;
      // insertChannelIfAbsent is insert-only. When this worker won the insert,
      // the placeholder is our own fresh discovery and must remain novel: a
      // re-read would return that row and mark the discovery as known. Only an
      // insert conflict means another writer owns the row, so re-read the
      // winner before reporting the channel as known.
      const channel = insertedPlaceholder
        ? existing
        : (existing || await getChannelById(raw.channelId));
      return { outcome: classificationPendingOutcome(raw, channel), pending: true };
    }
    // Terminal same-day job: the key deliberately refuses to reopen it, so
    // fall through to inline classification for this new rediscovery. The
    // provisional row must go first or the inline pipeline would see this
    // discovery as an already-known channel.
    if (insertedPlaceholder) await deleteClassificationPlaceholder(raw.channelId).catch(() => undefined);
  } catch (error) {
    // A queue read/write failure must not fail a page whose retrieval already
    // succeeded. Remove the untouched placeholder and classify inline.
    if (insertedPlaceholder) await deleteClassificationPlaceholder(raw.channelId).catch(() => undefined);
    console.warn(JSON.stringify({
      event: 'classification_enqueue_failed_inline_fallback',
      channelId: raw.channelId,
      source,
      targetCountry,
      reason: String(error instanceof Error ? error.message : error).slice(0, 300),
      timestamp: new Date().toISOString(),
    }));
  }
  return { outcome: await inline(), pending: false };
}

/**
 * Worker loop that processes one durable search or enrichment job.
 */
/**
 * A ledger row can be resolved while its discovered invite still needs the
 * legacy Discord validation pass. Closing the batch on URL completion alone
 * would silently drop that invite, so both closure points ask the channel's
 * durable validation state. `NOT_STARTED` with a stored locator is just as
 * unfinished as `RETRY_PENDING`; the failed-scan flag means the last pass did
 * not establish a verdict.
 */
function communityValidationStillPending(channel: ChannelRecord, job: DurableJob): boolean {
  const locator = String(channel.discord_candidate_locator || '').trim();
  const validationStatus = String(channel.discord_validation_status || '').toUpperCase();
  // COMPLETED/SUCCEEDED is a durable verdict. A stale payload marker or a scan
  // failure from an unrelated later pass must not keep re-entering validation.
  const validationUnfinished = !['COMPLETED','SUCCEEDED','FAILED_OPERATIONAL'].includes(validationStatus);
  return (job.payload?.ledgerValidationPending === true && validationUnfinished)
    || (channel.scan_status === 'FAILED' && validationUnfinished)
    || (!!locator && (validationStatus === 'RETRY_PENDING' || validationStatus === 'NOT_STARTED'));
}

/**
 * Phase 1 retry slice. Returns false only when the URL ledger has no rows and
 * the legacy whole-channel path should run. Throws a capacity-shaped error
 * when the slice is complete but more URL work remains; failJob will refund
 * the batch attempt because the per-URL ledger owns the real attempt budget.
 */
async function runCommunityLedgerRetrySlice(
  channel: ChannelRecord,
  job: DurableJob,
  rawDetails?: DiscoveredChannelRaw,
  stageTimer?: RetryStageTimer,
  youtubeDeadlineAt?: number,
): Promise<boolean> {
  const db = await getDb();
  // A terminal channel cannot acquire anything. Retire its active ledger work
  // before closing the batch owner so no PENDING/PARKED rows are left orphaned
  // with no consumer, then close through the shared terminal predicate.
  if (isTerminalState(channel)) {
    await retireTerminalChannelCommunityWork(channel.channel_id, db);
    await completeJob(job.id);
    return true;
  }
  const runLedgerPrep = async () => {
    await materializeCommunityWorkForChannel(channel.channel_id, { db });
    await retireUnusableCommunityWork(channel.channel_id, db);
  };
  if (stageTimer) {
    await stageTimer.measure('ledgerPrepMs', runLedgerPrep);
  } else {
    await runLedgerPrep();
  }
  if (!(await hasCommunityWorkRows(channel.channel_id, db))) return false;
  stageTimer?.setMode('ledger');

  // Channel-scoped indexed promotion (`channel_id, state, next_eligible_at`) so
  // a woken job immediately claims its own due parked URLs without waiting for
  // the 60s global sweep, while preserving browser-unavailable exclusions.
  const skipParkReasons = resolveSkippedCommunityParkReasons({
    localBrowserUnavailable: browserCapabilityIsUnavailable(),
    localChromiumEnabled: localChromiumFallbackEnabled(),
    remoteBrowserEnabled: remoteBrowserTierConfigFromEnv().enabled,
    bloodEnabled: bloodTierConfigFromEnv().enabled,
    bloodCoolingDown: isBloodTierCoolingDown(),
    moliEnabled: moliTierConfigFromEnv().enabled,
    moliCoolingDown: isMoliTierCoolingDown(),
    lightpandaEnabled: lightpandaTierConfigFromEnv().enabled,
    lightpandaCoolingDown: isLightpandaTierCoolingDown(),
  });
  await promoteDueCommunityWorkForChannel(channel.channel_id, db, 8, { skipParkReasons });

  const slice = await claimCommunityWorkSlice(channel.channel_id, db, 8);
  const deferred = (summary: Awaited<ReturnType<typeof communityWorkSummary>>) => {
    const nowMs = Date.now();
    const parsedMin = summary.minNextEligibleAt ? Date.parse(summary.minNextEligibleAt) : NaN;
    const rawRetryAt = Number.isFinite(parsedMin) ? parsedMin : nowMs + 5 * 60_000;
    const retryAt = skipParkReasons.length > 0 && rawRetryAt <= nowMs
      ? nowMs + 60_000
      : rawRetryAt;
    return Object.assign(
      new Error('Community acquisition ledger slice is waiting for capacity'),
      {
        code: COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE,
        retryable: true,
        retryAt,
      },
    );
  };

  if (slice.length === 0) {
    const summary = await communityWorkSummary(channel.channel_id, db);
    // A prior slice can leave a Discord validation check pending after all URL
    // work resolved. Do not close the batch without giving the legacy
    // validation path its bounded retry.
    const refreshed = await getChannelById(channel.channel_id);
    const urlWorkTerminal = summary.active === 0 && summary.parkedInfra + summary.parkedExternal === 0;
    // Validation may run only after URL work is terminal. A parked URL must keep
    // its backoff; handing the channel to the unrestricted legacy crawler here
    // would bypass the ledger's capacity parking.
    if (refreshed && urlWorkTerminal && communityValidationStillPending(refreshed, job)) return false;
    if (summary.total > 0 && urlWorkTerminal) {
      const ledgerRawDetails = rawDetails
        ?? (rawDetailsFromCommunityRetryPayload(refreshed || channel, job.payload) as DiscoveredChannelRaw | undefined);
      await settlePostAdmissionCommunityJob(refreshed || channel, job, ledgerRawDetails);
      await completeJob(job.id);
      return true;
    }
    throw deferred(summary);
  }

  const allowedUrls = new Set(slice.map(row => row.normalizedUrl));
  const seedUrls = slice.map(row => ({ url: row.url, surface: row.surface, leaseToken: row.leaseToken, priority: row.priority }));
  let inspectionResult: Awaited<ReturnType<typeof inspectAndValidateChannel>>;
  try {
    inspectionResult = await inspectAndValidateChannel(
      channel,
      rawDetails,
      false,
      false,
      false,
      {
        jobId: job.id,
        workerId: job.locked_by || null,
        attemptNumber: job.attempts,
        generation: job.reopen_generation,
        isRetryOwnedReacquire: true,
        clickOffsets: resolveInspectionClickOffsets(job.payload.clickOffsets),
      },
      {
        lane: 'RETRY',
        jobType: job.type,
        jobId: job.id,
        slicePass: Math.max(1, job.attempts || 1),
      },
      {
        allowedUrls,
        seedUrls,
        slicePass: Math.max(1, job.attempts || 1),
        urlOnlyRetry: true,
        youtubeDeadlineAt: youtubeDeadlineAt ?? (Date.now() + 30_000),
        stageTimer,
      },
    );
  } catch (error) {
    await releaseCommunityWorkSlice(slice, db, new Date(Date.now() + 60_000).toISOString());
    throw error;
  }

  try {
    await completeCommunityWorkSlice(channel.channel_id, slice, { db });
  } catch (error) {
    // Completion can fail after some rows were updated. Release only rows that
    // are still RUNNING; the stale sweep remains the final backstop.
    await releaseCommunityWorkSlice(slice, db, new Date(Date.now() + 60_000).toISOString());
    throw error;
  }
  const summary = await communityWorkSummary(channel.channel_id, db);
  if (summary.total > 0 && summary.active === 0 && summary.parkedInfra + summary.parkedExternal === 0) {
    const refreshed = await getChannelById(channel.channel_id);
    if ((inspectionResult && typeof inspectionResult === 'object' && inspectionResult.retryDirective)
      || (refreshed && communityValidationStillPending(refreshed, job))) {
      // Hand the unvalidated invite back to the legacy bounded validation
      // path; it must not be silently closed as a clean URL-ledger completion.
      await db.query(
        `UPDATE jobs SET payload=jsonb_set(payload,'{ledgerValidationPending}','true'::jsonb),updated_at=now() WHERE id=$1`,
        [job.id],
      );
      return false;
    }
    const ledgerRawDetails = rawDetailsFromCommunityRetryPayload(refreshed || channel, job.payload) as DiscoveredChannelRaw | undefined;
    await settlePostAdmissionCommunityJob(refreshed || channel, job, ledgerRawDetails);
    await completeJob(job.id);
    return true;
  }
  if (summary.active > 0) {
    // More URL work is pending. Reschedule the batch owner without consuming
    // its channel-level attempt; the per-URL ledger already charged only the
    // URLs that actually processed work.
    const rescheduled = await rescheduleJob(
      job.id,
      summary.minNextEligibleAt || new Date(Date.now() + 1_000).toISOString(),
      'Community acquisition ledger slice complete; rescheduled for remaining URL work',
      {
        workerId: job.locked_by || null,
        attemptNumber: job.attempts,
        generation: job.reopen_generation,
      },
    );
    if (!rescheduled) {
      console.warn('[CommunityAcquisition] ledger slice reschedule lost its claim; leaving recovery to the stale-claim sweep');
    }
    return true;
  }
  throw deferred(summary);
}

export async function processNextSearchJob(
  claimableOverride?: Array<ClaimableSearchJobType>,
  workerId = WORKER_ID
): Promise<boolean> {
  // Claim-critical recovery: release stale PROCESSING locks before attempting
  // a claim. Every other sweep (channel locks, investigation/community
  // recovery, provider-deferred projection, operational enrichment recovery,
  // Phase B reconciliation) runs on the dedicated scheduler interval in
  // operationalMaintenanceScheduler.ts, so it cannot serialize ahead of every
  // claim in every pool.
  await recoverStaleJobsIfDue();
  const pauseStates = await getQueuePauseStates();
  const claimableTypes: string[] = [];
  const semanticGateNeeded = !claimableOverride
    || claimableOverride.includes(CLASSIFICATION_JOB_TYPE)
    || claimableOverride.includes('PROCESS_DISCOVERED_CHANNEL')
    || claimableOverride.includes('ENRICH_CHANNEL');
  // Build the eligible route set from configuration, not from whatever rows
  // happen to exist: a healthy account that has never failed must keep the
  // lane claimable even while a sibling account is exhausted. The selection
  // mirrors the enrichment cooldown gate below, so an explicit Groq-only or
  // Gemini-free deployment never consults an ineligible provider's circuit.
  const geminiFreeSelectedForGate = semanticGateNeeded && shouldUseGeminiFreeSemantic();
  // Free-tier Gemini is also appended as a keyed fallback when another
  // provider is primary. If it is configured and not cooling, the semantic
  // chain still has a serving route even when every paid Gemini/Groq circuit
  // is open, so the claim gate must not park admission/classification.
  const geminiFreeFallbackForGate = semanticGateNeeded && !geminiFreeSelectedForGate
    && process.env.SEMANTIC_PROVIDER_FORCE_GEMINI !== 'true'
    && configuredGeminiFreeRoutes().length > 0;
  const semanticCapacityAccounts: Array<{ provider: 'gemini'; scopeKey: string }> = [];
  if (semanticGateNeeded && !geminiFreeSelectedForGate) {
    for (const route of configuredGeminiRoutes()) semanticCapacityAccounts.push({ provider: 'gemini', scopeKey: geminiRouteOrg(route) });
  }
  let freeFallbackAvailable: boolean | null = null;
  const freeTierFallbackHealthy = async (): Promise<boolean> => {
    if (!geminiFreeFallbackForGate) return false;
    if (freeFallbackAvailable === null) {
      freeFallbackAvailable = !(await isGeminiFreeSemanticCooldownActive()) && !geminiFreeCredentialExhausted();
    }
    return freeFallbackAvailable;
  };
  const freePrimaryServing = async (): Promise<boolean> =>
    !(await isGeminiFreeSemanticCooldownActive()) && !geminiFreeCredentialExhausted();
  const semanticRoutesCooling = async (): Promise<boolean> => {
    if (await freeTierFallbackHealthy()) return false;
    if (shouldUseGeminiFreeSemantic()) return !(await freePrimaryServing());
    const geminiBucketFullByOrg = async (): Promise<Map<string, boolean>> => {
      const now = Date.now();
      if (geminiBucketPressureCache && now - geminiBucketPressureCache.at < GEMINI_BUCKET_PRESSURE_CACHE_MS) {
        return geminiBucketPressureCache.value;
      }
      const value = new Map<string, boolean>();
      for (const route of configuredGeminiRoutes()) {
        const org = geminiRouteOrg(route);
        if (value.has(org)) continue;
        // Fail open: a bucket read failure must not stall discovery.
        const full = await isGeminiOrgBucketFull(org, now).catch(() => false);
        value.set(org, full);
      }
      geminiBucketPressureCache = { at: now, value };
      return value;
    };
    const geminiRoutes = configuredGeminiRoutes();
    const geminiCooling = geminiRoutes.length > 0
      ? await (async () => {
          const buckets = await geminiBucketFullByOrg();
          return allRoutesCoolingDown(await Promise.all(geminiRoutes.map(async route => {
            const org = geminiRouteOrg(route);
            return (await isGeminiOrgCooldownActive(org)) || buckets.get(org) === true;
          })));
        })()
      : await isGeminiSemanticCooldownActive();
    return geminiCooling;
  };
  let semanticCapacityCheck: Promise<boolean> | null = null;
  const semanticCapacity = async (): Promise<boolean> => {
    if (!semanticGateNeeded) return true;
    if (geminiFreeSelectedForGate) {
      return freePrimaryServing();
    } else if (await freeTierFallbackHealthy()) {
      return true;
    }
    // Non-mutating peek: this claim gate never passes a probe lease into the
    // claimed job handler, so acquiring a probe lease here would strand
    // PROBING leases that prevent recovery probes and healthy serving. Read
    // errors fail open to match the prior status helper so a transient or
    // pre-migration DB failure does not freeze discovery.
    if (!semanticCapacityCheck) {
      semanticCapacityCheck = peekSemanticCapacityAvailableCached(semanticCapacityAccounts).catch(error => {
        console.warn('[ProviderCapacity] Capacity peek failed; allowing claim:', String(error?.message || error));
        return true;
      });
    }
    return semanticCapacityCheck;
  };
  if (!pauseStates.searchJobs && (!claimableOverride || claimableOverride.includes('SEARCH_YOUTUBE'))) claimableTypes.push('SEARCH_YOUTUBE');
  if (!pauseStates.searchJobs && (!claimableOverride || claimableOverride.includes('MANUAL_SEARCH_PAGE'))) claimableTypes.push('MANUAL_SEARCH_PAGE');
  // ENRICH_CHANNEL: every such job runs the full evidence pipeline. Under the
  // default Gemini route, availability() returns AVAILABLE for
  // enrichment_stage >= 1, so when Gemini is rate-limited every claimed
  // ENRICH_CHANNEL job immediately defers via SEMANTIC_DEFERRED_RATE_PRESSURE,
  // creating a ~1Hz DEFER storm. This gate pauses ENRICH_CHANNEL claims
  // while the serving pool is cooling. Each provider account cools
  // independently: paid-Gemini claims consult every configured Gemini
  // account, and a stale cooldown on any idle route or exhausted account never
  // stalls the healthy ones. When paid Gemini is cooling on all accounts, a
  // healthy free-Gemini fallback still allows the claim so jobs can reach it.
  let enrichProbeOnly = false;
  let classificationCooldownNonAiOnly = false;
  const admissionModeActive = (await getAdmissionMode()) === 'ACTIVE';
  const admissionSemanticClaimable = admissionModeActive;
  if (!pauseStates.channelProcessing && (!claimableOverride || claimableOverride.includes('ENRICH_CHANNEL') || claimableOverride.includes(CLASSIFICATION_JOB_TYPE) || claimableOverride.includes('PROCESS_DISCOVERED_CHANNEL'))) {
    const geminiFreeSelected = shouldUseGeminiFreeSemantic();
    const geminiRoutes = !geminiFreeSelected ? configuredGeminiRoutes() : [];
    const geminiCooldownActive = geminiRoutes.length > 0
      ? allRoutesCoolingDown(await Promise.all(geminiRoutes.map(route => isGeminiOrgCooldownActive(geminiRouteOrg(route)))))
      : (!geminiFreeSelected ? await isGeminiSemanticCooldownActive() : false);
    const geminiFreeCooldownActive = geminiFreeSelected
      ? (await isGeminiFreeSemanticCooldownActive()) || geminiFreeCredentialExhausted()
      : false;
    const enrichmentFallbackHealthy = !geminiFreeSelected && geminiCooldownActive ? await freeTierFallbackHealthy() : false;
    const enrichmentFullyClaimable = enrichChannelClaimableDuringCooldown({ geminiFreeSelected, geminiCooldownActive, geminiFreeCooldownActive, freeTierFallbackHealthy: enrichmentFallbackHealthy });
    const nowMs = Date.now();
    const probeTimeAllowed = !enrichmentFullyClaimable && semanticCooldownProbeAllowed(lastSemanticCooldownEnrichProbeAt, nowMs);
    // Reserve the interval before awaiting the scan. Empty results and
    // concurrent workers must not re-run the probe query on every tick.
    if (probeTimeAllowed) lastSemanticCooldownEnrichProbeAt = nowMs;
    const probeStagesAvailable = probeTimeAllowed
      ? (await (await getDb()).query(`SELECT 1 FROM jobs
           WHERE type='ENRICH_CHANNEL' AND status='PENDING' AND run_after<=now()
             AND COALESCE((payload->>'enrichmentStage')::int,1)<=2
             AND NOT (COALESCE((payload->'candidate'->>'enrichmentStage')::int,0) >= COALESCE((payload->>'enrichmentStage')::int,1))
           LIMIT 1`)).rowCount
      : 0;
    const enrichmentProbe = probeTimeAllowed && probeStagesAvailable > 0;
    enrichProbeOnly = enrichmentProbe && !enrichmentFullyClaimable;
    if ((enrichmentFullyClaimable || enrichmentProbe) && await semanticCapacity() && (!claimableOverride || claimableOverride.includes('ENRICH_CHANNEL'))) {
      claimableTypes.push('ENRICH_CHANNEL');
      // Classification jobs require the semantic decision and remain gated
      // while every semantic route is cooling. ENRICH is allowed as a bounded
      // probe: stage-1/2 evidence is persisted before the semantic attempt, so
      // the next pass can resume without re-spending YouTube quota.
    }
    // Classification and process lanes are separate from ENRICH backfill, so
    // their own overrides must be accepted outside the ENRICH-only block.
    // Option A (deterministic-first, local-before-cloud): keep BOTH Stage 2
    // classification and discovery-overflow processing claimable during
    // semantic cooldowns, enforcing the per-job SQL filter so verified non-AI
    // handoffs AND channels already persisted as TRADING_CONFIRMED (by any
    // admitting provider) continue crawling immediately without waiting on AI.
    const wantsClassify = Boolean(claimableOverride?.includes(CLASSIFICATION_JOB_TYPE));
    const wantsProcess = Boolean(claimableOverride?.includes('PROCESS_DISCOVERED_CHANNEL'));
    if (wantsClassify || wantsProcess) {
      const classificationSemanticHealthy = !(await semanticRoutesCooling()) && await semanticCapacity();
      classificationCooldownNonAiOnly = !classificationSemanticHealthy;
      if (wantsClassify) claimableTypes.push(CLASSIFICATION_JOB_TYPE);
      if (wantsProcess) claimableTypes.push('PROCESS_DISCOVERED_CHANNEL');
    }
  }
  // Fix #1 (admission resilience): VERIFY jobs are claimable whenever
  // admission is active and channel processing is not paused, regardless of
  // semantic-provider health. Country, deterministic, Qwen-row and v13
  // stages need no external provider; semantic stages check capacity inside
  // verifyAdmissionCandidate and hold attempt-free instead of spending
  // calls (Guardrail 1). Semantic health no longer freezes the whole lane.
  if (!pauseStates.channelProcessing && admissionSemanticClaimable && (!claimableOverride || claimableOverride.includes('VERIFY_CHANNEL_ADMISSION'))) claimableTypes.push('VERIFY_CHANNEL_ADMISSION');
  if (!pauseStates.channelProcessing && (!claimableOverride || claimableOverride.includes('RESOLVE_STAGED_CANDIDATE'))) claimableTypes.push('RESOLVE_STAGED_CANDIDATE');
  if (!pauseStates.channelProcessing && claimableOverride?.includes('POST_APPROVAL_ENRICH')) claimableTypes.push('POST_APPROVAL_ENRICH');
  if (!pauseStates.channelProcessing && claimableOverride?.includes('FORCE_REVIEW_RESCAN')) claimableTypes.push('FORCE_REVIEW_RESCAN');
  if (canClaimCommunityRetry(claimableOverride, pauseStates.channelProcessing || pauseStates.discordValidation)) claimableTypes.push('RETRY_COMMUNITY_ACQUISITION');
  if(!claimableOverride||claimableOverride.includes('PERSISTENT_RESEARCH_EXTERNAL_PROVIDER')){const db=await getDb();const c=await db.query(`SELECT 1 FROM external_provider_adapter_controls WHERE mode IN('CANARY','ACTIVE') AND NOT paused AND NOT kill_switch LIMIT 1`);if(c.rowCount)claimableTypes.push('PERSISTENT_RESEARCH_EXTERNAL_PROVIDER');}
  if(!claimableOverride||claimableOverride.includes('INSPECT_PLAYLIST')){const db=await getDb();const c=await db.query(`SELECT mode,paused,kill_switch FROM acquisition_adapter_controls WHERE adapter_type='INSPECT_PLAYLIST'`);if(c.rows[0]?.mode==='CANARY'&&!c.rows[0].paused&&!c.rows[0].kill_switch)claimableTypes.push('INSPECT_PLAYLIST');}
  if(!claimableOverride||claimableOverride.includes('INSPECT_FEATURED_CHANNELS')){const db=await getDb();const c=await db.query(`SELECT 1 FROM acquisition_adapter_controls adapter JOIN creator_search_canary_control authority ON authority.singleton=true WHERE adapter.adapter_type='INSPECT_FEATURED_CHANNELS' AND adapter.mode='CANARY' AND NOT adapter.paused AND NOT adapter.kill_switch AND authority.enabled AND NOT authority.kill_switch AND authority.serving_authority_enabled AND authority.featured_channel_authority_enabled AND authority.featured_channel_rollout_basis_points>0`);if(c.rowCount)claimableTypes.push('INSPECT_FEATURED_CHANNELS');}
  // Relationship-canary expansion is always claimable so queued runs drain:
  // the worker itself returns KILLED with zero spend when the canary is
  // disabled or killed, which completes stale queued runs inertly instead of
  // leaving them pending to fire on a later re-enable. No new worker pool:
  // the type rides the existing tick lifecycle like the adapter canaries.
  // Default inertness is preserved because only explicitly queued
  // relationship jobs match this type — nothing else is claimed by it.
  if(!claimableOverride||claimableOverride.includes('RELATIONSHIP_CANARY_EXPANSION')){
    claimableTypes.push('RELATIONSHIP_CANARY_EXPANSION');
  }
  if (!claimableOverride || claimableOverride.includes('TERM_HARVEST')) {
    const db=await getDb();const control=await db.query(`SELECT paused FROM corpus_controls WHERE singleton=true`);
    if(control.rowCount&&!control.rows[0].paused)claimableTypes.push('TERM_HARVEST');
  }
  if(!claimableOverride||claimableOverride.includes('PROPOSE_CONCEPT_RESOLUTION')){const db=await getDb();const control=await db.query('SELECT resolution_paused FROM concept_graph_controls WHERE singleton=true');if(control.rowCount&&!control.rows[0].resolution_paused)claimableTypes.push('PROPOSE_CONCEPT_RESOLUTION');}
  if(!claimableOverride||claimableOverride.includes('OFFLINE_CANDIDATE_EVALUATION')){const db=await getDb();const control=await db.query('SELECT evaluation_paused,provider_access_allowed FROM offline_evaluation_controls WHERE singleton=true');if(control.rowCount&&!control.rows[0].evaluation_paused&&!control.rows[0].provider_access_allowed)claimableTypes.push('OFFLINE_CANDIDATE_EVALUATION');}
  if (!claimableOverride || claimableOverride.includes('SCORE_CANDIDATES') || claimableOverride.includes('AI_ADJUDICATE_CANDIDATE')) {
    const db=await getDb();const control=await db.query(`SELECT scoring_paused,ai_paused FROM candidate_scoring_controls WHERE singleton=true`);
    if(control.rowCount&&!control.rows[0].scoring_paused&&(!claimableOverride||claimableOverride.includes('SCORE_CANDIDATES')))claimableTypes.push('SCORE_CANDIDATES');
    if(control.rowCount&&!control.rows[0].ai_paused&&(!claimableOverride||claimableOverride.includes('AI_ADJUDICATE_CANDIDATE')))claimableTypes.push('AI_ADJUDICATE_CANDIDATE');
  }
  if (claimableTypes.length === 0) return false;

  const glmOperational = glmCascadeOperational();
  const browserBlockedRetryPatterns = browserCapabilityIsUnavailable() ? ['%BROWSER_RUNTIME_UNAVAILABLE%'] : undefined;
  const job = await claimNextJob(
    workerId,
    claimableTypes,
    browserBlockedRetryPatterns,
    ['RECONCILIATION_REQUIRED'],
    [...CORPUS_CLAIM_BUDGET_GUARDS, ...RESOLUTION_CLAIM_BUDGET_GUARDS],
    enrichProbeOnly,
    classificationCooldownNonAiOnly ? { nonAiOnly: true, admissionModeActive, glmOperational } : undefined,
  );
  if (!job) return false;
  const investigationId=String(job.payload?.investigationId||''),investigationStepId=String(job.payload?.investigationStepId||'');
  const traceId=String(job.payload?.traceId||'');
  return withExecutionTrace(traceId, async()=>{
  const heartbeat = setInterval(() => {
    heartbeatJob(job.id, workerId).catch(error => console.error(`[Queue Worker:${workerId}] Heartbeat failed:`, error));
    if(investigationId&&investigationStepId)heartbeatInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,workerId}).catch(error=>console.error(`[Investigation:${investigationId}] Heartbeat failed:`,error));
  }, 60_000);
  heartbeat.unref?.();

  try {
    // Establish durable provenance before any handler can reserve quota,
    // hydrate metadata, or open a provider request. Probe-origin jobs run
    // normally but every official call reserves from the independent probe
    // allocation. Resolve inside this try so a provenance read failure follows
    // the same failure lifecycle and job-specific cleanup as handler errors.
    const quotaOrigin = await resolveJobQuotaOrigin(job);
    if (quotaOrigin === 'UNKNOWN') {
      throw new OfficialYouTubeQuotaFenceError(
        quotaOrigin,
        `queueJob:${job.type}`,
        `job ${job.id} has no durable quota provenance`,
      );
    }
    return await runWithOfficialYouTubeQuotaOrigin(quotaOrigin, `queueJob:${job.type}`, async () => {
    if(investigationId&&investigationStepId&&!await startInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,attempt:job.attempts,workerId})){await completeJob(job.id);return true;}
    await recordExecutionStage('DISPATCHER','REACHED',{jobId:job.id,type:job.type});
    if(job.type==='RETRY_COMMUNITY_ACQUISITION'){
      const channel=await getChannelById(String(job.payload.channelId||''));
      if(!channel){await completeJob(job.id);return true;}
      const rawDetails=rawDetailsFromCommunityRetryPayload(channel,job.payload) as DiscoveredChannelRaw|undefined;
      if (job.payload?.gate3CrawlCompleted === true) {
        await settlePostAdmissionCommunityJob(channel, job, rawDetails);
        await completeJob(job.id);
        return true;
      }
      const stageTimer = createRetryStageTimer('pending', { jobId: job.id, channelId: channel.channel_id });
      try {
      const legacyRetryState = resolveLegacyRetryState(job.payload?.legacyRetryState);
      const legacyRetryBudget = resolveLegacyRetryBudget(process.env, legacyRetryState);
      // Finish any in-progress legacy deferred sweep before allowing ledger
      // ownership to materialize and close the job without those URLs.
      const hasPendingLegacyDeferred = legacyRetryState.deferredUrls.length > 0
        && legacyRetryState.sliceCount < legacyRetryBudget.maxSlices;
      // Phase 1: once the URL ledger exists, the channel job is a batch owner
      // and a bounded slice owns the actual crawl/attempt budget. A false
      // return means no ledger rows are available, so legacy behavior runs.
      const retryYoutubeDeadlineAt = Date.now() + 30_000;
      if (!hasPendingLegacyDeferred && await runCommunityLedgerRetrySlice(channel, job, rawDetails, stageTimer, retryYoutubeDeadlineAt)) return true;
      stageTimer.setMode('legacy');
      // job.attempts is the post-claim number matching this attempt's
      // job_attempts row; the marker call throws on a stale/recovered claim so
      // inspection never starts unmarked.
      // A RETRY_COMMUNITY_ACQUISITION job exists precisely to continue an
      // unresolved acquisition for the same channel: its inspection must
      // re-acquire rather than borrow its own incomplete coverage in a loop.
      // First-time inspections leave the flag unset and borrow normally.
      const legacyClaim = {
        workerId: job.locked_by || null,
        attemptNumber: job.attempts,
        generation: job.reopen_generation,
      };
      const inspectionResult=await inspectAndValidateChannel(
        channel,
        rawDetails,
        false,
        false,
        false,
        {jobId:job.id,workerId:job.locked_by||null,attemptNumber:job.attempts,generation:job.reopen_generation,isRetryOwnedReacquire:true,clickOffsets:resolveInspectionClickOffsets(job.payload.clickOffsets)},
        {lane:acquisitionLaneForJobType(job.type),jobType:job.type,jobId:job.id,slicePass:Math.max(1,legacyRetryState.sliceCount+1)},
        {
          legacyRetryBudget,
          stageTimer,
          youtubeDeadlineAt: retryYoutubeDeadlineAt,
          onLegacySeedProgress: async (progress: LegacyRetryProgress) => {
            // Crash-safe ordering: never durably mark newly completed URLs until
            // inspectAndValidateChannel finishes persisting observations and
            // admitting discovered candidates. Persist only deferredUrls mid-slice.
            const checkpointState = mergeLegacyRetryState(legacyRetryState, [], progress.deferredUrls, false);
            await persistLegacyRetryState(job.id, checkpointState, undefined, legacyClaim).catch(() => undefined);
          },
        },
      );
      const legacyProgress = inspectionResult && typeof inspectionResult === 'object' ? inspectionResult.inspection?.legacyRetryProgress : undefined;
      if (legacyProgress) {
        stageTimer.recordCounts({
          seedsAttempted: legacyProgress.seedsAttempted,
          seedsDeferred: legacyProgress.deferredUrls.length,
          pagesInspected: legacyProgress.pagesInspected,
          budgetHit: legacyProgress.budgetHit,
        });
        const persistenceOk = (inspectionResult && typeof inspectionResult === 'object' ? inspectionResult.candidatePersistenceOk : undefined) !== false;
        const nextState = mergeLegacyRetryState(
          legacyRetryState,
          persistenceOk ? legacyProgress.completedUrls : [],
          persistenceOk ? legacyProgress.deferredUrls : [...legacyProgress.completedUrls, ...legacyProgress.deferredUrls],
          true,
        );
        if (persistenceOk && shouldDeferLegacyRetrySlice(legacyRetryBudget, legacyProgress, nextState)) {
          // Merge legacyRetryState atomically onto the live payload inside
          // rescheduleJob's transaction so concurrent channelAdmission updates
          // (postAdmissionSettle, quotaOrigin, cachedMetadata, clickOffsets)
          // are never overwritten by the claim-time snapshot.
          const rescheduled = await rescheduleJob(
            job.id,
            new Date(Date.now() + 5_000).toISOString(),
            `Legacy retry slice completed ${legacyProgress.completedUrls.length} URL(s); rescheduled with ${nextState.deferredUrls.length} deferred URL(s)`,
            legacyClaim,
            undefined,
            { legacyRetryState: nextState },
          );
          if (!rescheduled) {
            console.warn('[CommunityAcquisition] legacy retry slice reschedule lost its claim; leaving recovery to the stale-claim sweep');
          }
          return true;
        }
        // Clear state once the full legacy URL list has been swept so any later
        // full retry attempt can re-acquire unresolved URLs; preserve state when
        // deferred URLs remain after hitting the zero-progress/maxSlices guard.
        await persistLegacyRetryState(
          job.id,
          nextState.deferredUrls.length === 0 ? { completedUrls: [], deferredUrls: [], sliceCount: 0 } : nextState,
          undefined,
          legacyClaim,
        ).catch(() => undefined);
      }
      // The retry worker replaces this inspection result with a bare error
      // below. Lift the execution counters now so the shadow classifier can
      // distinguish a post-work browser/runtime failure from an unstarted
      // capacity wait after the observation rows are out of scope. Attaching
      // only this evidence property leaves the retry decision untouched.
      const inspectionAcquisitionEvidence=inspectionResult&&typeof inspectionResult==='object'
        ?acquisitionEvidenceFromObservations(inspectionResult.inspection?.acquisitionOutcomes)
        :undefined;
      // Attempt-free deferral is reserved for capacity/browser signals where no
      // real acquisition was attempted (browser runtime unavailable). Genuine
      // acquisition failures (COMMUNITY_REQUIRED) consumed a real inspection
      // run and must consume one durable attempt via the normal failure path
      // below, so retries progress and eventually terminate instead of looping
      // forever at attempts=0 with ever-growing execution counts.
      const directive=inspectionResult?inspectionResult.retryDirective:undefined;
      if(directive?.attemptFree&&directive.retryReason===COMMUNITY_RETRY_REASON.BROWSER_RUNTIME_UNAVAILABLE){
        const deferred=Object.assign(new Error(`Community acquisition deferred: ${directive.reason}`),{code:directive.code,retryable:true,retryAt:directive.retryAt,...(inspectionAcquisitionEvidence?{acquisitionEvidence:inspectionAcquisitionEvidence}:{})});
        // Observability for the dominant saturation-deferral path: the
        // RENDERED_FALLBACK_SATURATED class rejects before admission, so this
        // deferral proves no acquisition work started and stays attempt-free.
        if(String(directive.reason||'').includes('RENDERED_FALLBACK_SATURATED'))bumpCommunitySaturationDeferral();
        throw deferred;
      }
      const refreshed=await getChannelById(channel.channel_id);
      // Suppression-owned completion: no active retry directive exists
      // because deterministic-tail suppression deliberately took retry
      // ownership away. Completing normally instead of re-entering the same
      // work through the generic unresolved-failure path below.
      // Browser-capacity attempt-free deferral throws above and is untouched.
      if(shouldCompleteSuppressedRetryJob(inspectionResult,refreshed?.scan_status)){
        await settlePostAdmissionCommunityJob(refreshed||channel,job,rawDetails);
        await completeJob(job.id);
        return true;
      }
      const outstandingRetryDirective=inspectionResult&&typeof inspectionResult==='object'&&Boolean(inspectionResult.retryDirective);
      if(refreshed?.scan_status==='FAILED'||refreshed?.scan_status==='FAILED_PERMANENT'||outstandingRetryDirective
        ||(refreshed&&communityValidationStillPending(refreshed,job))){
        throw Object.assign(
          new Error('Retryable community acquisition remains unresolved'),
          inspectionAcquisitionEvidence?{acquisitionEvidence:inspectionAcquisitionEvidence}:{},
        );
      }
      await settlePostAdmissionCommunityJob(refreshed||channel,job,rawDetails);
      await completeJob(job.id);return true;
      } finally {
        emitRetryStageTiming(stageTimer.finish());
      }
    }
    if(job.type==='TERM_HARVEST'){await processTermHarvestJob(job);return true;}
    if(job.type==='SCORE_CANDIDATES'){await processCandidateScoringJob(job);return true;}
    if(job.type==='AI_ADJUDICATE_CANDIDATE'){await processAiAdjudicationJob(job);return true;}
    if(job.type==='PROPOSE_CONCEPT_RESOLUTION'){await processConceptResolutionJob(job);return true;}
    if(job.type==='OFFLINE_CANDIDATE_EVALUATION'){await processOfflineEvaluationJob(job);return true;}
    if(job.type==='PERSISTENT_RESEARCH_EXTERNAL_PROVIDER'){await processStructuredProviderJob(job,recordExternalNominations);return true;}
    if(job.type==='RESOLVE_STAGED_CANDIDATE'){
      await processPendingStagedCandidates();
      await completeJob(job.id);
      return true;
    }
    if(job.type==='COUNTRY_BOUNDARY_REPROCESS'){
      await processCountryBoundaryReprocessJob(job);
      await completeJob(job.id);
      return true;
    }
    if(job.type==='PROCESS_DISCOVERED_CHANNEL'){
      const p=job.payload as any;
      const channelId=String(p.channelId||p.raw?.channelId||p.candidate?.channelId||'');
      const targetCountry=String(p.targetCountry||'');
      await assertCountryAllowed(targetCountry, `discovery_overflow_worker:${job.id}`);
      if (await maybeRouteConfirmedChannelToGate3Crawl({
        channelId,
        candidate: p.raw || p.candidate,
        source: p.source as DiscoverySource,
        queryRunId: typeof p.queryRunId === 'string' ? p.queryRunId : undefined,
        pageNumber: typeof p.pageNumber === 'number' ? p.pageNumber : undefined,
        admissionDecisionId: typeof p.admissionDecisionId === 'string' ? p.admissionDecisionId : undefined,
        nonAiCooldown: classificationCooldownNonAiOnly,
      })) {
        const confirmedChannel = await getChannelById(channelId);
        await reconcileClassificationResult({
          channelId,
          jobId: job.id,
          channel: confirmedChannel,
          outcome: null,
          persisted: Boolean(confirmedChannel),
        });
        await completeJob(job.id);
        return true;
      }
      const outcome=await processDiscoveredChannelContained(p.raw || p.candidate, targetCountry, p.source as DiscoverySource, {
        admissionBypass: true,
        forceExtraction: p.forceExtraction === true || isRepairEligibleRetry(job),
        jobId: job.id,
        runId: typeof p.queryRunId === 'string' ? p.queryRunId : undefined,
        lane: 'DISCOVERY',
        jobType: job.type,
        renderedFallbackMaxWaitMs: classificationRenderedFallbackMaxWaitMs(),
      });
      if (!outcome) {
        // A contained probe refusal is replayed by a durable ENRICH job. The
        // sighting must stay pending until that replay produces the real
        // outcome; do not overwrite it with a false "not persisted" verdict.
        await completeJob(job.id);
        return true;
      }
      const channel=outcome.channelRecord || await getChannelById(channelId);
      await reconcileClassificationResult({
        channelId,
        jobId: job.id,
        channel,
        outcome,
        persisted: Boolean(channel && outcome?.persisted),
      });
      await completeJob(job.id);
      return true;
    }
    if(job.type==='INSPECT_PLAYLIST'){await processPlaylistInspectionJob(job,(raw,country,source)=>processDiscoveredChannelContained(raw,country,source,{lane:'DISCOVERY',jobType:job.type,jobId:job.id}));return true;}
    if(job.type==='INSPECT_FEATURED_CHANNELS'){await processFeaturedChannelInspectionJob(job,(raw,country,source)=>processDiscoveredChannelContained(raw,country,source,{lane:'DISCOVERY',jobType:job.type,jobId:job.id}));return true;}
    if(job.type==='RELATIONSHIP_CANARY_EXPANSION'){
      await handleRelationshipCanaryExpansionJob(job, undefined, { workerId, attemptNumber: job.attempts });return true;
    }
    if (job.type === 'POST_APPROVAL_ENRICH' || job.type === 'FORCE_REVIEW_RESCAN') {
      const channelId=String(job.payload.channelId||'');
      const before=await getChannelById(channelId);
      if(!before) { await completeJob(job.id); return true; }
      const result=await triggerManualRecheck(channelId, true, true, {
        lane: job.type==='POST_APPROVAL_ENRICH'?'ENRICHMENT':'MANUAL',
        jobType: job.type,
        jobId: job.id,
      });
      if(!result.success){
        // A policy skip is a handled outcome, not a failure: complete the job
        // instead of consuming bounded retry attempts. Other policy refusals
        // (e.g. country exclusion) keep the existing failure taxonomy.
        if(result.code==='MANUAL_RESCAN_LOW_AUDIENCE_SKIP'){await completeJob(job.id);return true;}
        // Preserve the provider/admission taxonomy so capacity/transient
        // failures defer attempt-free with their retry schedule, while genuine
        // failures consume one bounded attempt and eventually project a
        // truthful terminal state. A plain Error would erase that distinction.
        const probeControl=result.probeQuotaExceeded===true||result.probeQuotaDisabled===true||result.probeQuotaUnavailable===true;
        const typedTransient=result.retryable===true
          &&(probeControl||['TIMEOUT','CANCELLED','RATE_LIMIT','TRANSIENT','CREDENTIALS_EXHAUSTED'].includes(String(result.errorClass||'')));
        throw Object.assign(new Error(result.message),{
          code:result.code,
          retryable:typedTransient,
          errorClass:typedTransient?result.errorClass:undefined,
          retryAt:typedTransient?result.retryAt:undefined,
          retryAfterMs:typedTransient?result.retryAfterMs:undefined,
          ...(result.probeQuotaExceeded===true?{probeQuotaExceeded:true}:{}),
          ...(result.probeQuotaDisabled===true?{probeQuotaDisabled:true}:{}),
          ...(result.probeQuotaUnavailable===true?{probeQuotaUnavailable:true}:{})
        });
      }
      const refreshed=await getChannelById(channelId);
      if(refreshed && job.type==='POST_APPROVAL_ENRICH') {
        // Human approval remains authoritative; learning is delayed until this
        // post-approval metadata/Discord inspection has completed successfully.
        refreshed.trading_status='TRADING_CONFIRMED';
        const text=refreshed.inspection_trail?.map(step=>step.details||'').join(' ')||'';
        const quality=calculateCreatorQualityScore(refreshed,[refreshed.channel_name],text);
        refreshed.quality_score=quality.score; refreshed.quality_breakdown=quality.breakdown;
        await upsertChannel(refreshed);
        if(quality.score>=55) {
          // Provenance: titles here are the channel name (already a CHANNEL_NAME
          // source) and the description is inspection-trail prose — neither is
          // YouTube metadata, so both are excluded from provenance evidence.
          await extractVocabularyFromCreator(refreshed,[refreshed.channel_name],text,true,result.languageContext,undefined,{ videoTitlesAreMetadata: false, descriptionIsMetadata: false });
          const db=await getDb();
          await db.query(`UPDATE extracted_vocabulary_sources SET provenance='HUMAN_APPROVED',eligible_after_enrichment=true WHERE channel_id=$1`,[channelId]);
          await enqueueTermHarvest({channelId,text,lineage:'HUMAN_APPROVED',approved:true});
        }
      }
      await completeJob(job.id); return true;
    }
    if (job.type === ADMISSION_VERIFICATION_JOB_TYPE) {
      await processAdmissionVerificationJob(job);
      await completeJob(job.id);
      return true;
    }
    if (job.type === CLASSIFICATION_JOB_TYPE) {
      await processClassificationJob(job, { nonAiCooldown: classificationCooldownNonAiOnly });
      await completeJob(job.id);
      return true;
    }
    if (job.type === 'MANUAL_SEARCH_PAGE') {
      const sessionId = String(job.payload.sessionId || '');
      try {
        const session = await getManualSearchSession(sessionId);
        if (!session) throw new Error(`Manual search session ${sessionId} no longer exists.`);
        if (session.status === 'CANCEL_REQUESTED') { await cancelManualSearch(sessionId); await completeJob(job.id); return true; }
        if (session.status !== 'RUNNING') { await completeJob(job.id); return true; }
        await executeManualSearchPage(sessionId, Number(job.payload.pageNumber), String(job.payload.pageToken || '') || null, Number(job.payload.variantIndex || 0), job.id);
        await completeJob(job.id);
      } catch (error) {
        throw error;
      }
      return true;
    }
    if (job.type === 'ENRICH_CHANNEL') {
      const evidenceStartedAt=Date.now(),evidenceDecisionId=String(job.payload.evidenceAcquisitionDecisionId||'');
      const { channelId, targetCountry, source, candidate } = job.payload as {
        channelId: string;
        targetCountry: string;
        source: DiscoverySource;
        candidate: DiscoveredChannelRaw;
        enrichmentStage?:number;
        queryRunId?:string;
      };
      const enrichmentStage=Math.min(3,Math.max(1,Number(job.payload.enrichmentStage||1))) as 1|2|3;
      candidate.adjudicatorDeferralAttempts=Number(job.payload.adjudicatorDeferralAttempts||candidate.adjudicatorDeferralAttempts||0)||undefined;
      candidate.adjudicatorFirstDeferredAt=typeof job.payload.adjudicatorFirstDeferredAt==='string'?job.payload.adjudicatorFirstDeferredAt:candidate.adjudicatorFirstDeferredAt;
      if(investigationId)candidate.investigationId=investigationId;
      await assertCountryAllowed(targetCountry, `enrichment_worker:${job.id}`);
      // A contained probe refusal defers the original discovery pipeline, not
      // an enrichment-only retry. Replay discovery before the enrichment
      // eligibility gate: discovery may revisit an existing TRADING_CONFIRMED
      // row with UNCERTAIN country evidence, or an aged machine NON_TRADING
      // row, and those rows would otherwise complete here without doing the
      // deferred work.
      if (job.payload.probeDeferredDiscovery === true) {
        await processDiscoveredChannel(candidate, targetCountry, source, {
          forceExtraction: job.payload.forceExtraction === true || isRepairEligibleRetry(job),
          jobId: job.id,
          runId: typeof job.payload.queryRunId === 'string' ? job.payload.queryRunId : undefined,
          // This branch replays the deferred discovery pipeline, not an
          // enrichment-only retry: keep it in the DISCOVERY lane so the
          // admission governor's floor sees the real demand.
          lane: 'DISCOVERY',
          jobType: job.type,
        });
        await completeJob(job.id);
        return true;
      }
      const channel = await getChannelById(channelId);
      // REJECTED rows are terminal for every pipeline (isTerminalState) and
      // are additionally guarded explicitly here (P2) so a future terminal
      // state change can never let an excluded creator spend enrichment quota.
      if (!channel || channel.country_status === 'REJECTED' || channel.scan_status === 'INTAKE_DEFERRED' || isTerminalState(channel) || (channel.trading_status !== 'UNCERTAIN' && !(channel.trading_status === 'TRADING_CONFIRMED' && channel.scan_status === 'ENRICHMENT_PENDING'))) {
        // Retry repair: a retried ENRICH job replays vocabulary extraction so a
        // save that failed after its observation committed cannot strand rows
        // behind this early completion (same bars as the ingestion helper).
        // Repair failures propagate to failJob (bounded retry) rather than
        // completing with rows still missing.
        if (channel && isRepairEligibleRetry(job)) {
          await replayVocabularyForRetry(channel, candidate, source, true);
        }
        if(evidenceDecisionId)await recordEvidenceActionOutcome({decisionId:evidenceDecisionId,jobId:job.id,attempt:job.attempts,status:'SKIPPED',resultingStatus:channel?.trading_status,providerCost:0,latencyMs:Date.now()-evidenceStartedAt,reasonCode:'CASE_NO_LONGER_ELIGIBLE'}).catch(()=>undefined);
        if(investigationId&&investigationStepId)await completeInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,resultingStatus:channel?.trading_status||'POLICY_REJECTED',output:{reason:channel?'CASE_NO_LONGER_ELIGIBLE':'CHANNEL_MISSING'}});
        await completeJob(job.id);
        return true;
      }

      // Creator-country claim gate: a stored CONFIRMED creator country that is
      // excluded must stop enrichment before ENRICHING is stamped and before
      // quota is reserved. LIKELY and below stay fail-open, matching the
      // existing Gate-1 authority semantics (only confirmed-level evidence
      // rejects). The claim-time assertCountryAllowed above covers only the
      // discovery target country, never the creator country.
      if (channel.country_status === 'CONFIRMED' && channel.country) {
        const creatorExclusion = await getCountryExclusion(channel.country);
        const claimBlock = shouldBlockEnrichClaimForCountry(channel.country_status, channel.country, creatorExclusion);
        if (claimBlock) {
          const claimNow = new Date().toISOString();
          applyGate1CountryRejectionToExisting(
            channel,
            {
              creatorCountry: channel.country,
              score: channel.confidence_score,
              validationStep: {
                step: 'COUNTRY_VALIDATION',
                title: `Country Validation (${channel.country})`,
                status: 'REJECTED',
                details: `${channel.country} is excluded by policy: ${claimBlock.reason}. Detected at ENRICH_CHANNEL claim for job ${job.id}; enrichment cancelled before quota spend.`,
                timestamp: claimNow,
              },
              now: claimNow,
            },
            candidate
          );
          await upsertChannel(channel);
          console.warn(JSON.stringify({event:'excluded_channel_blocked',channelId,targetCountry,detectedCountry:channel.country,reason:claimBlock.reason,context:`enrichment_claim:${job.id}`,timestamp:claimNow}));
          if(evidenceDecisionId)await recordEvidenceActionOutcome({decisionId:evidenceDecisionId,jobId:job.id,attempt:job.attempts,status:'SKIPPED',resultingStatus:channel.trading_status,providerCost:0,latencyMs:Date.now()-evidenceStartedAt,reasonCode:'COUNTRY_POLICY_CHANGED'}).catch(()=>undefined);
          if(investigationId&&investigationStepId)await completeInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,resultingStatus:'POLICY_REJECTED',output:{reason:'COUNTRY_POLICY_CHANGED'}});else await completeJob(job.id);
          return true;
        }
      }

      channel.scan_status = 'ENRICHING';
      channel.scan_attempts = job.attempts;
      await upsertChannel(channel);
      // Reserve before the claim-time hydration below so a quota-exhausted
      // claim throws here without spending the 1-unit metadata fetch.
      // Reservation is not consumption: skip paths below release it.
      const dailyBudget = getDailyYouTubeQuotaBudget();
      const enrichmentPercent = Number(await getAppSetting('discovery_enrichment_quota_percent', process.env.DISCOVERY_ENRICHMENT_QUOTA_PERCENT || '10'));
      const candidateAlreadyEnriched=Number(candidate.enrichmentStage||0)>=enrichmentStage;
      // Actual request costs after the uploads-playlist optimization (1 unit
      // per list call): stage 1 = channels.list (1) + playlistItems.list (1);
      // stage 2 adds playlist search (100) + videos.list (1). Checkpoints are
      // per-invocation locals, so every stage-2 job re-runs the stage-1
      // requests first: reserve the true maximum (2 / 103), never the
      // pre-optimization 101/202 totals that could reject a 2-unit job.
      const enrichmentQuotaUnits=candidateAlreadyEnriched?0:(enrichmentStage>=2?103:2);
      let quotaReserved=false;
      let acquisitionPersisted=candidateAlreadyEnriched;
      if(!candidateAlreadyEnriched){
        quotaReserved=await tryReserveQuota({
          operationType:'ENRICH_CHANNEL',operationId:job.id,allocation:'ENRICHMENT',
          units:enrichmentQuotaUnits,dailyBudget,allocationPercent:enrichmentPercent
        });
        if(!quotaReserved)throw new QuotaAllocationExhaustedError('ENRICHMENT');
      }
      // Claim-time low-audience gate: the scheduler may have queued enrichment
      // before a numeric count was available (handle-shaped or missing stored
      // values fail open at schedule time). The enrichment allocation is
      // already reserved above, so a quota-exhausted claim never reaches the
      // 1-unit metadata fetch below. A hydrated known-low count skips
      // enrichment with the same SKIPPED_LOW_AUDIENCE projection as the
      // Phase-7 gate and releases the reservation unconsumed.
      // A stale queued candidate must not override the stored row: skip when
      // EITHER the candidate or the stored count is known-low. Hydration runs
      // only when both are unavailable.
      const claimCandidateGate = evaluateLowAudienceGate(candidate.subscriberCount ?? undefined);
      const claimStoredGate = evaluateLowAudienceGate(channel.subscriber_count ?? undefined);
      let claimAudienceGate = claimCandidateGate.shouldSkipDeepEnrichment ? claimCandidateGate : claimStoredGate;
      let claimHydrationUnits = 0;
      let claimHydrationChanged = false;
      let claimMetadataFailed = false;
      let claimPublicAboutAttempted = false;
      let claimHydratedSubscriberCount: string | undefined;
      const claimHydrationAt = new Date().toISOString();
      if (claimAudienceGate.reasonCode === 'SUBSCRIBER_COUNT_UNAVAILABLE' && claimCandidateGate.reasonCode === 'SUBSCRIBER_COUNT_UNAVAILABLE') {
        const beforeSub = candidate.subscriberCount;
        const beforeDesc = candidate.description;
        const beforeLoc = candidate.locationTag;
        const beforeLinks = [...(candidate.channelLinks || [])];
        try {
          const hydrated = await fetchYouTubeChannelCountryMetadata(channelId, candidate);
          if (hydrated.subscriberCount && hydrated.subscriberCount !== candidate.subscriberCount) {
            candidate.subscriberCount = hydrated.subscriberCount;
            claimHydratedSubscriberCount = hydrated.subscriberCount;
            claimAudienceGate = evaluateLowAudienceGate(hydrated.subscriberCount);
          }
          if (hydrated.description) candidate.description = hydrated.description;
          if (hydrated.locationTag) candidate.locationTag = hydrated.locationTag;
          candidate.countryMetadataStatus = hydrated.countryMetadataStatus;
          candidate.countryMetadataCheckedAt = hydrated.countryMetadataCheckedAt;
          // A successful official metadata call spends 1 quota unit: attribute
          // it on skip outcomes below instead of reporting zero cost.
          if (hydrated.countryMetadataStatus === 'AVAILABLE_DECLARED' || hydrated.countryMetadataStatus === 'AVAILABLE_NOT_DECLARED') claimHydrationUnits = 1;
          // Country revalidation triggers only on creator-evidence changes
          // (hidden-subscriber hydration can still deliver new country
          // evidence via description/location/links); a bare metadata-status
          // flip carries no country evidence and must not trigger it.
          const afterLinks = candidate.channelLinks || [];
          const linksChanged = afterLinks.length !== beforeLinks.length
            || afterLinks.some((link, index) => link !== beforeLinks[index]);
          claimHydrationChanged =
            candidate.subscriberCount !== beforeSub ||
            candidate.description !== beforeDesc ||
            candidate.locationTag !== beforeLoc ||
            linksChanged;
        } catch {
          claimMetadataFailed = true;
          // Hydration unavailable (no keys, quota, network): fall through to
          // the keyless public About source below.
        }
        const storedAttempts = Number(channel.public_about_attempts || 0);
        if (claimAudienceGate.reasonCode === 'SUBSCRIBER_COUNT_UNAVAILABLE'
          && (claimMetadataFailed || candidate.countryMetadataStatus === 'UNAVAILABLE')
          && storedAttempts < 2) {
          // The Data API is unavailable or has no count (e.g. a hidden
          // statistic). The public About/header text carries the same count
          // without spending quota, so a queued channel can still be gated
          // instead of reaching deep enrichment on unknown audience.
          claimPublicAboutAttempted = true;
          const beforePublicSub = candidate.subscriberCount;
          const beforePublicDesc = candidate.description;
          const beforePublicLinks = [...(candidate.channelLinks || [])];
          try {
            const liveAbout = await fetchLiveYouTubeChannelData(channel.youtube_url, undefined, fetch, { callerClass: 'enrichment' });
            (candidate as any).publicAboutCheckedAt = claimHydrationAt;
            (candidate as any).publicAboutAttempts = storedAttempts + 1;
            if (liveAbout && applyPublicAboutToCandidate(candidate, liveAbout)) {
              (candidate as any).publicAboutStatus = 'ATTEMPTED_SUCCEEDED';
              claimAudienceGate = evaluateLowAudienceGate(candidate.subscriberCount);
              if (candidate.subscriberCount !== beforePublicSub) {
                claimHydratedSubscriberCount = candidate.subscriberCount;
              }
              const afterPublicLinks = candidate.channelLinks || [];
              const linksChanged = afterPublicLinks.length !== beforePublicLinks.length
                || afterPublicLinks.some((link, index) => link !== beforePublicLinks[index]);
              claimHydrationChanged =
                claimHydrationChanged ||
                candidate.subscriberCount !== beforePublicSub ||
                candidate.description !== beforePublicDesc ||
                linksChanged;
            } else {
              (candidate as any).publicAboutStatus = liveAbout ? 'ATTEMPTED_EMPTY' : 'ATTEMPTED_FAILED';
            }
          } catch {
            (candidate as any).publicAboutStatus = 'ATTEMPTED_FAILED';
            // Public About is an evidence fallback; provider hydration remains
            // the authoritative path when it is available.
          }
        }
      }
      // Persist the attempt state even when the page yielded no count so a
      // retrying job cannot repeat the same public fetch forever. A keyless
      // count is persisted for dashboard visibility, but never over a stored
      // known-low value the claim gate is about to skip on.
      let persistClaimHydration = false;
      if (claimPublicAboutAttempted) {
        channel.public_about_status = (candidate as any).publicAboutStatus || channel.public_about_status;
        channel.public_about_checked_at = (candidate as any).publicAboutCheckedAt || channel.public_about_checked_at;
        channel.public_about_attempts = (candidate as any).publicAboutAttempts ?? channel.public_about_attempts;
        persistClaimHydration = true;
      }
      if (!claimStoredGate.shouldSkipDeepEnrichment) {
        const subscriberCount = claimHydratedSubscriberCount ?? candidate.subscriberCount;
        if (subscriberCount && subscriberCount !== channel.subscriber_count) {
          channel.subscriber_count = subscriberCount;
          persistClaimHydration = true;
        }
      }
      if (persistClaimHydration) await upsertChannel(channel);
      // Hydration may have upgraded an UNCERTAIN creator into a CONFIRMED
      // excluded country. Re-run the existing Gate-1 validation on the
      // hydrated candidate: a REJECTED result projects onto the row, releases
      // the reservation unconsumed, and consumes the job with zero quota
      // spend. Non-rejected results fall through unchanged (fail-open).
      if (claimHydrationChanged) {
        const claimCountryVal = await validateChannelCountry({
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
        const claimCreatorCountry = claimCountryVal.detectedCreatorCountry || null;
        if (claimCountryVal.status === 'REJECTED' && claimCreatorCountry) {
          const claimNow = new Date().toISOString();
          applyGate1CountryRejectionToExisting(
            channel,
            {
              creatorCountry: claimCreatorCountry,
              score: claimCountryVal.score,
              validationStep: {
                step: 'COUNTRY_VALIDATION',
                title: `Country Validation (${claimCreatorCountry})`,
                status: 'REJECTED',
                details: `${claimCountryVal.decisionLogs}\nDetected at ENRICH_CHANNEL claim after hydration for job ${job.id}; enrichment cancelled before quota spend.`,
                timestamp: claimNow,
              },
              now: claimNow,
            },
            candidate
          );
          await upsertChannel(channel);
          if(candidateAlreadyEnriched)await finishQuotaReservation('ENRICH_CHANNEL',job.id,true);
          else if(quotaReserved)await finishQuotaReservation('ENRICH_CHANNEL',job.id,false);
          console.warn(JSON.stringify({event:'excluded_channel_blocked',channelId,targetCountry,detectedCountry:claimCreatorCountry,reason:claimCountryVal.rejectionReason,context:`enrichment_claim_hydrated:${job.id}`,timestamp:claimNow}));
          if(evidenceDecisionId)await recordEvidenceActionOutcome({decisionId:evidenceDecisionId,jobId:job.id,attempt:job.attempts,status:'SKIPPED',resultingStatus:channel.trading_status,providerCost:claimHydrationUnits,latencyMs:Date.now()-evidenceStartedAt,reasonCode:'COUNTRY_POLICY_CHANGED'}).catch(()=>undefined);
          if(investigationId&&investigationStepId)await completeInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,resultingStatus:'POLICY_REJECTED',output:{reason:'COUNTRY_POLICY_CHANGED'}});else await completeJob(job.id);
          return true;
        }
      }
      if (claimAudienceGate.shouldSkipDeepEnrichment) {
        const claimNow = new Date().toISOString();
        const claimCountText = (claimAudienceGate === claimStoredGate ? channel.subscriber_count : candidate.subscriberCount) ?? channel.subscriber_count ?? candidate.subscriberCount;
        channel.subscriber_count = claimCountText;
        channel.scan_status = 'SKIPPED_LOW_AUDIENCE';
        channel.last_checked = claimNow;
        channel.inspection_trail = [...(channel.inspection_trail || []), {
          step: 'BIO',
          title: 'Low-Audience Budget Gate',
          status: 'SKIPPED',
          details: `Subscribers: ${claimCountText} (< 30). Stored and skipped deep enrichment.`,
          timestamp: claimNow,
        }];
        await upsertChannel(channel);
        if(candidateAlreadyEnriched)await finishQuotaReservation('ENRICH_CHANNEL',job.id,true);
        else if(quotaReserved)await finishQuotaReservation('ENRICH_CHANNEL',job.id,false);
        if(evidenceDecisionId)await recordEvidenceActionOutcome({decisionId:evidenceDecisionId,jobId:job.id,attempt:job.attempts,status:'SKIPPED',resultingStatus:channel.trading_status,providerCost:claimHydrationUnits,latencyMs:Date.now()-evidenceStartedAt,reasonCode:'LOW_AUDIENCE_SKIP'}).catch(()=>undefined);
        if(investigationId&&investigationStepId)await completeInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,resultingStatus:channel.trading_status,output:{reason:'LOW_AUDIENCE_SKIP'}});else await completeJob(job.id);
        return true;
      }
      try {
        const enriched=candidateAlreadyEnriched?candidate:await fetchYouTubeChannelEnrichment(channelId,candidate,enrichmentStage,async additionalUnits=>{
          const toppedUp=await topUpQuotaReservation({
            operationType:'ENRICH_CHANNEL',operationId:job.id,allocation:'ENRICHMENT',
            additionalUnits,dailyBudget,allocationPercent:enrichmentPercent
          });
          if(!toppedUp)throw new QuotaAllocationExhaustedError('ENRICHMENT');
        });
        // Hydration returns a fresh candidate. Carry the adjudicator retry
        // bookkeeping across it so the next deferral increments the same
        // durable attempt record instead of restarting at one.
        enriched.adjudicatorDeferralAttempts=candidate.adjudicatorDeferralAttempts;
        enriched.adjudicatorFirstDeferredAt=candidate.adjudicatorFirstDeferredAt;
        if(!candidateAlreadyEnriched){
          const db=await getDb();
          await db.query(`UPDATE jobs SET payload=jsonb_set(payload,'{candidate}',$2::jsonb,true),updated_at=now() WHERE id=$1`,[job.id,JSON.stringify(enriched)]);
          acquisitionPersisted=true;
          await finishQuotaReservation('ENRICH_CHANNEL',job.id,true);
          quotaReserved=false;
        } else {
          // Idempotently reconcile a reservation left RESERVED if a prior worker
          // crashed after persisting the paid enrichment payload.
          await finishQuotaReservation('ENRICH_CHANNEL',job.id,true);
        }
        const pipelineOutcome=await processChannelThroughPipeline(enriched,targetCountry,source,false,true,{forceExtraction:isRepairEligibleRetry(job),jobId:job.id,runId:typeof job.payload.queryRunId==='string'?job.payload.queryRunId:undefined,lane:'ENRICHMENT',jobType:job.type});
        if(evidenceDecisionId)await recordEvidenceActionOutcome({decisionId:evidenceDecisionId,jobId:job.id,attempt:job.attempts,status:'SUCCEEDED',resultingStatus:pipelineOutcome.tradingStatus,providerCost:enrichmentQuotaUnits,latencyMs:Date.now()-evidenceStartedAt,reasonCode:pipelineOutcome.tradingStatus==='UNCERTAIN'||pipelineOutcome.tradingStatus==='NEEDS_REVIEW'?'EVIDENCE_DID_NOT_RESOLVE':'DECISION_RESOLVED'}).catch(()=>undefined);
        if(quotaReserved)await finishQuotaReservation('ENRICH_CHANNEL',job.id,true);
        if(investigationId&&investigationStepId)await completeInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,resultingStatus:pipelineOutcome.tradingStatus,output:{channelId:pipelineOutcome.channelId,tradingStatus:pipelineOutcome.tradingStatus,countryStatus:pipelineOutcome.countryStatus}});else await completeJob(job.id);
      } catch (error) {
        if(evidenceDecisionId)await recordEvidenceActionOutcome({decisionId:evidenceDecisionId,jobId:job.id,attempt:job.attempts,status:'FAILED',providerCost:0,latencyMs:Date.now()-evidenceStartedAt,reasonCode:'PROVIDER_OR_PIPELINE_FAILURE'}).catch(()=>undefined);
        if(quotaReserved)await finishQuotaReservation('ENRICH_CHANNEL',job.id,acquisitionPersisted);
        throw error;
      }
      return true;
    }

    const { query, country, source, queryRunId, queryId, retrievalLane = 'VIDEO', searchOrdering = 'RELEVANCE', pageNumber = 1, pageToken = null, retrievalConfigKey = null, retrievalTreatmentOrigin = 'CONTROL', requestedPageDepth = 1, trial = null, searchWindow = null } = job.payload as {
      query: string; country: string; source: DiscoverySource; queryRunId?: string; queryId?: number; retrievalLane?: RetrievalLane; searchOrdering?: import('./searchOrdering').SearchOrdering; pageNumber?:number; pageToken?:string|null; retrievalConfigKey?: string | null; retrievalTreatmentOrigin?: string; requestedPageDepth?: number;provider?:ProviderAllocation;
      trial?: { trialId?: string; trialKey?: string; proposalId?: string; quotaReserved?: number; status?: string } | null;
      searchWindow?: { publishedAfter?: string; publishedBefore?: string; experimentId?: string } | null;
    };
    // Defense in depth for jobs queued before a country was excluded.
    await assertCountryAllowed(country, `worker:${job.id}`);
    // Latency attribution (observability only): split worker wall time into
    // quota-wait vs retrieval vs per-channel processing so slowdown triage
    // reads queue/quota waiting apart from actual processing latency.
    const searchWorkerStartMs = Date.now();
    let searchQuotaWaitMs = 0;
    let searchRetrievalGrossMs = 0;
    let searchTopUpWaitMs = 0;
    const searchPhaseTimingsMs = createSearchPhaseTimingsMs();

    // Execution-time query authority revalidation: every non-manual search job
    // must satisfy the current retrieval-policy before YouTube quota is spent.
    let authorityQueryRecord: Awaited<ReturnType<typeof getQueryById>> = null;
    if (source !== 'manual_search') {
      authorityQueryRecord = queryId
        ? await getQueryById(queryId)
        : (await getQueriesByCountry(country)).find(q => q.query.toLowerCase() === query.toLowerCase()) || null;
      // Execution-time pause guard: a query selected before the setting changed
      // must not spend YouTube quota after extracted discovery is disabled.
      if (authorityQueryRecord
        && isExtractedStandaloneQueryRow(authorityQueryRecord)
        && !(await loadExtractedQueryDiscoveryEnabled())) {
        console.log(`[Extracted Query] Withheld automated search job ${job.id} for "${query}" (${country}): feature is paused.`);
        if (queryRunId) await failQueryRun(queryRunId, new Error('Extracted query discovery is paused.'), true);
        await completeJob(job.id);
        return true;
      }
      if (authorityQueryRecord) {
        // Persistent-scope promotion is re-resolved live: a stored
        // PERSISTENT_SCOPE_SELECTION marker authorizes only while the country
        // is still selected (deselection restores dormant behavior, and
        // reselection restores sweeping without burning stored queries).
        // DIRECT_TARGET markers authorize their explicitly ordered one-shot
        // work for its lifetime so in-flight manual jobs can complete. The
        // live scope read happens only for scope-promoted jobs (either basis,
        // including legacy markers without a basis): ordinary jobs skip the
        // settings read entirely, so a malformed/unavailable scope
        // configuration can never burn their attempts before retrieval. A
        // scope-read failure for a promoted job errors the attempt (fail
        // closed, retryable) rather than spending quota on a stale assumption.
        const recordMetadata = (authorityQueryRecord as { generation_metadata?: unknown }).generation_metadata;
        let scopePromotionActive: boolean | undefined;
        if (isScopePromotedRecord(recordMetadata)) {
          const liveScope = await getDiscoveryScope();
          scopePromotionActive =
            resolveScopePromotionForScope(liveScope, country) != null;
        }
        // Paid demand is a live kill switch: a row queued while the adapter
        // was enabled must be withheld once the operator disables it.
        const demandSignalsEnabled = isDemandSignalRecord(authorityQueryRecord)
          ? await getAppSetting('query_demand_signals_enabled', 'false') === 'true'
          : undefined;
        const queryAuthority = evaluateAutonomousQueryAuthority(authorityQueryRecord, {
          scopePromotionActive,
          demandSignalsEnabled,
        });
        if (!queryAuthority.eligible) {
          console.log(`[Unified Query Authority] Withheld automated search job ${job.id} for "${query}" (${country}) before spending YouTube quota: ${queryAuthority.reasonCodes.join(', ')}.`);
          if (queryRunId) await failQueryRun(queryRunId, new Error(`Query authority withheld: ${queryAuthority.reasonCodes.join(', ')}`), true);
          await completeJob(job.id);
          return true;
        }
      } else {
        console.log(`[Unified Query Authority] Withheld automated search job ${job.id} for "${query}" (${country}) before spending YouTube quota: QUERY_PROVENANCE_RECORD_MISSING.`);
        if (queryRunId) await failQueryRun(queryRunId, new Error('Query authority missing: QUERY_PROVENANCE_RECORD_MISSING'), true);
        await completeJob(job.id);
        return true;
      }
    }
    const vocabs = await getCountryVocabularies();
    const vocab = vocabs.find(v => v.country.toLowerCase() === country.toLowerCase());
    if (queryRunId) {
      const started = await startQueryRun(queryRunId);
      if (!started) { await completeJob(job.id); return true; }
    }
    if (queryRunId && await autonomousPageExists(queryRunId,pageNumber)) {
      // The page is already durable: never pay for it again. Replay the
      // post-page handoff so a failure after the observation committed cannot
      // strand the parent or its linked continuation child.
      await recoverPersistedAutonomousPage({ job, workerId, queryRunId, pageNumber, query, country, queryId, retrievalLane, searchOrdering, retrievalConfigKey });
      await completeJob(job.id);
      return true;
    }

    const autonomousOperationId=queryRunId?`${queryRunId}:${pageNumber}`:'';
    let providerQuotaUnits = 0;
    let providerCostUsd = 0;
    let providerPricingVersion = 'UNVERSIONED';
    let providerRequestsAttempted = 0;
    let providerRequestsSucceeded = 0;
    let providerRequestsFailed = 0;
    let providerRateLimited = 0;
    let providerPagesRetrieved = 0;
    let searchPage: { channels: DiscoveredChannelRaw[]; rawResultCount: number; nextPageToken?: string | null; providerCostUsd?: number; providerRequestId?: string } | null = null;
    let allocatedProvider: ProviderAllocation = YOUTUBE_SEARCH_PROVIDER;
    let braveProvider = false;
    let quotaFreeInnertubeProvider = false;
    let quotaFallbackApplied = false;
    if (queryRunId) {
      allocatedProvider=providerSnapshot(job.payload.provider||YOUTUBE_SEARCH_PROVIDER);
      const lineage=await (await getDb()).query(`SELECT provider_allocation_snapshot FROM query_runs WHERE id=$1`,[queryRunId]);
      if(!lineage.rowCount)throw new Error('PHASE9_PROVIDER_LINEAGE_MISSING');
      const dbProvider=providerSnapshot(lineage.rows[0].provider_allocation_snapshot);
      if(dbProvider.providerKey!==allocatedProvider.providerKey||dbProvider.retrievalSurface!==allocatedProvider.retrievalSurface||dbProvider.capability!==allocatedProvider.capability||dbProvider.costDomain!==allocatedProvider.costDomain||dbProvider.continuationOwner!==allocatedProvider.continuationOwner)throw new Error('PHASE9_PROVIDER_LINEAGE_MISMATCH');
      braveProvider=allocatedProvider.costDomain==='BRAVE_SEARCH_API';
      // YouTube.js (InnerTube) is quota-free and cost-free: it must never
      // reserve official YouTube quota units nor accrue USD ledger spend.
      // It shares the quota-free execution path with Brave but keeps its own
      // provider key, cost domain, cooldown, and telemetry throughout.
      quotaFreeInnertubeProvider=allocatedProvider.costDomain==='YOUTUBE_INNERTUBE_FREE';
      let providerRequestId: string | null = null;
      const quotaWaitStartMs = Date.now();
      if(braveProvider){
        providerRequestId=`${autonomousOperationId}:provider-request`;
        const reservation = await reserveProviderRequest({provider:allocatedProvider,requestId:providerRequestId,queryRunId});
        providerPricingVersion = reservation.pricingVersion;
        providerRequestsAttempted=1;
      } else if(!quotaFreeInnertubeProvider){
        providerQuotaUnits=100;
        const budget=getDailyYouTubeQuotaBudget();
        const percent=Number(await getAppSetting('discovery_autonomous_quota_percent','70'));
        if(!await tryReserveQuota({operationType:'AUTONOMOUS_QUERY_PAGE',operationId:autonomousOperationId,allocation:'AUTONOMOUS',units:providerQuotaUnits,dailyBudget:budget,allocationPercent:percent})){
          // The official search quota is exhausted. Before deferring, check
          // whether this run can continue on the quota-free InnerTube lane.
          // DATE-ordered, windowed, trial, treatment, and frontier-lineage
          // runs are deliberately excluded: InnerTube cannot reproduce those
          // retrieval semantics or lineage.
          const fallbackState = await getQuotaFallbackRunState(queryRunId).catch(() => null);
          const fallbackDecision = fallbackState
            ? evaluateInnertubeQuotaFallback({
                providerKey: fallbackState.providerKey,
                searchOrdering: fallbackState.searchOrdering,
                hasSearchWindow: fallbackState.hasSearchWindow || Boolean(searchWindow),
                retrievalTreatmentOrigin: fallbackState.retrievalTreatmentOrigin,
                allocationOrigin: fallbackState.allocationOrigin,
                hasTrial: Boolean(job.payload.trial?.trialId),
                isContinuationChild: Boolean(fallbackState.continuedFromRunId),
              })
            : { eligible: false, reasonCodes: ['RUN_STATE_UNAVAILABLE'] };
          // The fallback cursor is numeric: it has no InnerTube token because
          // the run started on the official provider. Only hand off while a
          // page-1 rewalk still fits the InnerTube deadline; deeper official
          // runs take the normal quota deferral instead of timing out forever.
          if (fallbackDecision.eligible
            && !fallbackState!.continuedToRunId
            && fallbackState!.pagesCompleted < YOUTUBE_INNERTUBE_REWALK_SAFE_PAGES
            && await isInnertubeQuotaFallbackAvailable().catch(() => false)) {
            if (!requiresContinuationHandoff(fallbackState!.pagesCompleted)) {
              // Zero completed pages: no official units were spent, so the
              // run can move provider identity in place and continue now.
              const retargeted = await retargetQuotaBlockedRunToInnertube({
                runId: queryRunId,
                jobId: job.id,
                provider: YOUTUBE_INNERTUBE_PROVIDER,
              }).catch(error => {
                console.warn(JSON.stringify({
                  event: 'innertube_quota_fallback_retarget_failed',
                  runId: queryRunId,
                  jobId: job.id,
                  error: error instanceof Error ? error.message : String(error),
                  timestamp: new Date().toISOString(),
                }));
                return false;
              });
              if (retargeted) {
                allocatedProvider = providerSnapshot(YOUTUBE_INNERTUBE_PROVIDER);
                quotaFreeInnertubeProvider = true;
                quotaFallbackApplied = true;
                providerQuotaUnits = 0;
                job.payload = { ...job.payload, provider: allocatedProvider, pageNumber: 1, pageToken: null };
                console.log(JSON.stringify({
                  event: 'innertube_quota_fallback_retargeted',
                  runId: queryRunId,
                  jobId: job.id,
                  pageNumber,
                  fromProvider: 'youtube-search',
                  timestamp: new Date().toISOString(),
                }));
              }
            } else {
              // Official pages already completed: hand the remaining cursor to
              // an InnerTube continuation child so the official run keeps its
              // own quota/cost accounting and immutable provider identity.
              await finalizeAutonomousSearchRun({
                job,
                workerId,
                queryRunId,
                queryId,
                query,
                country,
                pageNumber,
                retrievalLane,
                searchOrdering,
                retrievalConfigKey,
                pageMetrics: {} as QueryFunnelMetrics,
                allocatedProvider,
                providerCostUsd: 0,
                searchWorkerStartMs,
                searchQuotaWaitMs,
                searchRetrievalGrossMs: 0,
                searchTopUpWaitMs: 0,
                channelLoopStartMs: Date.now(),
                channelLoopEndMs: Date.now(),
                trial: job.payload.trial || null,
                nextPageToken: innertubeFallbackCursor(fallbackState!.pagesCompleted),
                createContinuation: true,
                continuationExplorationPagesRemaining: fallbackState!.explorationPagesRemaining,
                continuationResumeMode: 'REWALK',
                quotaChargedPages: fallbackState!.pagesCompleted,
                childProviderOverride: YOUTUBE_INNERTUBE_PROVIDER,
                childMetadataPatch: quotaFallbackMetadata({
                  fromProvider: 'youtube-search',
                  reason: 'OFFICIAL_QUOTA_EXHAUSTED',
                  pagesCompleted: fallbackState!.pagesCompleted,
                }),
              });
              await completeJob(job.id);
              return true;
            }
          }
          if (!quotaFallbackApplied) {
            // No compatible free provider: keep the existing deferral. The run
            // retains its page number and next-page cursor for the reconciler.
            await updateQueryRunProgress(queryRunId, { resumeMode: resumeModeForProvider(allocatedProvider.providerKey) }).catch(() => undefined);
            await deferAutonomousRunForQuota(queryRunId, 'AUTONOMOUS_QUERY_PAGE quota reservation denied');
            await completeJob(job.id);
            return true;
          }
        }
      }
      searchQuotaWaitMs += Date.now() - quotaWaitStartMs;
      try {
        const providerRequestBaseId = buildProviderRequestBaseId({queryRunId,jobId:job.id,jobAttempt:job.attempts,pageNumber});
        const queryMetadata = authorityQueryRecord?.generation_metadata || {};
        const preferredLanguage = preferredLanguageFromQueryMetadata(queryMetadata);
        const retrievalStartMs = Date.now();
        try {
          const resolvedSearchWindow=resolveExecutionSearchWindow(searchWindow);
          // A lifecycle reprobe window that fails validation must fail the
          // page (run FAILED → evaluator defers, never judges) rather than
          // silently run the DATE reprobe unwindowed over all-time results.
          if(!resolvedSearchWindow&&(searchWindow as {lifecycleReprobe?:unknown}|null)?.lifecycleReprobe===true)throw new Error('LIFECYCLE_REPROBE_WINDOW_INVALID');
          searchPage=await executeAllocatedRetrievalPage({provider:allocatedProvider,query,country,vocabulary:vocab,queryRunId,requestId:providerRequestBaseId,jobId:job.id,preferredLanguage,lane:retrievalLane,cursor:quotaFallbackApplied ? null : pageToken,ordering:searchOrdering,searchWindow:resolvedSearchWindow,reserveAdditionalUnits:async additionalUnits=>{
            if(braveProvider||quotaFreeInnertubeProvider) return;
            const topUpStartMs = Date.now();
            const budget=getDailyYouTubeQuotaBudget();
            const percent=Number(await getAppSetting('discovery_autonomous_quota_percent','70'));
            const toppedUp=await topUpQuotaReservation({operationType:'AUTONOMOUS_QUERY_PAGE',operationId:autonomousOperationId,allocation:'AUTONOMOUS',additionalUnits,dailyBudget:budget,allocationPercent:percent});
            searchTopUpWaitMs += Date.now() - topUpStartMs;
            if(!toppedUp)throw new QuotaAllocationExhaustedError('AUTONOMOUS');
          },priority:'autonomous'});
        } finally {
          // Failed retrieval attempts are retrieval wall time too: attribute
          // them even when the call throws into the handler below.
          searchRetrievalGrossMs += Date.now() - retrievalStartMs;
        }
        if(braveProvider){
          providerRequestsSucceeded=1; providerPagesRetrieved=1; providerCostUsd=Number(searchPage.providerCostUsd ?? 0);
          await settleProviderRequest(providerRequestId!, 'SUCCEEDED', providerCostUsd);
          await (await getDb()).query(`UPDATE query_runs SET provider_cost_usd=provider_cost_usd+$2,provider_pricing_version=$3,provider_requests_attempted=provider_requests_attempted+1,provider_requests_succeeded=provider_requests_succeeded+1,provider_pages_retrieved=provider_pages_retrieved+1 WHERE id=$1`,[queryRunId,providerCostUsd,providerPricingVersion]);
        } else if(!quotaFreeInnertubeProvider) await finishQuotaReservation('AUTONOMOUS_QUERY_PAGE',autonomousOperationId,true);
      } catch (error:any) {
        if (queryRunId && String(error?.code || '').toUpperCase() === INNERTUBE_TIMEOUT_CODE) {
          // The page deadline is resumable: no page observation is written,
          // the run keeps its page number/token, and the reconciler retries
          // after the short time deferral instead of failing the whole run.
          // APPROVED LIMITATION (P14): youtubei.js exposes no partial feed, so
          // a timed-out page-N cannot be persisted; earlier pages remain
          // durable and the run resumes from its stored page token (numeric
          // legacy fallback only). Never write a fabricated empty observation
          // for the timed-out page.
          if (!braveProvider && !quotaFreeInnertubeProvider) {
            await finishQuotaReservation('AUTONOMOUS_QUERY_PAGE', autonomousOperationId, false);
          }
          await updateQueryRunProgress(queryRunId, { resumeMode: resumeModeForProvider(allocatedProvider.providerKey) }).catch(() => undefined);
          await deferAutonomousRunForTime(queryRunId, String(error?.message || INNERTUBE_TIMEOUT_CODE));
          await completeJob(job.id);
          return true;
        }
        if (queryRunId && error instanceof QuotaAllocationExhaustedError) {
          if (!braveProvider && !quotaFreeInnertubeProvider) {
            await finishQuotaReservation('AUTONOMOUS_QUERY_PAGE', autonomousOperationId, false);
          }
          await updateQueryRunProgress(queryRunId, { resumeMode: resumeModeForProvider(allocatedProvider.providerKey) }).catch(() => undefined);
          await deferAutonomousRunForQuota(queryRunId, String(error?.message || 'QUOTA_ALLOCATION_EXHAUSTED'));
          await completeJob(job.id);
          return true;
        }
        if(braveProvider){
          const rateLimited=String(error?.code||'').toUpperCase()==='BRAVE_API_RATE_LIMIT_429';
          if(rateLimited)providerRateLimited=1; else providerRequestsFailed=1;
          await settleProviderRequest(providerRequestId!, rateLimited?'RATE_LIMITED':'FAILED', 0, String(error?.code||error?.message||'PROVIDER_FAILURE'));
          await (await getDb()).query(`UPDATE query_runs SET provider_requests_attempted=provider_requests_attempted+1,provider_requests_failed=provider_requests_failed+$2,provider_rate_limited=provider_rate_limited+$3 WHERE id=$1`,[queryRunId,rateLimited?0:1,rateLimited?1:0]);
          if(rateLimited&&Number(error?.retryAfterMs)>0) await setAppSetting('brave_cooldown_until',new Date(Date.now()+Number(error.retryAfterMs)).toISOString()).catch(()=>undefined);
        } else if(!quotaFreeInnertubeProvider) await finishQuotaReservation('AUTONOMOUS_QUERY_PAGE',autonomousOperationId,false);
        throw error;
      }
    }
    // Quota-free providers never fall back to the official YouTube API: an
    // empty InnerTube page is an honest empty result, not a trigger to spend
    // official quota. (The legacy official path keeps its existing behavior.)
    // The legacy official fallback is retrieval wall time like any provider.
    const fallbackStartMs = Date.now();
    let extracted: DiscoveredChannelRaw[] = [];
    try {
      extracted = searchPage?.channels || (quotaFreeInnertubeProvider ? [] : await searchYouTubeChannels(query, country, vocab, retrievalLane));
    } finally {
      searchRetrievalGrossMs += Date.now() - fallbackStartMs;
    }
    const distinctExtracted = [...new Map(extracted.map(channel => [channel.channelId, channel])).values()];
    // Post-retrieval intent consistency: a query that returns a high share of
    // scripts outside the target country's profile is held before any channel
    // is persisted or queued for enrichment. The search quota is already spent;
    // this guard prevents the far larger downstream spend and preserves the
    // result evidence on the query/run for operator review.
    const queryResultConsistency = queryId && source === 'automated_query'
      ? assessQueryResultConsistency(country, distinctExtracted)
      : null;
    const queryResultHold = queryResultConsistency?.hold === true;
    if (queryResultHold) {
      await holdQueryForResultConsistency(queryId!, queryRunId, {
        policyVersion: queryResultConsistency!.policyVersion,
        reasonCodes: queryResultConsistency!.reasonCodes,
        incompatibleShare: queryResultConsistency!.incompatibleShare,
        sampleSize: queryResultConsistency!.sampleSize,
        incompatibleScripts: queryResultConsistency!.incompatibleScripts,
        expectedScripts: queryResultConsistency!.expectedScripts,
        country,
        query,
      });
      console.warn(JSON.stringify({
        event: 'query_result_consistency_hold',
        queryId,
        queryRunId,
        country,
        query,
        incompatibleShare: queryResultConsistency!.incompatibleShare,
        sampleSize: queryResultConsistency!.sampleSize,
        incompatibleScripts: queryResultConsistency!.incompatibleScripts,
        timestamp: new Date().toISOString(),
      }));
    }
    const queryRecord=queryId?await getQueryById(queryId):null;
    const observations: QueryObservation[] = [];
    const sightings = [];
    const deferredChannelIds = new Set<string>();
    const channelLoopStartMs = Date.now();
    // Phase 3 durable admission is the default production path. The explicit
    // rollback flag restores the exact legacy inline loop. When enabled,
    // backpressure state is read once per page and adjusted locally per
    // enqueue; WORKING-style slight overrun is bounded by one page per search
    // worker.
    const classificationDecoupling = resolveClassificationDecouplingConfig();
    let classificationBackpressure: ClassificationBackpressureState | null = null;
    const loopChannels = queryResultHold ? [] : distinctExtracted;
    // One query for all known channels on the page. Unknown ids stay undefined
    // so they still take the fresh per-channel lookup / admission path.
    let prefetchedChannels: Map<string, ChannelRecord> | null = null;
    let refreshExistingChannel: RefreshExistingChannel | undefined;
    const pageBatchingEnabled = stage1PageBatchingEnabled();
    let pageSettings: Map<string, string> | null = null;
    let pageLedgerEnabled: boolean | undefined;
    let pageAdmissionMode: AdmissionMode | undefined;
    let activeJobTypesByChannel: Map<string, Set<string>> | undefined;
    if (pageBatchingEnabled && (loopChannels.length || (queryRunId && queryId))) {
      const settingsStart = Date.now();
      try {
        pageSettings = await getAppSettings([
          'nomination_ledger_enabled',
          'channel_admission_mode',
          'autonomous_pagination_max_pages',
          'autonomous_pagination_max_low_yield_pages',
          'autonomous_pagination_max_duplicate_pages',
          'autonomous_pagination_max_wrong_country_pages',
          'autonomous_pagination_exploration_pages',
          'autonomous_pagination_v2_enabled',
          'autonomous_pagination_enabled',
          'country_discovery_loop_enabled',
        ]);
        pageLedgerEnabled = (pageSettings.get('nomination_ledger_enabled') ?? 'false') === 'true';
        pageAdmissionMode = String(process.env.CHANNEL_ADMISSION_MODE || '').trim()
          ? admissionModeFromOverrides(process.env.CHANNEL_ADMISSION_MODE, null)
          : admissionModeFromOverrides(null, pageSettings.get('channel_admission_mode') ?? 'OFF');
      } catch (error) {
        pageSettings = null;
        pageLedgerEnabled = undefined;
        pageAdmissionMode = undefined;
        console.warn(JSON.stringify({
          event: 'search_page_settings_prefetch_failed',
          jobId: job.id,
          queryRunId: queryRunId || null,
          reason: String(error instanceof Error ? error.message : error).slice(0, 300),
          timestamp: new Date().toISOString(),
        }));
      } finally {
        searchPhaseTimingsMs.nominationSettingMs += Date.now() - settingsStart;
      }
    }
    if (loopChannels.length) {
      refreshExistingChannel = createPageChannelRefresh(loopChannels.map(channel => channel.channelId), {
        onBatchError: (error) => {
          console.warn(JSON.stringify({
            event: 'search_page_channel_refresh_failed',
            jobId: job.id,
            queryRunId: queryRunId || null,
            reason: String(error instanceof Error ? error.message : error).slice(0, 300),
            timestamp: new Date().toISOString(),
          }));
        },
      });
      const prefetchStart = Date.now();
      try {
        const channelIds = loopChannels.map(channel => channel.channelId);
        const [channelsMap, activeJobsMap] = await Promise.all([
          getChannelsByIds(channelIds),
          pageBatchingEnabled
            ? getActiveJobsForChannels(channelIds).catch((error) => {
              console.warn(JSON.stringify({
                event: 'search_page_active_jobs_prefetch_failed',
                jobId: job.id,
                queryRunId: queryRunId || null,
                reason: String(error instanceof Error ? error.message : error).slice(0, 300),
                timestamp: new Date().toISOString(),
              }));
              return undefined;
            })
            : Promise.resolve(undefined),
        ]);
        prefetchedChannels = channelsMap;
        activeJobTypesByChannel = activeJobsMap;
      } catch (error) {
        prefetchedChannels = null;
        activeJobTypesByChannel = undefined;
        console.warn(JSON.stringify({
          event: 'search_page_channel_prefetch_failed',
          jobId: job.id,
          queryRunId: queryRunId || null,
          reason: String(error instanceof Error ? error.message : error).slice(0, 300),
          timestamp: new Date().toISOString(),
        }));
      } finally {
        searchPhaseTimingsMs.channelPrefetchMs += Date.now() - prefetchStart;
      }
    }
    for (const [index, raw] of loopChannels.entries()) {
      const prefetchedExisting = prefetchedChannels?.get(raw.channelId);
      // A durable nomination is written before channel processing. When the
      // ledger is OFF, legacy channel_sightings remain the compatibility path.
      const nominationStartedAt = Date.now();
      const nomination=await recordNomination({channelId:raw.channelId,sourceType:source,queryId,queryRunId,jobId:job.id,
        queryCatalogVersion:typeof job.payload.catalogPin?.checksum==='string'?job.payload.catalogPin.checksum:undefined,
        query,querySemanticClasses:queryRecord?.intent?[queryRecord.intent]:[],queryGenerationMode:queryRecord?.generation_mode,
        country,declaredLanguage:raw.detectedLanguages?.[0]?.language,retrievalLane,searchOrdering,pageNumber,resultRank:index+1,
        matchedDocument:raw.matchedDocument||{type:'UNKNOWN'},rawObservation:{channelName:raw.channelName,youtubeUrl:raw.youtubeUrl,locationTag:raw.locationTag||null}},'INVESTIGATION_QUEUED',
        (phase, elapsedMs) => {
          if (phase === 'existingLookup') searchPhaseTimingsMs.nominationLookupMs += elapsedMs;
          else if (phase === 'stage1Observation') searchPhaseTimingsMs.nominationStage1Ms += elapsedMs;
          else if (phase === 'ledgerSetting') searchPhaseTimingsMs.nominationSettingMs += elapsedMs;
          else if (phase === 'nominationWrite') searchPhaseTimingsMs.nominationWriteMs += elapsedMs;
        },
        pageLedgerEnabled === undefined ? undefined : { ledgerEnabled: pageLedgerEnabled });
      searchPhaseTimingsMs.nominationMs += Date.now() - nominationStartedAt;
      raw.nominationId=nomination.id||undefined;raw.queryRunId=queryRunId;raw.queryPageNumber=pageNumber;raw.discoveryJobId=job.id;
      let outcome: ProcessDiscoveredChannelOutcome | null;
      let classificationPending = false;
      const routingStartedAt = Date.now();
      const routed = await routeSearchPageChannel({
        decouplingEnabled: classificationDecoupling.enabled,
        inline: () => processDiscoveredChannelContained(raw, country, source, { forceExtraction: isRepairEligibleRetry(job) }, (elapsedMs) => {
          searchPhaseTimingsMs.inlineProcessingMs += elapsedMs;
        }),
        admit: async () => {
          if (!classificationBackpressure) {
            const backpressureStartedAt = Date.now();
            try {
              classificationBackpressure = await getClassificationBackpressureState(
                classificationQueryScopeKey({ queryRunId, queryId, query, country }),
              );
            } finally {
              searchPhaseTimingsMs.backpressureMs += Date.now() - backpressureStartedAt;
            }
          }
          return admitDiscoveredChannel({
            raw,
            targetCountry: country,
            source,
            query,
            queryRunId,
            queryId,
            discoveryJobId: job.id,
            catalogPin: job.payload.catalogPin,
            forceExtraction: isRepairEligibleRetry(job),
            pageNumber,
            resultRank: index + 1,
            backpressure: classificationBackpressure,
            existing: prefetchedExisting,
            refreshExistingChannel,
            admissionMode: pageAdmissionMode,
            activeJobTypesByChannel,
            observePhase: (phase, elapsedMs) => {
              if (phase === 'existingLookup') searchPhaseTimingsMs.channelLookupMs += elapsedMs;
              else if (phase === 'admissionMode') searchPhaseTimingsMs.admissionModeMs += elapsedMs;
              else if (phase === 'admissionPersist') searchPhaseTimingsMs.admissionPersistMs += elapsedMs;
              else if (phase === 'admissionEnqueue') searchPhaseTimingsMs.admissionEnqueueMs += elapsedMs;
              else if (phase === 'inlineProcessing') searchPhaseTimingsMs.inlineProcessingMs += elapsedMs;
            },
          });
        },
      });
      searchPhaseTimingsMs.routingMs += Date.now() - routingStartedAt;
      outcome = routed.outcome;
      classificationPending = routed.pending;
      // A sticky-PROBE channel refused by its own allocation is deferred for
      // this run; the rest of the NORMAL page must still be processed. Keep it
      // out of yield/duplicate math: it was not evaluated, and counting it as
      // a duplicate can stop pagination before later normal results.
      if (!outcome) { deferredChannelIds.add(raw.channelId); continue; }
      const funnelOutcome: FunnelOutcome = classificationPending
        ? 'CLASSIFICATION_PENDING'
        : outcome.countryStatus === 'REJECTED'
          ? 'COUNTRY_REJECTED'
          : outcome.tradingStatus === 'HUMAN_REJECTED' ? 'NON_TRADING' : outcome.tradingStatus;
      const qualityScore = outcome.channelRecord?.quality_score || 0;
      const hasCommunity = outcome.discordStatus === 'ACTIVE' || outcome.discordStatus === 'ACTIVE_LOW_VOLUME';
      observations.push({ channelId: outcome.channelId, wasKnown: outcome.wasKnown, persisted: outcome.persisted, funnelOutcome, qualityScore, hasCommunity, scopeEligibility: resolveScopeEligibility(outcome.channelRecord?.country ?? outcome.detectedCountry ?? null) });
      sightings.push({
        channelId: outcome.channelId, resultRank: index + 1, searchLane: retrievalLane, wasKnown: outcome.wasKnown, persisted: outcome.persisted,
        countryOutcome: outcome.countryStatus, tradingOutcome: outcome.tradingStatus, funnelOutcome,
        metadata: {
          channelName: outcome.channelName,
          source,
          country,
          targetCountry: country,
          // Pending truth must not claim the retrieval target as creator
          // country; only reconciled classification may fill that in.
          detectedCountry: classificationPending
            ? (outcome.detectedCountry || null)
            : (outcome.detectedCountry || outcome.channelRecord?.country || raw.locationTag || null),
          rejectionReason: outcome.countryStatus === 'REJECTED' ? (outcome.rejectionReason || outcome.channelRecord?.inspection_trail?.find(t => t.step === 'COUNTRY_VALIDATION')?.details || undefined) : undefined,
          retrievalLane,
          searchOrdering,
          matchedDocument: raw.matchedDocument || null
        }
      });
    }
    const channelLoopEndMs = Date.now();
    searchPhaseTimingsMs.channelLoopOtherMs = Math.max(0, Math.round(
      (channelLoopEndMs - channelLoopStartMs)
      - searchPhaseTimingsMs.nominationMs
      - searchPhaseTimingsMs.routingMs
      - searchPhaseTimingsMs.channelPrefetchMs,
    ));
    const deferredResults = countDeferredRawResults(
      extracted.map(channel => channel.channelId),
      deferredChannelIds,
    );
    if (queryRunId && queryId) {
      const queryRecord = await getQueryById(queryId);
      if (!queryRecord) throw new Error(`Query ${queryId} no longer exists for run ${queryRunId}.`);
      const metrics = calculateQueryFunnel(searchPage?.rawResultCount ?? extracted.length, observations, deferredResults);
      const sightingsPersistStartedAt = Date.now();
      if (sightings.length) {
        await recordQueryRunSightings(queryRunId, queryId, sightings.map(s=>({...s,pageNumber})));
        // Admission verification can finish while this page is still being
        // processed; replay those terminal outcomes after the sightings exist
        // so an early verdict cannot leave a stale persisted=false row.
        await replayPageAdmissionOutcomesSafe(queryRunId, pageNumber);
      }
      searchPhaseTimingsMs.sightingsPersistMs += Date.now() - sightingsPersistStartedAt;
      const pageInputsStartedAt = Date.now();
      const pageSetting = async (key: string, defaultValue: string): Promise<string> => (
        pageSettings ? (pageSettings.get(key) ?? defaultValue) : await getAppSetting(key, defaultValue)
      );
      const configuredMaxPages = Number(await pageSetting('autonomous_pagination_max_pages', '50'));
      // A malformed setting must not become an unbounded (or NaN) page
      // ceiling. Fall back to the same 50-page default the migration seeds;
      // finite values below one clamp to a single page rather than silently
      // becoming the default.
      const safetyMaxPages = Number.isFinite(configuredMaxPages)
        ? Math.max(1, Math.floor(configuredMaxPages))
        : 50;
      const maxLow = Math.max(1, Number(await pageSetting('autonomous_pagination_max_low_yield_pages', '2')));
      const maxDuplicate = Math.max(1, Number(await pageSetting('autonomous_pagination_max_duplicate_pages', '2')));
      const maxWrongCountry = Math.max(1, Number(await pageSetting('autonomous_pagination_max_wrong_country_pages', '2')));
      const explorationSetting = Math.max(0, Number(await pageSetting('autonomous_pagination_exploration_pages', '1')));
      const v2Enabled = await pageSetting('autonomous_pagination_v2_enabled', 'true') === 'true';
      const enabled = await pageSetting('autonomous_pagination_enabled', 'true') === 'true';
      // CDL master switch: turning it off must stop new continuation work
      // without requiring every pagination sub-flag to be flipped too.
      const cdlEnabled = await pageSetting('country_discovery_loop_enabled', 'true') === 'true';
      const continuationEnabled = enabled && cdlEnabled;
      const providerKey = allocatedProvider.providerKey;
      const providerMaxPages = providerPageCap(providerKey, safetyMaxPages);
      const pageCostUnits = providerQuotaUnits;
      const treatmentCapPages = retrievalTreatmentOrigin === 'CANARY_TREATMENT'
        ? Math.min(requestedPageDepth ?? 1, safetyMaxPages)
        : null;
      // Opt-in trial budget bound: trial-linked execution cannot outspend
      // its reservation (100 units/page official methodology unchanged).
      // Free providers spend nothing and need no bound. Absent on legacy.
      const trialQuotaReserved = typeof trial?.quotaReserved === 'number' ? trial.quotaReserved : null;
      const trialCapPages = trial?.trialId && trialQuotaReserved !== null && pageCostUnits > 0
        ? trialContinuationCap(safetyMaxPages, trialQuotaReserved)
        : null;
      const progress = await getQueryRunProgress(queryRunId);
      const activeCountries = await countActiveAutonomousCountries();
      const quotaAvailability = await getAutonomousQuotaAvailability();
      const budget = computeEffectivePageBudget({
        safetyMaxPages,
        providerMaxPages,
        pageCostUnits,
        // getAutonomousQuotaAvailability subtracts this run's scheduled page
        // reservation. The run budget below includes the current page in
        // consumedAfterPage, so add the current page back; otherwise page one
        // is charged twice and the continuation is underfunded by one page.
        remainingAutonomousQuota: quotaAvailability.remainingAutonomousQuota + pageCostUnits,
        pendingCountries: activeCountries,
        treatmentCapPages,
        trialContinuationCap: trialCapPages,
      });
      const storedEffectiveMaxPages = progress?.effectiveMaxPages || 0;
      const effectiveMaxPages = storedEffectiveMaxPages || budget.effectiveMaxPages;
      const runQuotaBudgetUnits = progress?.runQuotaBudgetUnits || budget.runQuotaBudgetUnits;
      const explorationPagesRemaining = storedEffectiveMaxPages
        ? Math.max(0, progress?.explorationPagesRemaining || 0)
        : explorationSetting;
      // The first-page bound is authoritative for the run. Recomputing it from
      // live quota would let a mid-run quota change mislabel a stored safety
      // ceiling as RUN_BUDGET (and skip the linked continuation segment).
      const bindingBound = storedEffectiveMaxPages
        ? (progress?.effectiveBindingBound || budget.bindingBound)
        : budget.bindingBound;
      if (!storedEffectiveMaxPages) {
        await updateQueryRunProgress(queryRunId, {
          effectiveMaxPages,
          effectiveBindingBound: bindingBound,
          runQuotaBudgetUnits,
          explorationPagesRemaining,
          resumeMode: resumeModeForProvider(providerKey),
        });
      }
      const prior = await getAutonomousContinuationState(queryRunId, pageNumber);
      const marginal = await getAutonomousPageMarginalMetrics(queryRunId, pageNumber);
      const novelty = await getPageNoveltyMetrics(queryRunId, pageNumber, Number(queryId), retrievalLane, searchOrdering).catch(error => {
        console.warn('[Novelty] Page overlap measurement failed:', error instanceof Error ? error.message : String(error));
        return undefined;
      });
      const novelCandidateTerms = await countNovelCandidateTermsForPage(
        queryRunId,
        pageNumber,
        new Date(searchWorkerStartMs),
      );
      const evaluatedRawResults = metrics.evaluatedRawResults ?? metrics.rawResults;
      const duplicateRatio = evaluatedRawResults > 0
        ? metrics.duplicateResults / evaluatedRawResults
        : metrics.deferredResults ? 0 : 1;
      const consumedAfterPage = (progress?.runQuotaConsumedUnits || 0) + providerQuotaUnits;
      const nextPageQuotaAdmitted = pageCostUnits === 0
        ? true
        : runQuotaBudgetUnits > 0 && consumedAfterPage + pageCostUnits <= runQuotaBudgetUnits;
      const runBudgetExhausted = pageCostUnits > 0
        && (runQuotaBudgetUnits <= 0 || consumedAfterPage + pageCostUnits > runQuotaBudgetUnits);
      // Result-denominated evidence inputs: cumulative results explored this
      // run and results since the last page that produced a new creator.
      // Fail-soft: on query error leave both inputs undefined so the guard
      // falls back to legacy page-streak stops. Defaulting to 0 would force
      // MIN_DEPTH_RESULTS and burn pages until the ceiling.
      let cumulativeResults: number | undefined;
      let resultsSinceLastNew: number | undefined;
      try {
        const priors = await getAutonomousResultEvidencePriors(queryRunId, pageNumber);
        const currentRawResults = Math.max(0, Number(searchPage?.rawResultCount ?? extracted.length) || 0);
        cumulativeResults = priors.priorResults + currentRawResults;
        resultsSinceLastNew = Number(marginal.marginalNewCreators || 0) > 0
          ? 0
          : priors.priorSinceLastNew + currentRawResults;
      } catch (error) {
        console.warn('[Continuation] result-evidence inputs unavailable; falling back to page-streak stops:', error instanceof Error ? error.message : String(error));
      }
      const decisionV2 = evaluateContinuationV2({
        pageNumber,
        effectiveMaxPages,
        ceilingBound: bindingBound,
        hasNextPage: !!searchPage?.nextPageToken,
        // A missing continuation is the provider's own end signal. The old
        // `pageNumber >= providerMaxPages` guard turned the fixed page-10 cap
        // into a false PROVIDER_EXHAUSTED verdict; InnerTube now has no
        // provider page cap, so only an actually absent next page qualifies.
        providerExhausted: (providerKey === 'youtube-innertube' || providerKey === 'brave-search')
          && !searchPage?.nextPageToken,
        distinctCreators: metrics.distinctResults,
        cumulativeDistinctCreators: marginal.cumulativeUniqueCreators,
        newCreators: marginal.marginalNewCreators,
        pageConfirmedCreators: marginal.marginalFreshConfirmedCreators,
        pageQualityCreators: marginal.marginalFreshQualityCreators,
        pageNonTradingCreators: marginal.marginalNonTradingCreators,
        novelCandidateTerms,
        countryPrecision: metrics.countryPrecision,
        duplicateRatio,
        priorLowValueStreak: prior.v2Streaks.lowValue,
        priorDuplicateHeavyStreak: prior.v2Streaks.duplicateHeavy,
        priorWrongCountryStreak: prior.v2Streaks.wrongCountry,
        maxLowValuePages: maxLow,
        maxDuplicateHeavyPages: maxDuplicate,
        maxWrongCountryPages: maxWrongCountry,
        explorationPagesRemaining,
        queryMode: (queryRecord as { generation_mode?: 'EXPLORATION' | 'EXPLOITATION' | 'COLD_START' }).generation_mode,
        deferredOnly: observations.length === 0 && deferredResults > 0,
        nextPageQuotaAdmitted,
        runBudgetExhausted,
        globalSeenShare: novelty?.globalSeenShare,
        freshCreatorCandidates: novelty?.freshCandidates,
        freshConfirmedCreators: novelty?.freshConfirmed,
        cumulativeResults,
        resultsSinceLastNew,
      });
      const legacyDecision = v2Enabled ? null : evaluateContinuation({
        pageNumber, maxPages: Math.min(effectiveMaxPages, treatmentCapPages ?? effectiveMaxPages, trialCapPages ?? effectiveMaxPages),
        hasNextPage: !!searchPage?.nextPageToken,
        distinctCreators: metrics.distinctResults,
        cumulativeDistinctCreators: prior.cumulativeDistinctCreators,
        newCreators: metrics.newChannels, confirmedCreators: metrics.tradingConfirmed,
        qualityConfirmedCreators: metrics.qualityChannels,
        delayedConfirmedCreators: prior.delayedConfirmedCreators,
        delayedNonTradingCreators: prior.delayedNonTradingCreators,
        delayedQualityCreators: prior.delayedQualityCreators,
        countryPrecision: metrics.countryPrecision,
        duplicateRatio,
        consecutiveLowYieldPages: prior.consecutiveLowYieldPages,
        maxConsecutiveLowYieldPages: maxLow,
        deferredOnly: observations.length === 0 && deferredResults > 0,
        classificationPending: metrics.classificationPending,
      });
      const decision = v2Enabled ? decisionV2 : legacyDecision!;
      const usingV2 = v2Enabled;
      const deferDecision = usingV2 && decisionV2.defer;
      const stoppingReason = deferDecision
        ? decisionV2.primaryReason
        : decision.shouldContinue ? null : decision.primaryReason;
      searchPhaseTimingsMs.pageInputsMs += Date.now() - pageInputsStartedAt;
      const pageObservation = {
        queryRunId, pageNumber, inputPageToken: pageToken, nextPageToken: searchPage?.nextPageToken || null,
        retrievalLane, searchOrdering, rawResultCount: metrics.rawResults,
        distinctCreatorCount: metrics.distinctResults, knownCreators: metrics.knownChannels,
        newCreators: metrics.newChannels, confirmedCreators: metrics.tradingConfirmed,
        qualityConfirmedCreators: metrics.qualityChannels, averageQualityScore: metrics.averageQualityScore,
        countryPrecision: metrics.countryPrecision,
        communityDiversity: metrics.tradingConfirmed ? metrics.communitiesDiscovered / metrics.tradingConfirmed : 0,
        noveltyRatio: metrics.noveltyRatio,
        duplicateRatio,
        quotaUnits: providerQuotaUnits, decision, stoppingReason,
        pageMetrics: { ...metrics, cumulativeCountryRejected: marginal.cumulativeCountryRejected },
        retrievalConfigKey, retrievalTreatmentOrigin,
        elapsedMs: Date.now() - searchWorkerStartMs,
        retrievalMs: searchRetrievalGrossMs,
        processingMs: channelLoopEndMs - channelLoopStartMs,
        marginalNewCreators: marginal.marginalNewCreators,
        marginalConfirmedCreators: marginal.marginalConfirmedCreators,
        marginalQualityCreators: marginal.marginalQualityCreators,
        marginalFreshConfirmedCreators: marginal.marginalFreshConfirmedCreators,
        marginalFreshQualityCreators: marginal.marginalFreshQualityCreators,
        novelty,
        marginalNonTradingCreators: marginal.marginalNonTradingCreators,
        novelCandidateTerms,
        crossPageRepeatCreators: marginal.crossPageRepeatCreators,
        cumulativeUniqueCreators: marginal.cumulativeUniqueCreators,
        providerPageCostUnits: providerQuotaUnits,
        providerPageCostUsd: providerCostUsd,
        relevance: {
          countryPrecision: metrics.countryPrecision,
          tradingPrecision: metrics.tradingPrecision,
          qualityShare: metrics.distinctResults ? metrics.qualityChannels / metrics.distinctResults : 0,
        },
        marginalUtilityV2: usingV2 ? decisionV2.marginalUtility : decision.marginalUtility,
        continuationDecisionV2: usingV2 ? decisionV2 : null,
        resumeMode: resumeModeForProvider(providerKey),
        deferredReason: usingV2 ? decisionV2.deferReason : null,
        phaseTimingsMs: { ...searchPhaseTimingsMs },
      };
      const pagePersistStartedAt = Date.now();
      let pageTimingsSaved = false;
      let pageWriteCompleted = false;
      const saveCompletedPageTimings = async () => {
        if (pageTimingsSaved || !pageWriteCompleted) return;
        pageTimingsSaved = true;
        const completedAt = Date.now();
        searchPhaseTimingsMs.pagePersistMs += completedAt - pagePersistStartedAt;
        pageObservation.elapsedMs = completedAt - searchWorkerStartMs;
        pageObservation.phaseTimingsMs = { ...searchPhaseTimingsMs };
        await updateAutonomousPagePhaseTimings(
          queryRunId,
          pageNumber,
          pageObservation.phaseTimingsMs,
          pageObservation.elapsedMs,
        ).catch(error => console.warn(JSON.stringify({
          event: 'autonomous_page_phase_timings_update_failed',
          queryRunId,
          pageNumber,
          reason: error instanceof Error ? error.message : String(error),
          timestamp: new Date().toISOString(),
        })));
      };
      // Only the worker whose insert actually committed owns the timing
      // sample. A duplicate writer whose ON CONFLICT DO NOTHING insert was
      // rejected must not overwrite the durable elapsed/phase snapshot.
      try {
        pageWriteCompleted = await recordAutonomousPage(pageObservation);
        // The page is now durable. A strict replay failure retries from the saved
        // page through recovery, without buying the provider page again.
        await replayPageAdmissionOutcomesSafe(queryRunId, pageNumber, true);
      } catch (error) {
        // The page row may already be committed even though replay failed.
        // Persist the completed phase/elapsed snapshot best-effort so recovery
        // sees the same boundary, but never mask the replay error.
        if (pageWriteCompleted) {
          try { await saveCompletedPageTimings(); } catch {}
        }
        throw error;
      }
      try{await recordPassivePage({query,jobId:job.id,observation:pageObservation});}catch(shadowError){console.error('[Phase 5 shadow] Passive page write failed.',shadowError);await recordShadowFailure({queryRunId,jobId:job.id,stage:'PAGE_OUTCOME',error:shadowError}).catch(()=>undefined);}
      await saveCompletedPageTimings();
      if (!queryResultHold && deferDecision) {
        if (decisionV2.deferReason === 'QUOTA') await deferAutonomousRunForQuota(queryRunId, decisionV2.primaryReason);
        else await deferAutonomousRunForTime(queryRunId, decisionV2.primaryReason);
        await completeJob(job.id);
        return true;
      }
      const [admissionOutcomes, admissionPageOutcomes, admissionRunYield] = await Promise.all([
        getAdmissionRunOutcomes(queryRunId).catch(error => {
          if (isMissingAdmissionSchemaError(error)) return null;
          throw error;
        }),
        getAdmissionPageOutcomes(queryRunId, pageNumber).catch(error => {
          if (isMissingAdmissionSchemaError(error)) return null;
          throw error;
        }),
        getAutonomousRunSettledYield(queryRunId).catch(() => null),
      ]);
      const admissionGuard = admissionOutcomes && admissionPageOutcomes
        ? evaluateQueryAdmissionGuard({
            pageNumber,
            // Page-level admission evidence drives page-level stops. Run-level
            // cumulative outcomes are intentionally not used here.
            outcomes: admissionPageOutcomes,
            tradingPrecision: metrics.tradingPrecision,
            qualityChannels: metrics.qualityChannels,
            tradingConfirmed: metrics.tradingConfirmed,
            freshConfirmedCreators: marginal.marginalFreshConfirmedCreators,
            productiveContinuation: decision.shouldContinue === true && decision.primaryReason === 'CONTINUE_PRODUCTIVE',
            runQualityChannels: admissionRunYield?.qualityChannels,
            runTradingConfirmed: admissionRunYield?.tradingConfirmed,
            runClassificationPending: admissionRunYield?.classificationPending,
            runYieldAvailable: admissionRunYield !== null,
            classificationPending: metrics.classificationPending,
            priorZeroQualityPages: prior.v2Streaks.lowValue,
            priorQueryRuns: Number(queryRecord.times_executed || 0),
            priorQueryQualityChannels: Number(queryRecord.quality_channels_found || 0),
            priorQueryUniqueChannels: Number(queryRecord.unique_channels_found || 0),
          })
        : { stop: false, quarantine: false, reasonCodes: [] as string[] };
      // Pending admission verdicts are a temporary evidence wait. Hard
      // ceilings/budgets/no-next-page remain terminal; a low-value,
      // wrong-country or low-novelty stop is provisional and must wait for
      // this page's own admission verdicts before finalizing. Duplicate-heavy
      // stays terminal because page-local channel IDs already prove the page
      // repeated what the catalog knows. Run-level pending outcomes from an
      // earlier page must not reopen a later page.
      // Page-level pending count, independent of the query-contamination guard
      // (which deliberately does not judge page 1). A page-1 LOW_NOVELTY_PROBE
      // is exactly the case where a pending verdict can change the stop.
      const admissionPageUnresolved = (Number(admissionPageOutcomes?.pending || 0) > 0
        || Number((admissionPageOutcomes as any)?.deferred || 0) > 0)
        && !queryResultHold
        && continuationEnabled;
      const admissionPagePending = admissionPageUnresolved;
      // Deferred-only pages (no PENDING, only PROVIDER_DEFERRED) are
      // equally unfinalizable: the guard's defer flag only fires on
      // pending, so unresolved-deferred pages must suppress terminal
      // contamination/quarantine here too and mark for settlement.
      const admissionDeferEligible = admissionPagePending
        && (admissionGuard.defer === true || Number((admissionPageOutcomes as any)?.deferred || 0) > 0)
        && decision.shouldContinue === true;
      if (admissionDeferEligible) {
        // Discovery decoupling: ADMISSION_PENDING_WAIT now gates only
        // FINALIZATION of this page's stop/contamination decision, never
        // fetch continuation. Mark the page admission-deferred (the
        // settlement sweep owns finalization) and fall through to the
        // normal continuation enqueue below, still bounded by portfolio
        // reservation, page ceilings and duplicate protections. Provider
        // exhaustion therefore cannot freeze discovery. Marker failure
        // propagates: without the durable marker the settlement sweep
        // could never finalize this page, so the job retries instead of
        // advancing without it.
        await markAutonomousPageDeferredForAdmission(queryRunId, pageNumber);
      }
      // A low-value/wrong-country/novelty stop is provisional while this
      // page's own admissions are unresolved. Do not finalize it on incomplete
      // evidence; defer and re-evaluate after settlement. Real ceilings,
      // budget exhaustion, no-next-page, provider exhaustion and
      // duplicate-heavy stay terminal.
      const admissionReviewEligible = admissionPagePending
        && decision.shouldContinue === false
        && Boolean(searchPage?.nextPageToken)
        && !ADMISSION_REVIEW_HARD_STOP_REASONS.has(String(decision.primaryReason));
      if (admissionReviewEligible) {
        await deferAutonomousRunForAdmissionReview(queryRunId, pageNumber, admissionGuard.reasonCodes.join(','));
        await completeJob(job.id);
        return true;
      }
      // A provisional pending-admission guard must never be recorded as
      // terminal contamination, including on a final page with no cursor.
      if (admissionGuard.stop && !admissionGuard.defer && !admissionDeferEligible) {
        await (await getDb()).query(
          `UPDATE autonomous_query_page_observations SET stopping_reason=$3,decision_reason_codes=COALESCE(decision_reason_codes,'[]'::jsonb)||$4::jsonb WHERE query_run_id=$1 AND page_number=$2`,
          [queryRunId, pageNumber, 'ADMISSION_CONTAMINATION', JSON.stringify(admissionGuard.reasonCodes)],
        ).catch(error => console.warn('[AdmissionGuard] failed to record page stop reason:', error));
        if (admissionGuard.quarantine && queryId) {
          await quarantineQuery(queryId, admissionGuard.reasonCodes).catch(error => console.warn('[AdmissionGuard] failed to quarantine query:', error));
        }
        console.warn(JSON.stringify({
          event: 'query_admission_contamination',
          queryRunId,
          queryId: queryId || null,
          pageNumber,
          reasonCodes: admissionGuard.reasonCodes,
          outcomes: admissionOutcomes,
          timestamp: new Date().toISOString(),
        }));
      }
      if ((!admissionGuard.stop || admissionDeferEligible) && shouldContinueSearchAfterConsistency({
        queryResultHold,
        continuationEnabled,
        decisionShouldContinue: decision.shouldContinue === true,
        hasNextPageToken: Boolean(searchPage?.nextPageToken),
      })) {
        let incPageReservationId: string | undefined;

        // Incremental Treatment Page Quota Reservation Boundary
        if (retrievalTreatmentOrigin === 'CANARY_TREATMENT' && pageNumber >= 1) {
          const incRes = await reserveIncrementalTreatmentPageQuota({ queryRunId, pageNumber: pageNumber + 1, providerQuotaUnits: allocatedProvider.costDomain==='YOUTUBE_DATA_API' ? 100 : 0 });
          if (!incRes.authorized) {
            console.log(`[Phase 9 Continuation] Incremental page continuation denied by treatment quota caps for run ${queryRunId}: ${incRes.reason}`);
            await completeJob(job.id);
            return true;
          }
          incPageReservationId = incRes.pageReservationId;
        }

        // Continuation is bounded page by page against the shared portfolio
        // floor. Selection only reserved the first page, so the budget check
        // must happen here rather than forcing the pagination ceiling into
        // the pre-run reservation. The reservation update and child enqueue
        // share one transaction: a failed enqueue must not leave committed
        // quota that consumes portfolio budget during retries.
        const continuationDb = await getDb();
        const continuationClient = await continuationDb.connect();
        let portfolioPage: { authorized: boolean; reason: string };
        let continuationCommitted = false;
        try {
          await continuationClient.query('BEGIN');
          portfolioPage = await reservePortfolioContinuationPage({
            queryRunId,
            pageNumber: pageNumber + 1,
            providerQuotaUnits: allocatedProvider.costDomain==='YOUTUBE_DATA_API' ? 100 : 0,
            clientOverride: continuationClient,
          });
          if (portfolioPage.authorized) {
            await updateQueryRunProgress(queryRunId, {
              nextPageToken: searchPage.nextPageToken,
              resumeMode: resumeModeForProvider(providerKey),
              continuationStatus: 'RUNNING',
              lastPageAt: new Date().toISOString(),
              explorationPagesRemaining: usingV2 ? decisionV2.explorationPagesRemaining : explorationPagesRemaining,
            }, continuationClient);
            // Atomic child job enqueue + page reservation commit
            await enqueueChildAndCommitPageReservation({
              pageReservationId: incPageReservationId,
              queryRunId,
              jobType: 'SEARCH_YOUTUBE',
              jobPayload: {
                ...job.payload,
                pageNumber: pageNumber + 1,
                pageToken: searchPage.nextPageToken
              },
              priority: AUTONOMOUS_CONTINUATION_JOB_PRIORITY,
              maxAttempts: 3,
              idempotencyKey: `search-run:${queryRunId}:page:${pageNumber + 1}`,
              clientOverride: continuationClient,
            });
            await continuationClient.query('COMMIT');
            continuationCommitted = true;
          } else {
            await continuationClient.query('ROLLBACK');
          }
        } catch (error) {
          await continuationClient.query('ROLLBACK').catch(() => undefined);
          // `enqueueChildAndCommitPageReservation` releases the page
          // reservation through this transaction's client; that release is
          // undone by the ROLLBACK. Release it again in its own transaction so
          // a failed continuation cannot keep the canary slot reserved.
          if (incPageReservationId && !continuationCommitted) {
            await releaseIncrementalTreatmentPageReservation(incPageReservationId, queryRunId)
              .catch(releaseError => console.warn('[Phase 9 Continuation] Failed to release treatment page reservation after rollback:', releaseError));
          }
          throw error;
        } finally {
          continuationClient.release();
        }
        if (!portfolioPage.authorized) {
          if (incPageReservationId) {
            await releaseIncrementalTreatmentPageReservation(incPageReservationId, queryRunId)
              .catch(error => console.warn('[Phase 9 Continuation] Failed to release treatment page reservation after portfolio denial:', error));
          }
          console.log(`[Phase 9 Continuation] Portfolio continuation denied for run ${queryRunId}: ${portfolioPage.reason}`);
          if (portfolioPage.reason !== 'PORTFOLIO_BUDGET_EXHAUSTED') {
            // A reservation error is retryable. Completing the run here would
            // mislabel a transient database failure as budget exhaustion.
            throw new Error(`Continuation reservation failed: ${portfolioPage.reason}`);
          }
          await (await getDb()).query(
            `UPDATE autonomous_query_page_observations SET stopping_reason=$3 WHERE query_run_id=$1 AND page_number=$2`,
            [queryRunId, pageNumber, 'PORTFOLIO_BUDGET_EXHAUSTED'],
          ).catch(error => console.warn('[Phase 9 Continuation] Failed to record portfolio stop reason:', error));
          // Fall through to finalization: the run stops cleanly with the
          // pages it was authorized to execute.
        } else {
          await completeJob(job.id);
          return true;
        }
      }
      // Keep the rewalk signal truthful when the provider had to fall back to
      // a numeric cursor because no continuation token was available.
      const continuationResumeMode: ContinuationResumeMode = providerKey === 'youtube-innertube'
        && Boolean(searchPage?.nextPageToken)
        && !String(searchPage?.nextPageToken).startsWith(INNERTUBE_TOKEN_CURSOR_PREFIX)
        ? 'REWALK'
        : resumeModeForProvider(providerKey);
      await finalizeAutonomousSearchRun({
        job, workerId, queryRunId, queryId, query, country, pageNumber,
        retrievalLane, searchOrdering, retrievalConfigKey,
        pageMetrics: metrics,
        allocatedProvider,
        providerCostUsd,
        searchWorkerStartMs,
        searchQuotaWaitMs,
        searchRetrievalGrossMs,
        searchTopUpWaitMs,
        channelLoopStartMs,
        channelLoopEndMs,
        phaseTimingsMs: searchPhaseTimingsMs,
        trial,
        nextPageToken: queryResultHold ? null : (searchPage?.nextPageToken || null),
        createContinuation: queryResultHold ? false : shouldCreateContinuationSegment({
          paginationEnabled: continuationEnabled,
          usingV2,
          primaryReason: decision.primaryReason,
          bindingBound,
          hasNextPage: Boolean(searchPage?.nextPageToken),
        }),
        continuationExplorationPagesRemaining: usingV2 ? decisionV2.explorationPagesRemaining : explorationPagesRemaining,
        continuationResumeMode,
        queryHold: queryResultConsistency,
      });
      if (queryResultHold) {
        // completeQueryRun recomputes collection from the empty/held page
        // metrics. Re-assert the terminal hold after finalization so a later
        // selector cannot promote or re-use the query.
        await holdQueryForResultConsistency(queryId, queryRunId, {
          policyVersion: queryResultConsistency!.policyVersion,
          reasonCodes: queryResultConsistency!.reasonCodes,
          incompatibleShare: queryResultConsistency!.incompatibleShare,
          sampleSize: queryResultConsistency!.sampleSize,
          incompatibleScripts: queryResultConsistency!.incompatibleScripts,
          expectedScripts: queryResultConsistency!.expectedScripts,
          country,
          query,
        });
      }
    }
    await completeJob(job.id);
    return true;
    });
  } catch (err: any) {
    if (err instanceof ExcludedCountryError) {
      // A policy change can make an already-persisted job ineligible. Consume it
      // without retrying so it can never spend external API quota.
      // Classification jobs never own the search run: the run already completed
      // before classification started, so a later policy change must not fail it.
      const runId = job.type === CLASSIFICATION_JOB_TYPE || job.type === 'PROCESS_DISCOVERED_CHANNEL' ? '' : String(job.payload?.queryRunId || '');
      if (runId) await failQueryRun(runId, err, true);
      if (job.type === CLASSIFICATION_JOB_TYPE || job.type === 'PROCESS_DISCOVERED_CHANNEL') {
        const channelId = String(job.payload?.channelId || '');
        if (channelId) {
          await deleteClassificationPlaceholder(channelId).catch(() => undefined);
          await reconcileClassificationSighting({channelId,funnelOutcome:'COUNTRY_REJECTED',countryOutcome:'REJECTED',tradingOutcome:'UNCERTAIN',persisted:false,jobId:job.id}).catch(() => undefined);
        }
      }
      if(investigationId&&investigationStepId)await completeInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,resultingStatus:'POLICY_REJECTED',output:{reason:'COUNTRY_POLICY_CHANGED'}});else await completeJob(job.id);
      return true;
    }
    if (isYouTubeSearchQueryQuarantineFailure(err)) {
      const quarantineQueryId = Number(job.payload?.queryId);
      const inputKind = String((err as { inputKind?: unknown }).inputKind || '');
      if (inputKind === 'searchQuery' && Number.isFinite(quarantineQueryId) && quarantineQueryId > 0) {
        await coolQueryForProviderQuarantine(
          quarantineQueryId,
          inputKind,
          String((err as { inputValue?: unknown }).inputValue || ''),
          undefined,
          {
            provider: String((err as { provider?: unknown }).provider || 'youtube'),
            operation: String((err as { operation?: unknown }).operation || ''),
            signature: String((err as { signature?: unknown }).signature || ''),
          },
        ).catch(error => {
          console.warn('[YouTubeQuarantine] Failed to cool the query:', error instanceof Error ? error.message : String(error));
        });
      }
    }
    const disposition=await failJob(job.id, err);
    const terminal=disposition==='FAILED';
    if(investigationId&&investigationStepId)await failInvestigationStep({investigationId,stepId:investigationStepId,jobId:job.id,attempt:job.attempts,terminal,failureClass:String(err?.code||err?.name||'WORKER_FAILURE')}).catch(error=>console.error(`[Investigation:${investigationId}] Failure transition failed:`,error));
    if (job.type === 'MANUAL_SEARCH_PAGE' && terminal) await failManualSearch(String(job.payload.sessionId||''), err);
    if (job.type === 'POST_APPROVAL_ENRICH' && terminal) {
      const channelId = String(job.payload?.channelId || '');
      const channel = channelId ? await getChannelById(channelId) : null;
      if (channel) {
        const projection = resolveTerminalEnrichmentFailure(channel, terminal);
        if (projection.shouldProject) {
          channel.scan_status = projection.scanStatus;
          channel.trading_status = projection.tradingStatus;
          channel.discord_status = projection.discordStatus;
          channel.discord_validation_status = projection.discordValidationStatus;
          channel.scan_attempts = Math.max(channel.scan_attempts || 0, job.attempts);
          channel.last_checked = new Date().toISOString();
          await upsertChannel(channel);
        }
      }
    }
    if (job.type === 'ENRICH_CHANNEL' && terminal) {
      const channelId = String(job.payload?.channelId || '');
      const channel = channelId ? await getChannelById(channelId) : null;
      if (channel && channel.trading_status === 'UNCERTAIN') {
        channel.scan_status = isProviderDeferredEnrichmentError(err) ? 'PROVIDER_DEFERRED' : 'FAILED';
        channel.trading_status = 'UNCERTAIN';
        channel.scan_attempts = job.attempts;
        channel.last_checked = new Date().toISOString();
        await upsertChannel(channel);
        void recordAdmissionShadow({channelId,priorState:'NOT_EVALUATED',classificationStatus:'UNCERTAIN',investigationState:'OPERATIONALLY_BLOCKED',operationalFailure:true,candidateHypothesis:{},evidenceCoverage:{failureClass:String(err?.code||err?.name||'WORKER_FAILURE')}})
          .catch(error=>console.warn(`[CandidateAdmission] operational-failure shadow write failed for ${channelId}:`,error instanceof Error?error.message:error));
      }
    }
    if ((job.type === CLASSIFICATION_JOB_TYPE || job.type === 'PROCESS_DISCOVERED_CHANNEL') && terminal) {
      const channelId = String(job.payload?.channelId || '');
      const scanStatus = isProviderDeferredEnrichmentError(err) ? 'PROVIDER_DEFERRED' : 'FAILED';
      // Conditional projection: only an untouched placeholder may become a
      // failure. Re-read before reconciliation so a verdict committed by a
      // concurrent inline run is never overwritten by this stale snapshot.
      const projected = channelId
        ? await projectClassificationFailureIfPending(channelId, job.attempts, scanStatus)
        : false;
      if (projected) {
        void recordAdmissionShadow({channelId,priorState:'NOT_EVALUATED',classificationStatus:'UNCERTAIN',investigationState:'OPERATIONALLY_BLOCKED',operationalFailure:true,candidateHypothesis:{},evidenceCoverage:{failureClass:String(err?.code||err?.name||'WORKER_FAILURE'),stage:'CLASSIFY_DISCOVERED_CHANNEL'}})
          .catch(error=>console.warn(`[CandidateAdmission] classification-failure shadow write failed for ${channelId}:`,error instanceof Error?error.message:error));
      }
      const channel = channelId ? await getChannelById(channelId) : null;
      if (channelId) {
        await reconcileClassificationResult({channelId,jobId:job.id,channel,persisted:Boolean(channel)});
      }
    }
    if (job.type === 'RETRY_COMMUNITY_ACQUISITION' && terminal) {
      const db = await getDb();
      const markerRes = await db.query(`SELECT payload->>'gate3CrawlCompleted' AS done FROM jobs WHERE id = $1`, [job.id]).catch(() => null);
      const settleExhausted = job.payload?.gate3CrawlCompleted === true
        || err?.code === 'POST_ADMISSION_SETTLE_FAILED'
        || markerRes?.rows?.[0]?.done === 'true';
      if (settleExhausted) {
        const channelId = String(job.payload?.channelId || '');
        try {
          const markerUpdate = await db.query(
            `UPDATE jobs SET payload = payload || jsonb_build_object('postAdmissionSettleFailed', true, 'postAdmissionSettleFailedAt', $2::text), updated_at = now() WHERE id = $1`,
            [job.id, new Date().toISOString()],
          );
          if (!markerUpdate.rowCount) {
            console.error(JSON.stringify({
              event: 'admission_post_settlement_marker_write_failed',
              jobId: job.id,
              channelId: channelId || null,
              attempts: job.attempts,
              reason: 'zero_rows_updated',
              timestamp: new Date().toISOString(),
            }));
          }
        } catch (markerError) {
          console.error(JSON.stringify({
            event: 'admission_post_settlement_marker_write_failed',
            jobId: job.id,
            channelId: channelId || null,
            attempts: job.attempts,
            reason: String(markerError instanceof Error ? markerError.message : markerError).slice(0, 300),
            stack: markerError instanceof Error ? markerError.stack?.slice(0, 500) : undefined,
            timestamp: new Date().toISOString(),
          }));
        }
        console.warn(JSON.stringify({
          event: 'admission_post_settlement_exhausted',
          jobId: job.id,
          channelId: channelId || null,
          attempts: job.attempts,
          reason: String(err instanceof Error ? err.message : err).slice(0, 300),
          timestamp: new Date().toISOString(),
        }));
      } else {
        const channelId=String(job.payload?.channelId||'');
        const channel=channelId?await getChannelById(channelId):null;
        if(channel)await upsertChannel(projectTerminalCommunityRetryFailure(channel,job.attempts,new Date().toISOString()));
      }
    }
    const runId = job.type === CLASSIFICATION_JOB_TYPE || job.type === 'PROCESS_DISCOVERED_CHANNEL' ? '' : String(job.payload?.queryRunId || '');
    if (runId) await failQueryRun(runId, err, terminal);
    return false;
  } finally {
    clearInterval(heartbeat);
  }
  });
}

export interface ContinuationResumePlan<T extends { country: string; runId: string; marginalUtility?: number; lastPageAt?: string | null; resumeAt?: string | null }> {
  /**
   * Ranked candidates in rotated country order. The default is one run per
   * country; callers may retain a fallback list per country so a blocked top
   * candidate can be skipped without starving the country.
   */
  selected: T[];
  /** Pending runs that stay deferred to a later sweep; never dropped. */
  deferred: T[];
  /** ceil(totalPendingContinuations / activeCountries) + 1. */
  perCountryCap: number;
  rotation: number;
  nextFairnessCursor: number;
  countryOrder: string[];
}

/**
 * Pure continuation fairness policy (CDL §6.9): rotate countries by the
 * persisted continuation cursor, then give each country one slot ordered by
 * marginal utility descending, oldest pending age, then run ID. One slot per
 * country per sweep is the stronger form of "no country gets a second before
 * every country gets a first"; the per-country cap remains the hard bound for
 * the deferred backlog.
 *
 * `maxCountries` bounds how many countries one sweep may schedule. The cursor
 * advances by the number selected, so when pending countries exceed the sweep
 * limit every country is still reached within a bounded number of sweeps.
 * `maxCandidatesPerCountry` retains ranked fallbacks; the reconciler tries
 * them in order until one enqueues, then skips the rest for that country.
 * Exported for deterministic tests.
 */
export function planContinuationResume<T extends { country: string; runId: string; marginalUtility?: number; lastPageAt?: string | null; resumeAt?: string | null }>(
  runs: T[],
  fairnessCursor: number,
  activeCountries: number,
  maxCountries = Number.POSITIVE_INFINITY,
  maxCandidatesPerCountry = 1,
): ContinuationResumePlan<T> {
  const byCountry = new Map<string, T[]>();
  for (const run of runs) {
    const key = run.country.toLowerCase();
    const bucket = byCountry.get(key);
    if (bucket) bucket.push(run);
    else byCountry.set(key, [run]);
  }
  const countryOrder = [...byCountry.keys()].sort((a, b) => a.localeCompare(b));
  if (!countryOrder.length) {
    return { selected: [], deferred: [], perCountryCap: 0, rotation: 0, nextFairnessCursor: 0, countryOrder: [] };
  }
  const cursor = Number.isFinite(fairnessCursor) ? Math.max(0, Math.floor(fairnessCursor)) : 0;
  const rotation = cursor % countryOrder.length;
  const rotatedCountries = [...countryOrder.slice(rotation), ...countryOrder.slice(0, rotation)];
  const countryBudget = Number.isFinite(maxCountries)
    ? Math.max(0, Math.min(rotatedCountries.length, Math.trunc(maxCountries)))
    : rotatedCountries.length;
  const selectedCountries = rotatedCountries.slice(0, countryBudget);
  const age = (run: T) => {
    // Prefer the SQL age anchor (last_page_at, else started_at, else
    // scheduled_at) so a truncated country shortlist is ordered exactly like
    // the query that produced it. lastPageAt remains the fallback for callers
    // that predate resumeAt.
    const anchor = run.resumeAt ?? run.lastPageAt;
    const parsed = anchor ? Date.parse(anchor) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  };
  const selected: T[] = [];
  const selectedIds = new Set<string>();
  for (const country of selectedCountries) {
    const candidates = [...(byCountry.get(country) || [])].sort((a, b) =>
      Number(b.marginalUtility || 0) - Number(a.marginalUtility || 0)
      || age(a) - age(b)
      || a.runId.localeCompare(b.runId));
    const fallbackCount = Number.isFinite(maxCandidatesPerCountry)
      ? Math.max(1, Math.trunc(maxCandidatesPerCountry))
      : candidates.length;
    for (const pick of candidates.slice(0, fallbackCount)) {
      selected.push(pick);
      selectedIds.add(pick.runId);
    }
  }
  const deferred = runs.filter(run => !selectedIds.has(run.runId));
  // A partial sweep advances by the number of countries it covered; a full
  // sweep keeps the original one-country rotation so ordering still varies.
  const advance = selectedCountries.length >= countryOrder.length
    ? 1
    : Math.max(1, selectedCountries.length);
  return {
    selected,
    deferred,
    perCountryCap: Math.ceil(runs.length / Math.max(1, activeCountries)) + 1,
    rotation,
    nextFairnessCursor: (rotation + advance) % countryOrder.length,
    countryOrder: rotatedCountries,
  };
}

/**
 * Guardrail 3 — settlement sweep for admission-deferred pages.
 *
 * Discovery decoupling means pagination advances while a page's admissions
 * are still pending, so the resume boundary (which only examines the
 * latest completed page) can no longer own every deferred page's
 * finalization. This sweep owns it: for every page still marked
 * deferred_reason='ADMISSION', once its candidates have fully settled
 * (no PENDING/VERIFYING and no unresolved PROVIDER_DEFERRED), re-apply the
 * existing admission guard and settle the page (finalize / continue /
 * quarantine) idempotently. A page is NEVER finalized while any candidate
 * still requires a future provider decision — including after successor
 * failures, because PROVIDER_DEFERRED candidates remain counted here
 * until they reach a durable outcome or a scheduled wake-up resolves.
 */
export async function settleAdmissionDeferredPages(limit = 200): Promise<{ settled: number; skipped: number }> {
  let settled = 0;
  let skipped = 0;
  const pages = await listAdmissionDeferredPages(limit).catch(() => [] as Array<{ runId: string; pageNumber: number; shouldContinue: boolean }>);
  for (const page of pages) {
    try {
      const outcomes = await getAdmissionPageOutcomes(page.runId, page.pageNumber);
      const unsettled = Number(outcomes.pending || 0) > 0 || Number((outcomes as any).deferred || 0) > 0;
      if (unsettled) { skipped++; continue; }
      await replayPageAdmissionOutcomesSafe(page.runId, page.pageNumber, true).catch(() => undefined);
      const observation = await getAutonomousPageObservation(page.runId, page.pageNumber).catch(() => null);
      if (!observation || observation.deferredReason !== 'ADMISSION') { skipped++; continue; }
      const runRow = await (await getDb()).query(
        `SELECT query_id, next_page_token, resume_mode, continued_to_run_id FROM query_runs WHERE id=$1 LIMIT 1`,
        [page.runId],
      ).catch(() => ({ rows: [] as any[] }));
      const run = runRow.rows?.[0];
      if (!run) { skipped++; continue; }
      const [settledMetrics, settledMarginal, settledRunYield] = await Promise.all([
        getAutonomousPageSettledGuardMetrics(page.runId, page.pageNumber).catch(() => null),
        getAutonomousPageMarginalMetrics(page.runId, page.pageNumber).catch(() => null),
        getAutonomousRunSettledYield(page.runId).catch(() => null),
      ]);
      if (!settledMetrics || !settledMarginal) { skipped++; continue; }
      const queryRecord = await getQueryById(Number(run.query_id)).catch(() => null);
      const priorState = await getAutonomousContinuationState(page.runId, page.pageNumber).catch(() => null);
      const guard = evaluateQueryAdmissionGuard({
        pageNumber: page.pageNumber,
        outcomes,
        tradingPrecision: settledMetrics.tradingPrecision,
        qualityChannels: settledMetrics.qualityChannels,
        tradingConfirmed: settledMetrics.tradingConfirmed,
        freshConfirmedCreators: settledMarginal.marginalFreshConfirmedCreators,
        productiveContinuation: observation.shouldContinue === true && String(observation.primaryReason) === 'CONTINUE_PRODUCTIVE',
        runQualityChannels: settledRunYield?.qualityChannels,
        runTradingConfirmed: settledRunYield?.tradingConfirmed,
        runClassificationPending: settledRunYield?.classificationPending,
        runYieldAvailable: settledRunYield !== null,
        classificationPending: settledMetrics.classificationPending,
        priorZeroQualityPages: priorState?.v2Streaks?.lowValue ?? 0,
        priorQueryRuns: Number(queryRecord?.times_executed || 0),
        priorQueryQualityChannels: Number(queryRecord?.quality_channels_found || 0),
        priorQueryUniqueChannels: Number(queryRecord?.unique_channels_found || 0),
      });
      if (guard.stop && !guard.defer) {
        const changed = await settleAutonomousPageAdmissionDeferral(page.runId, page.pageNumber, false, 'ADMISSION_CONTAMINATION', guard.reasonCodes, false, settledMarginal.marginalNewCreators);
        if (changed) {
          settled++;
          if (guard.quarantine) {
            await quarantineQuery(Number(run.query_id), guard.reasonCodes).catch(() => undefined);
          }
        }
        continue;
      }
      // Per-PAGE cursor, never the run-level one: query_runs.next_page_token
      // is the LATEST page's cursor, so a later NO_NEXT_PAGE (NULL) would
      // overwrite this earlier decoupled page's continuation (and a later
      // cursor would wrongly continue a page that had none).
      const hasCursor = Boolean(observation.nextPageToken) && observation.resumeMode !== 'NONE';
      const wasProvisionalStop = observation.shouldContinue === false;
      const stopReason = String(observation.stoppingReason || observation.primaryReason || '');
      const lowNoveltyStop = stopReason === 'LOW_NOVELTY' || stopReason === 'LOW_NOVELTY_PROBE';
      // Mirror resumeOrphanedAutonomousPages exactly: a new creator alone
      // never reopens a provisional LOW_NOVELTY stop. This sweep runs
      // BEFORE that guard, so it must apply the same rule or it would
      // clear the deferred marker and flip should_continue ahead of it.
      const settledProductive = Number(settledMarginal.marginalFreshConfirmedCreators || 0) > 0
        || Number(settledMarginal.marginalFreshQualityCreators || 0) > 0
        || (!lowNoveltyStop && Number(settledMarginal.marginalNewCreators || 0) > 0);
      if (wasProvisionalStop && !settledProductive) {
        const changed = await settleAutonomousPageAdmissionDeferral(page.runId, page.pageNumber, false, observation.stoppingReason || observation.primaryReason, [], false, settledMarginal.marginalNewCreators);
        if (changed) settled++;
        continue;
      }
      const changed = await settleAutonomousPageAdmissionDeferral(
        page.runId, page.pageNumber, hasCursor, hasCursor ? null : 'NO_NEXT_PAGE', [], wasProvisionalStop && settledProductive, settledMarginal.marginalNewCreators,
      );
      if (changed) settled++;
    } catch (error) {
      console.warn('[AdmissionSettlement] page settlement failed:', error instanceof Error ? error.message : String(error));
      skipped++;
    }
  }
  return { settled, skipped };
}

/**
 * Orphan reconciler for resumable autonomous runs. Enqueues exactly one
 * missing next-page job per eligible run, at most one continuation per country
 * per sweep, under a per-run advisory lock. Never bypasses quota admission:
 * the worker's normal reservation gate still applies to the resumed page.
 */
export async function resumeOrphanedAutonomousPages(options: {
  force?: boolean;
  limit?: number;
  /**
   * Maximum new page jobs this sweep may enqueue. Omitted means the current
   * configured queue headroom, so maintenance and producer sweeps share the
   * same watermark instead of letting a forced sweep enqueue up to 50 pages.
   */
  maxEnqueued?: number;
  now?: Date;
} = {}): Promise<{ swept: boolean; enqueued: number; skipped: number; unavailable: number }> {
  const nowMs = (options.now || new Date()).getTime();
  if (!options.force && nowMs - lastAutonomousResumeSweepAt < 5 * 60_000) {
    return { swept: false, enqueued: 0, skipped: 0, unavailable: 0 };
  }
  lastAutonomousResumeSweepAt = nowMs;
  const enabled = await getAppSetting('autonomous_pagination_enabled', 'true') === 'true';
  // The CDL master switch stops new continuation work as well as the worker
  // paths; operators must not need to flip several independent settings.
  const cdlEnabled = await getAppSetting('country_discovery_loop_enabled', 'true') === 'true';
  // The maintenance sweep is a producer like any other: an operator pause must
  // stop it too, otherwise the tick keeps buying provider pages while Query
  // Intelligence is paused.
  const paused = await getAppSetting('query_intelligence_paused', 'false') === 'true';
  if (!enabled || !cdlEnabled || paused) {
    return { swept: true, enqueued: 0, skipped: 0, unavailable: 0 };
  }
  // The store returns a ranked fallback list per pending country, without a
  // global row limit, so the fairness cursor can rotate across every country
  // and a blocked top candidate cannot starve another run in that country.
  // Settlement sweep first (Guardrail 3): finalize admission-deferred
  // pages whose pagination already advanced. Idempotent; never enqueues.
  await settleAdmissionDeferredPages().catch(() => undefined);
  const runs = await listPendingAutonomousRuns();
  if (!runs.length) return { swept: true, enqueued: 0, skipped: 0, unavailable: 0 };
  // Continuation fairness cursor: rotate countries every sweep so a low-yield
  // country cannot be starved by older high-yield pages. The cursor is
  // independent of the new-query country cursor. `limit` bounds countries per
  // sweep, not rows; the cursor advances by the number covered.
  const fairnessCursor = Math.max(0, Number(await getAppSetting('autonomous_continuation_fairness_cursor', '0')) || 0);
  const activeCountryKeys = await resolveActiveAutonomousCountryKeys();
  const activeCountries = Math.max(1, activeCountryKeys.size);
  const sweepCountryLimit = Math.max(1, Math.min(500, Math.trunc(options.limit || 50) || 50));
  // The forced producer sweep runs before queue-depth admission. Bound it by
  // the available headroom so recovery itself cannot overshoot the target
  // queue depth. At most one page is enqueued per selected country. Callers
  // that omit the limit (the maintenance sweep) get the same headroom bound.
  const maxEnqueued = options.maxEnqueued === undefined
    ? Math.max(0, resolveDiscoveryTargetQueueDepth(
        await getAppSetting('discovery_target_queue_depth', ''),
        process.env.DISCOVERY_TARGET_QUEUE_DEPTH,
      ) - await getAutonomousQueueDepth())
    : Math.max(0, Math.trunc(options.maxEnqueued) || 0);
  const boundedCountryLimit = Number.isFinite(maxEnqueued)
    ? Math.min(sweepCountryLimit, maxEnqueued)
    : sweepCountryLimit;
  const plan = planContinuationResume(
    runs,
    fairnessCursor,
    activeCountries,
    boundedCountryLimit,
    AUTONOMOUS_CONTINUATION_CANDIDATES_PER_COUNTRY,
  );
  await setAppSetting('autonomous_continuation_fairness_cursor', String(plan.nextFairnessCursor)).catch(() => undefined);
  const orderedRuns = plan.selected;
  const perCountryCap = plan.perCountryCap;
  const grantsByCountry = new Map<string, number>();
  const countriesThisSweep = new Set<string>();
  const db = await getDb();
  let enqueued = 0;
  let skipped = 0;
  let unavailable = 0;

  for (const run of orderedRuns) {
    const countryKey = autonomousCountryKey(run.country);
    if (countriesThisSweep.has(countryKey)) {
      skipped++;
      continue;
    }
    const grants = grantsByCountry.get(countryKey) || 0;
    if (grants >= perCountryCap) {
      skipped++;
      continue;
    }
    const exclusion = await getCountryExclusion(run.country);
    if (exclusion) {
      await markQueryRunResumeUnavailable(run.runId, `COUNTRY_EXCLUDED:${exclusion.reason}`);
      unavailable++;
      continue;
    }
    if (!activeCountryKeys.has(countryKey)) {
      // Report §6.7: never resume a run whose country left the active scope,
      // even when its provider cursor is still valid. Marking it unavailable
      // is truthful and keeps it out of pending-continuation metrics.
      await markQueryRunResumeUnavailable(run.runId, 'COUNTRY_INACTIVE');
      unavailable++;
      continue;
    }
    if (run.continuedToRunId) {
      // The linked child owns the remaining cursor and is scheduled as its own
      // run. Scheduling pagesCompleted+1 for the parent would search the same
      // cursor through both runs, so only the parent's final counts are
      // repaired here.
      await finalizeLinkedAutonomousParent(run);
      skipped++;
      continue;
    }
    const nextPage = Math.max(1, run.pagesCompleted + 1);
    const firstPage = run.pagesCompleted <= 0;
    // A fresh run uses the scheduling key (search-run:<id>); a continuation
    // segment child's first page was scheduled under :page:1. Either way page
    // 1 is recoverable even when no resume mode was persisted yet.
    const idempotencyKey = firstPage
      ? (run.nextPageToken ? `search-run:${run.runId}:page:1` : `search-run:${run.runId}`)
      : `search-run:${run.runId}:page:${nextPage}`;
    if (await autonomousPageExists(run.runId, nextPage)) {
      skipped++;
      continue;
    }
    // Live work always wins: a queued or in-flight page must never be failed
    // by the sweep. Completed/failed jobs without an observation fall through
    // to enqueueJob, which reopens them for the deferred page.
    const liveKeys = firstPage
      ? [`search-run:${run.runId}`, `search-run:${run.runId}:page:1`]
      : [idempotencyKey];
    const existingJob = await db.query(
      `SELECT 1 FROM jobs WHERE idempotency_key = ANY($1) AND status IN ('PENDING','PROCESSING')`,
      [liveKeys],
    );
    if (existingJob.rowCount) {
      skipped++;
      continue;
    }
    // A terminal page has no next-page token by design. Validating resume
    // tokens before reading the observation misclassifies it as unresumable
    // (TOKEN/OFFSET) or synthesizes a page past the provider end (REWALK), so
    // finalize it from the durable observation instead.
    if (!firstPage) {
      const lastObservation = await getAutonomousPageObservation(run.runId, run.pagesCompleted);
      if (lastObservation?.deferredReason === 'ADMISSION') {
        // A time-only wake-up is not proof that the admission verdicts
        // settled. Keep the run parked while this page still has pending
        // candidates; once settled, re-apply the guard before buying another
        // page so a rejection cannot leak one extra fetch.
        const [pageOutcomes, runOutcomes] = await Promise.all([
          getAdmissionPageOutcomes(run.runId, run.pagesCompleted),
          getAdmissionRunOutcomes(run.runId),
        ]);
        // Discovery decoupling: a productive page (shouldContinue=true)
        // whose only deferral cause is pending admission work no longer
        // parks. The settlement sweep owns its finalization; pagination
        // continues below under the existing ceilings/caps. Only a
        // provisional STOP (shouldContinue=false) re-parks while unsettled.
        const admissionUnsettled = Number(pageOutcomes.pending || 0) > 0
          || Number((pageOutcomes as any).deferred || 0) > 0;
        if (admissionUnsettled) {
          if (lastObservation.shouldContinue === false) {
            await deferAutonomousRunForAdmissionReview(run.runId, run.pagesCompleted, 'ADMISSION_PENDING_WAIT');
            skipped++;
            continue;
          }
          // Productive: clear nothing, enqueue next page below. The page
          // stays marked deferred_reason='ADMISSION' for the settlement
          // sweep; do NOT re-defer the run (that was the fetch gate).
        } else {
        await replayPageAdmissionOutcomesSafe(run.runId, run.pagesCompleted, true);
        const [settledMetrics, priorState, settledMarginal, settledRunYield] = await Promise.all([
          getAutonomousPageSettledGuardMetrics(run.runId, run.pagesCompleted),
          getAutonomousContinuationState(run.runId, run.pagesCompleted),
          getAutonomousPageMarginalMetrics(run.runId, run.pagesCompleted),
          getAutonomousRunSettledYield(run.runId).catch(() => null),
        ]);
        const settledQueryRecord = await getQueryById(run.queryId).catch(() => null);
        const settledGuard = evaluateQueryAdmissionGuard({
          pageNumber: run.pagesCompleted,
          outcomes: pageOutcomes,
          tradingPrecision: settledMetrics.tradingPrecision,
          qualityChannels: settledMetrics.qualityChannels,
          tradingConfirmed: settledMetrics.tradingConfirmed,
          freshConfirmedCreators: settledMarginal.marginalFreshConfirmedCreators,
          productiveContinuation: lastObservation.shouldContinue === true && String(lastObservation.primaryReason) === 'CONTINUE_PRODUCTIVE',
          runQualityChannels: settledRunYield?.qualityChannels,
          runTradingConfirmed: settledRunYield?.tradingConfirmed,
          runClassificationPending: settledRunYield?.classificationPending,
          runYieldAvailable: settledRunYield !== null,
          classificationPending: settledMetrics.classificationPending,
          priorZeroQualityPages: priorState.v2Streaks.lowValue,
          priorQueryRuns: Number(settledQueryRecord?.times_executed || 0),
          priorQueryQualityChannels: Number(settledQueryRecord?.quality_channels_found || 0),
          priorQueryUniqueChannels: Number(settledQueryRecord?.unique_channels_found || 0),
        });
        if (settledGuard.stop && !settledGuard.defer) {
          await settleAutonomousPageAdmissionDeferral(
            run.runId,
            run.pagesCompleted,
            false,
            'ADMISSION_CONTAMINATION',
            settledGuard.reasonCodes,
            false,
            settledMarginal.marginalNewCreators,
          );
          if (settledGuard.quarantine) {
            await quarantineQuery(run.queryId, settledGuard.reasonCodes).catch(error => {
              console.warn('[AdmissionGuard] failed to quarantine settled query:', error);
            });
          }
          await finalizeLinkedAutonomousParent(run);
          skipped++;
          continue;
        }
        const hasCursor = Boolean(run.nextPageToken) && run.resumeMode !== 'NONE';
        const stopReason = String(lastObservation.stoppingReason || lastObservation.primaryReason || '');
        const lowNoveltyStop = stopReason === 'LOW_NOVELTY' || stopReason === 'LOW_NOVELTY_PROBE';
        // LOW_NOVELTY deliberately tolerates a small new-creator share; a new
        // creator alone was never enough to override that stop. Only settled
        // confirmed/quality yield can reopen it. Other provisional stops keep
        // the normal fresh-creator productivity rule.
        const settledProductive = Number(settledMarginal.marginalFreshConfirmedCreators || 0) > 0
          || Number(settledMarginal.marginalFreshQualityCreators || 0) > 0
          || (!lowNoveltyStop && Number(settledMarginal.marginalNewCreators || 0) > 0);
        if (lastObservation.shouldContinue === false) {
          if (settledProductive) {
            await settleAutonomousPageAdmissionDeferral(run.runId, run.pagesCompleted, true, null, [], true, settledMarginal.marginalNewCreators);
            lastObservation.shouldContinue = true;
            lastObservation.stoppingReason = null;
            if (!hasCursor) {
              await finalizeLinkedAutonomousParent(run);
              skipped++;
              continue;
            }
          } else {
            await settleAutonomousPageAdmissionDeferral(
              run.runId,
              run.pagesCompleted,
              false,
              lastObservation.stoppingReason || lastObservation.primaryReason,
              [],
              false,
              settledMarginal.marginalNewCreators,
            );
            await finalizeLinkedAutonomousParent(run);
            skipped++;
            continue;
          }
        } else {
          await settleAutonomousPageAdmissionDeferral(
            run.runId,
            run.pagesCompleted,
            hasCursor,
            hasCursor ? null : 'NO_NEXT_PAGE',
            [],
            false,
            settledMarginal.marginalNewCreators,
          );
          if (!hasCursor) {
            await finalizeLinkedAutonomousParent(run);
            skipped++;
            continue;
          }
        }
        }
      }
      if (lastObservation && lastObservation.shouldContinue === false) {
        await finalizeLinkedAutonomousParent(run);
        skipped++;
        continue;
      }
    }
    if (!firstPage && run.resumeMode === 'NONE') {
      await markQueryRunResumeUnavailable(run.runId, 'RESUME_MODE_NONE');
      unavailable++;
      continue;
    }
    if (!firstPage && (run.resumeMode === 'TOKEN' || run.resumeMode === 'OFFSET') && !run.nextPageToken) {
      await markQueryRunResumeUnavailable(run.runId, `RESUME_${run.resumeMode}_TOKEN_MISSING`);
      unavailable++;
      continue;
    }

    const client = await db.connect();
    let locked = false;
    try {
      const lock = await client.query(`SELECT pg_try_advisory_lock(hashtext($1)) AS locked`, [`autonomous-resume:${run.runId}`]);
      locked = lock.rows[0]?.locked === true;
      if (!locked) {
        skipped++;
        continue;
      }
      // REWALK has no serializable provider cursor: next_page_token stores the
      // absolute provider page (for example "11" on a segment child whose first
      // page is page 1). Prefer it over the run-local page number, otherwise an
      // orphaned segment child would rewalk from page 1 and re-record pages the
      // parent already consumed. Fall back to the run-local number only when a
      // legacy row has no stored token.
      const pageToken = run.resumeMode === 'REWALK'
        ? (run.nextPageToken || String(nextPage))
        : run.nextPageToken;
      const provider = run.providerAllocationSnapshot
        ? providerSnapshot(run.providerAllocationSnapshot as ProviderAllocation)
        : undefined;
      // A treatment run's continuation pages were authorized by the worker's
      // incremental reservation. Recovery must apply the same boundary: a
      // direct enqueue would bypass a prior cap denial and execute an
      // unreserved treatment page. Page 1 remains covered by the scheduling
      // treatment reservation, so only later pages need a new reservation.
      let incPageReservationId: string | undefined;
      if (!firstPage && run.retrievalTreatmentOrigin === 'CANARY_TREATMENT') {
        const incRes = await reserveIncrementalTreatmentPageQuota({
          queryRunId: run.runId,
          pageNumber: nextPage,
          providerQuotaUnits: provider?.costDomain === 'YOUTUBE_DATA_API' ? 100 : 0,
        });
        if (!incRes.authorized) {
          // Do not fail the run or bypass caps. Daily-cap denials cannot clear
          // before the quota day resets; transient reservation errors get a
          // short bounded backoff. Persisting the deferral keeps the run
          // resumable without retrying the same denied reservation every
          // sweep or reporting a false orphan after 15 minutes.
          if (/CAP_EXCEEDED|QUOTA_EXHAUSTED/.test(incRes.reason)) {
            await deferAutonomousRunForQuota(run.runId, incRes.reason);
          } else {
            await deferAutonomousRunForTime(run.runId, incRes.reason);
          }
          skipped++;
          continue;
        }
        incPageReservationId = incRes.pageReservationId;
      }
      // Trial linkage and frozen experiment windows are scheduling-time
      // payloads. Rehydrate them from run metadata so a resumed page keeps its
      // trial reservation cap, completes its trial, and retrieves the same
      // published-date window as the original run.
      const metadata = run.runMetadata || {};
      const trial = metadata.trial && typeof metadata.trial === 'object'
        ? metadata.trial as { trialId?: string; trialKey?: string; proposalId?: string; quotaReserved?: number; status?: string }
        : null;
      const selectionExperiment = metadata.selectionExperiment && typeof metadata.selectionExperiment === 'object'
        ? metadata.selectionExperiment
        : null;
      const searchWindow = metadata.searchWindow && typeof metadata.searchWindow === 'object'
        ? metadata.searchWindow
        : null;
      // Recovery must pass the same shared-portfolio boundary as the worker's
      // continuation path: only the first page was covered by the scheduling
      // reservation, so every recovered later page needs its own reservation.
      const providerQuotaUnits = provider?.costDomain === 'YOUTUBE_DATA_API' ? 100 : 0;
      let portfolioPage: { authorized: boolean; reason: string } = { authorized: true, reason: 'FIRST_PAGE' };
      let pageCommitted = false;
      try {
        await client.query('BEGIN');
        if (!firstPage) {
          portfolioPage = await reservePortfolioContinuationPage({
            queryRunId: run.runId,
            pageNumber: nextPage,
            providerQuotaUnits,
            clientOverride: client,
          });
        }
        if (portfolioPage.authorized) {
          await enqueueChildAndCommitPageReservation({
            pageReservationId: incPageReservationId,
            queryRunId: run.runId,
            jobType: 'SEARCH_YOUTUBE',
            jobPayload: {
              query: run.query,
              country: run.country,
              source: run.source as DiscoverySource,
              queryRunId: run.runId,
              queryId: run.queryId,
              retrievalLane: (run.retrievalLane || 'VIDEO') as RetrievalLane,
              searchOrdering: (run.searchOrdering || 'RELEVANCE') as import('./searchOrdering').SearchOrdering,
              pageNumber: nextPage,
              pageToken,
              retrievalConfigKey: run.retrievalConfigKey,
              retrievalTreatmentOrigin: run.retrievalTreatmentOrigin || 'CONTROL',
              // Preserve the run's original treatment depth. Replacing it with
              // the run-local page number would shrink a CANARY_TREATMENT cap
              // on resume.
              requestedPageDepth: run.requestedPageDepth ?? nextPage,
              ...(provider ? { provider } : {}),
              ...(trial ? { trial } : {}),
              ...(selectionExperiment ? { selectionExperiment } : {}),
              ...(searchWindow ? { searchWindow } : {}),
            },
            priority: AUTONOMOUS_CONTINUATION_JOB_PRIORITY,
            maxAttempts: 3,
            idempotencyKey,
            clientOverride: client,
            // A deferred page whose previous job is COMPLETED/FAILED without a
            // page observation must be reopened, not silently skipped.
            reopenTerminal: true,
          });
          await client.query('COMMIT');
          pageCommitted = true;
        } else {
          await client.query('ROLLBACK');
        }
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (incPageReservationId && !pageCommitted) {
          await releaseIncrementalTreatmentPageReservation(incPageReservationId, run.runId)
            .catch(releaseError => console.warn('[Autonomous Resume] Failed to release treatment page reservation after rollback:', releaseError));
        }
        throw error;
      }
      if (!portfolioPage.authorized) {
        if (incPageReservationId) {
          await releaseIncrementalTreatmentPageReservation(incPageReservationId, run.runId)
            .catch(releaseError => console.warn('[Autonomous Resume] Failed to release treatment page reservation after portfolio denial:', releaseError));
        }
        if (portfolioPage.reason !== 'PORTFOLIO_BUDGET_EXHAUSTED') {
          // A reservation error is retryable. Failing the run here would
          // mislabel a transient database failure as budget exhaustion.
          throw new Error(`Continuation reservation failed: ${portfolioPage.reason}`);
        }
        await db.query(
          `UPDATE autonomous_query_page_observations SET stopping_reason=$3 WHERE query_run_id=$1 AND page_number=$2`,
          [run.runId, run.pagesCompleted, 'PORTFOLIO_BUDGET_EXHAUSTED'],
        ).catch(error => console.warn('[Autonomous Resume] Failed to record portfolio stop reason:', error));
        // Stop the run cleanly with the pages it was authorized to execute.
        await finalizeLinkedAutonomousParent(run);
        skipped++;
        continue;
      }
      const progress = await getQueryRunProgress(run.runId);
      await updateQueryRunProgress(run.runId, {
        nextPageToken: run.nextPageToken,
        resumeMode: run.resumeMode,
        continuationStatus: 'RUNNING',
        lastPageAt: new Date(nowMs).toISOString(),
        resumeCount: (progress?.resumeCount || 0) + 1,
        resumeRewalkCount: (progress?.resumeRewalkCount || 0) + (run.resumeMode === 'REWALK' ? 1 : 0),
      });
      enqueued++;
      grantsByCountry.set(countryKey, grants + 1);
      countriesThisSweep.add(countryKey);
      console.log(JSON.stringify({
        event: 'autonomous_orphan_resumed',
        runId: run.runId,
        country: run.country,
        pageNumber: nextPage,
        resumeMode: run.resumeMode,
        timestamp: new Date(nowMs).toISOString(),
      }));
    } finally {
      if (locked) {
        await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [`autonomous-resume:${run.runId}`]).catch(() => undefined);
      }
      client.release();
    }
  }
  return { swept: true, enqueued, skipped, unavailable };
}

export interface ProcessDiscoveredChannelOutcome {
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
  /** Async-lane pending (GLM batch): sightings stay CLASSIFICATION_PENDING until the handoff resolves. */
  classificationPending?: boolean;
}

/** Channel attempts count lifecycle executions. Provider/candidate attempts are
 * independently durable in discord_check_attempts and must not inflate this. */
export function nextChannelScanAttempts(current:number,terminalSemanticOrSuccess:boolean):number{
  return terminalSemanticOrSuccess?0:Math.max(0,current)+1;
}

/** Click-window offset default for an inspection. Initial scans keep the
 * channel's legacy attempt offset; a durable retry starts every newly seen
 * seed at zero and reads per-seed progress from the retry payload. Job attempt
 * numbers deliberately never advance this value: a retry that failed before
 * clicking any control must reuse the same window. */
export function inspectionClickOffsetForRetry(
  channelAttempts: number | undefined,
  executionMarker?: { isRetryOwnedReacquire?: boolean },
): number {
  const channelOffset = Math.max(0, Math.trunc(Number(channelAttempts)) || 0);
  return executionMarker?.isRetryOwnedReacquire ? 0 : channelOffset;
}

/** Defensive projection of durable retry click offsets from JSON payloads.
 * Invalid entries are dropped; a retry then restarts that seed at zero rather
 * than trusting a non-numeric offset. */
export function resolveInspectionClickOffsets(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const offsets: Record<string, number> = {};
  for (const [url, raw] of Object.entries(value as Record<string, unknown>)) {
    const offset = Math.trunc(Number(raw));
    if (!url || !Number.isFinite(offset) || offset <= 0) continue;
    offsets[url] = offset;
  }
  return Object.keys(offsets).length ? offsets : undefined;
}

/** Persist per-seed click progress on the currently processing retry job.
 * Without this write the same durable attempt would reload its pre-run payload
 * on failJob and re-click the same window; progress is attempt state, not only
 * next-enqueue state. Best-effort and non-empty only: an empty map must never
 * erase previously recorded progress. */
export async function persistCommunityRetryClickOffsets(
  jobId: string,
  offsets: Record<string, number> | undefined,
  clientOverride?: { query(sql: string, params?: unknown[]): Promise<unknown> },
): Promise<void> {
  const safe = resolveInspectionClickOffsets(offsets);
  if (!jobId || !safe) return;
  const db = clientOverride || await getDb();
  // Deep-merge per-seed offsets: a partial map (manual retry, one seed
  // re-inspected) must never erase progress recorded for other seeds on the
  // same durable job. Incoming values win for keys they contain.
  await db.query(
    `UPDATE jobs SET payload=(payload - 'clickOffsets') || jsonb_build_object('clickOffsets',COALESCE(payload->'clickOffsets','{}'::jsonb) || $2::jsonb),updated_at=now() WHERE id=$1 AND status='PROCESSING'`,
    [jobId, JSON.stringify(safe)]
  );
}

/**
 * Persist authoritative, untruncated YouTube About bio & links fetched during a
 * RETRY_COMMUNITY_ACQUISITION attempt onto `payload.cachedMetadata` so later
 * retries reuse them within the 30-day window instead of re-fetching About.
 * Uses a JSONB merge guarded by status='PROCESSING' and optional claim fencing
 * so concurrent admission/clickOffset/legacyRetryState updates are preserved.
 */
export async function persistCommunityRetryAboutCache(
  jobId: string,
  about: {
    description?: string;
    channelLinks?: string[];
    aboutEvidenceAuthoritative?: boolean;
    aboutEvidenceObservedAt?: string;
    channelThumbnailUrl?: string;
  },
  clientOverride?: { query(sql: string, params?: unknown[]): Promise<unknown> },
  claim?: { workerId?: string | null; attemptNumber?: number; generation?: number },
): Promise<void> {
  if (!jobId || about.aboutEvidenceAuthoritative !== true || !about.aboutEvidenceObservedAt) return;
  const bounded = boundCommunityCachedRawDetails({
    description: about.description,
    channelLinks: about.channelLinks,
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: about.aboutEvidenceObservedAt,
    channelThumbnailUrl: about.channelThumbnailUrl,
  });
  // Refuse to persist if bounding stripped authority (truncated bio/links or invalid timestamp).
  if (bounded.aboutEvidenceAuthoritative !== true || !bounded.aboutEvidenceObservedAt) return;
  const patch: Record<string, unknown> = {
    aboutEvidenceAuthoritative: true,
    aboutEvidenceObservedAt: bounded.aboutEvidenceObservedAt,
  };
  if (about.description !== undefined) {
    patch.description = typeof bounded.description === 'string' ? bounded.description : '';
  }
  if (about.channelLinks !== undefined) {
    patch.channelLinks = Array.isArray(bounded.channelLinks) ? bounded.channelLinks : [];
  }
  if (bounded.channelThumbnailUrl) patch.channelThumbnailUrl = bounded.channelThumbnailUrl;
  const db = clientOverride || await getDb();
  const params: unknown[] = [jobId, JSON.stringify(patch)];
  const fence: string[] = [];
  if (claim?.workerId) {
    params.push(claim.workerId);
    fence.push(`locked_by=$${params.length}`);
  }
  if (typeof claim?.attemptNumber === 'number' && Number.isFinite(claim.attemptNumber)) {
    params.push(claim.attemptNumber);
    fence.push(`attempts=$${params.length}`);
  }
  if (typeof claim?.generation === 'number' && Number.isFinite(claim.generation)) {
    params.push(claim.generation);
    fence.push(`COALESCE(reopen_generation,0)=$${params.length}`);
  }
  const freshnessGuard = `AND (jsonb_typeof(payload->'cachedMetadata') IS DISTINCT FROM 'object' OR COALESCE(payload->'cachedMetadata'->>'aboutEvidenceAuthoritative','') <> 'true' OR COALESCE(payload->'cachedMetadata'->>'aboutEvidenceObservedAt','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' OR (payload->'cachedMetadata'->>'aboutEvidenceObservedAt')::timestamptz < ($2::jsonb->>'aboutEvidenceObservedAt')::timestamptz)`;
  const fenceSql = fence.length ? ` AND ${fence.join(' AND ')}` : '';
  await db.query(
    `UPDATE jobs SET payload=(payload - 'cachedMetadata') || jsonb_build_object('cachedMetadata',CASE WHEN jsonb_typeof(payload->'cachedMetadata')='object' THEN payload->'cachedMetadata' ELSE '{}'::jsonb END || $2::jsonb),updated_at=now() WHERE id=$1 AND status='PROCESSING'${fenceSql} ${freshnessGuard}`,
    params,
  );
}

/** Persist Stage 1 legacy retry slice progress on the currently processing
 * retry job so worker restarts or attempt-free deferred slices resume where
 * the previous slice left off without losing unfinished URLs. */
export async function persistLegacyRetryState(
  jobId: string,
  state: LegacyRetryState | undefined,
  clientOverride?: { query(sql: string, params?: unknown[]): Promise<unknown> },
  claim?: { workerId?: string | null; attemptNumber?: number; generation?: number },
): Promise<void> {
  if (!jobId || !state) return;
  const safe = resolveLegacyRetryState(state);
  const db = clientOverride || await getDb();
  const workerId = claim?.workerId ?? null;
  const attemptNumber = claim?.attemptNumber ?? null;
  const generation = claim?.generation ?? null;
  if (safe.completedUrls.length === 0 && safe.deferredUrls.length === 0 && safe.sliceCount === 0) {
    await db.query(
      `UPDATE jobs
          SET payload=(payload - 'legacyRetryState'),updated_at=now()
        WHERE id=$1
          AND status='PROCESSING'
          AND ($2::text IS NULL OR locked_by=$2)
          AND ($3::int IS NULL OR attempts=$3)
          AND ($4::int IS NULL OR reopen_generation=$4)`,
      [jobId, workerId, attemptNumber, generation],
    );
    return;
  }
  await db.query(
    `UPDATE jobs
        SET payload=jsonb_set(payload,'{legacyRetryState}',$2::jsonb),updated_at=now()
      WHERE id=$1
        AND status='PROCESSING'
        AND ($3::text IS NULL OR locked_by=$3)
        AND ($4::int IS NULL OR attempts=$4)
        AND ($5::int IS NULL OR reopen_generation=$5)`,
    [jobId, JSON.stringify(safe), workerId, attemptNumber, generation],
  );
}

/**
 * Projects a live post-inspection country rejection onto the channel row.
 * Mutates and returns the same row: country_status REJECTED, detected
 * creator country, fresh live score, terminal scan status, and last_checked.
 * Trading/Discord ownership and the inspection trail are never touched here —
 * the caller owns Discord projections and trail assembly. Persistence stays
 * with the caller's existing finally-block upsert; this helper performs no
 * writes, mirroring applyGate1CountryRejectionToExisting ownership rules.
 */
export function applyLiveCountryRejectionToInspected(
  channel: ChannelRecord,
  liveCountry: { detectedCreatorCountry?: string | null; score: number },
  now: string
): ChannelRecord {
  channel.country_status = 'REJECTED';
  channel.country = liveCountry.detectedCreatorCountry || null;
  channel.scope_eligibility = resolveScopeEligibility(channel.country);
  channel.confidence_score = liveCountry.score;
  channel.scan_status = 'COMPLETED';
  channel.last_checked = now;
  return channel;
}

/**
 * Projects a live (non-terminal) country revalidation onto the in-memory
 * channel: factual country, status, confidence AND scope eligibility move
 * together, so the row can never hold a new country with a stale scope
 * (e.g. Germany -> Brazil retaining IN_SCOPE). The persisted write follows
 * in the caller's finally-block upsert, which re-derives scope identically.
 */
export function projectLiveCountryAttribution(
  channel: ChannelRecord,
  liveCountry: { detectedCreatorCountry?: string | null; status: CountryStatus; score: number },
): ChannelRecord {
  if (liveCountry.detectedCreatorCountry !== undefined) {
    channel.country = liveCountry.detectedCreatorCountry || null;
    channel.scope_eligibility = resolveScopeEligibility(channel.country);
    channel.country_status = liveCountry.status;
    channel.confidence_score = liveCountry.score;
  }
  return channel;
}

/**
 * Whether a claimed job may be retrying a previously failed attempt, for
 * vocabulary-repair purposes. attempts increments at claim time (first
 * execution already sees 1), but RETRYING_WITHOUT_ATTEMPT decrements on
 * infrastructure failures and stale-lock reclaim stamps last_error — so a
 * genuine retry can arrive with attempts===1. last_error is set on every
 * failure path, cleared on re-enqueue, and present after crash recovery;
 * either signal therefore marks a retry without false-flagging first runs.
 */
export function isRepairEligibleRetry(job: { attempts: number; last_error?: string | null }): boolean {
  return job.attempts > 1 || job.last_error != null;
}

/**
 * Handles newly discovered YouTube channel via the unified ingestion pipeline.
 */
export async function processDiscoveredChannel(
  raw: DiscoveredChannelRaw,
  targetCountry: string,
  source: DiscoverySource,
  options?: PipelineExecutionOptions
): Promise<ProcessDiscoveredChannelOutcome> {
  // The semantic gate is the admission boundary for every discovery source,
  // not only the decoupled search-page path. Callers that already own an
  // admission decision pass admissionBypass.
  if (!options?.admissionBypass && (await getAdmissionMode()) === 'ACTIVE') {
    const existing = await getChannelById(raw.channelId);
    if (!existing) {
      try {
        const row = await upsertAdmissionCandidate({
          candidate: raw,
          targetCountry,
          source,
        });
        const disposition = admissionRediscoveryDisposition(row.status, await hasActiveAdmissionJob(raw.channelId));
        if (disposition === 'RESUME_ADMITTED') {
          // A prior admission decision exists but its channel write was
          // interrupted. Retry with a fresh key instead of bypassing the gate.
          await enqueueAdmissionVerification({
            candidate: { candidate: raw, targetCountry, source },
            attempt: Math.max(2, Number(row.attempts || 0) + 1),
          });
        } else if (disposition === 'ENQUEUE') {
          await enqueueAdmissionRediscoveryVerification({
            candidate: { candidate: raw, targetCountry, source },
            row,
          });
        }
        return admissionPendingOutcome(raw);
      } catch (error) {
        if (!isMissingAdmissionSchemaError(error)) throw error;
      }
    }
  }
  return processChannelThroughPipeline(raw, targetCountry, source, false, false, options);
}

/**
 * Reconciles every provisional sighting for a channel to its durable terminal
 * outcome after classification completes or fails. Deliberately best-effort:
 * the channel row is authoritative, and a sighting update failure must not
 * rerun semantic classification.
 */
async function reconcileClassificationResult(input: {
  channelId: string;
  jobId: string;
  channel?: ChannelRecord | null;
  outcome?: ProcessDiscoveredChannelOutcome | null;
  persisted: boolean;
}): Promise<void> {
  // Async-lane parks (GLM batch pending) must not finalize sightings: they
  // stay CLASSIFICATION_PENDING until the lane's handoff job resolves them.
  if (input.outcome?.classificationPending) return;
  const countryStatus = input.channel?.country_status || input.outcome?.countryStatus || 'UNCERTAIN';
  const tradingStatus = input.channel?.trading_status || input.outcome?.tradingStatus || 'UNCERTAIN';
  try {
    await reconcileClassificationSighting({
      channelId: input.channelId,
      funnelOutcome: mapClassificationOutcomeToFunnelOutcome({ countryStatus, tradingStatus }),
      countryOutcome: countryStatus,
      tradingOutcome: tradingStatus,
      persisted: input.persisted,
      jobId: input.jobId,
    });
  } catch (error) {
    console.warn(JSON.stringify({
      event: 'classification_sighting_reconcile_failed',
      channelId: input.channelId,
      jobId: input.jobId,
      reason: String(error instanceof Error ? error.message : error).slice(0, 300),
      timestamp: new Date().toISOString(),
    }));
  }
}

/**
 * Durable classification worker: runs the same unified pipeline as the legacy
 * inline path, then reconciles the exemplary search sighting. The insert-only
 * provisional row written by the search worker guarantees quota provenance;
 * the pipeline remains the only writer of semantic outcomes.
 */
/**
 * During AI cooldowns, channels already persisted as TRADING_CONFIRMED (by any
 * admitting provider: Gemini, GLM, Deterministic, V13/V12, Qwen, or Human) must
 * proceed directly to crawling and Discord discovery via the idempotent,
 * AI-independent RETRY_COMMUNITY_ACQUISITION Gate 3 lane rather than waiting on
 * AI or risking an UNCERTAIN overwrite on checksum drift.
 */
export async function maybeRouteConfirmedChannelToGate3Crawl(
  input: {
    channelId: string;
    candidate: DiscoveredChannelRaw | undefined;
    source: DiscoverySource;
    queryRunId?: string;
    pageNumber?: number;
    admissionDecisionId?: string;
    nonAiCooldown: boolean;
  },
  deps?: {
    getChannelById?: typeof getChannelById;
    enqueuePostAdmissionGate3Crawl?: (args: {
      channelId: string;
      candidate: DiscoveredChannelRaw;
      source: DiscoverySource;
      queryRunId?: string;
      pageNumber?: number;
      admissionDecisionId: string;
    }) => Promise<boolean>;
  },
): Promise<boolean> {
  if (!input.nonAiCooldown || !input.channelId) return false;
  const loadChannel = deps?.getChannelById ?? getChannelById;
  const existing = await loadChannel(input.channelId);
  if (!existing || existing.trading_status !== 'TRADING_CONFIRMED') return false;
  if (existing.country_status !== 'CONFIRMED') return false;
  if (isTerminalState(existing)) return false;
  const scanStatus = String(existing.scan_status || '');
  if (scanStatus === 'COMPLETED' || scanStatus === 'LOCKED' || scanStatus === 'FAILED_PERMANENT' || scanStatus.startsWith('SKIPPED_')) return false;
  if (evaluateLowAudienceGate(input.candidate?.subscriberCount).shouldSkipDeepEnrichment
    || evaluateLowAudienceGate(existing.subscriber_count || undefined).shouldSkipDeepEnrichment) {
    return false;
  }
  const candidate: DiscoveredChannelRaw = input.candidate
    ? {
        ...input.candidate,
        channelId: input.candidate.channelId || existing.channel_id,
        channelName: input.candidate.channelName || existing.channel_name,
        youtubeUrl: input.candidate.youtubeUrl || existing.youtube_url,
      }
    : {
        channelId: existing.channel_id,
        channelName: existing.channel_name,
        youtubeUrl: existing.youtube_url,
        description: '',
        videoTitles: [],
        videoDescriptions: [],
        channelLinks: [],
      };
  const enqueueGate3 = deps?.enqueuePostAdmissionGate3Crawl
    ?? (await import('./channelAdmission/index')).enqueuePostAdmissionGate3Crawl;
  const enqueued = await enqueueGate3({
    channelId: existing.channel_id,
    candidate,
    source: (input.source || existing.discovery_source || 'automated_query') as DiscoverySource,
    queryRunId: input.queryRunId,
    pageNumber: input.pageNumber,
    admissionDecisionId: input.admissionDecisionId || existing.admission_decision_id || 'confirmed-crawl-bypass',
  });
  if (!enqueued) {
    throw Object.assign(
      new Error(`Failed to enqueue Gate 3 crawl for confirmed channel ${existing.channel_id}`),
      { code: 'CONFIRMED_CHANNEL_GATE3_ENQUEUE_FAILED', retryable: true },
    );
  }
  return true;
}

export async function processClassificationJob(
  job: DurableJob,
  options?: { nonAiCooldown?: boolean },
): Promise<void> {
  const payload = job.payload as ClassificationJobPayload;
  const channelId = String(payload?.channelId || '');
  if (!channelId || !payload?.candidate) return;
  await assertCountryAllowed(String(payload.targetCountry || ''), `classification_worker:${job.id}`);
  if (await maybeRouteConfirmedChannelToGate3Crawl({
    channelId,
    candidate: payload.candidate,
    source: payload.source,
    queryRunId: payload.queryRunId,
    pageNumber: payload.candidate.queryPageNumber,
    admissionDecisionId: payload.candidate.admissionDecisionId,
    nonAiCooldown: options?.nonAiCooldown === true,
  })) {
    const confirmedChannel = await getChannelById(channelId);
    await reconcileClassificationResult({
      channelId,
      jobId: job.id,
      channel: confirmedChannel,
      outcome: null,
      persisted: Boolean(confirmedChannel),
    });
    return;
  }
  // Let the pipeline apply its terminal-preservation branch. It still performs
  // the confirmed-country Gate-1 revalidation and clears abandoned enrichment
  // markers while refusing to reclassify a confirmed trading decision.
  const outcome = await processChannelThroughPipeline(
    payload.candidate,
    payload.targetCountry,
    payload.source,
    false,
    false,
    {
      forceExtraction: payload.forceExtraction === true || isRepairEligibleRetry(job),
      jobId: job.id,
      runId: payload.queryRunId,
      quotaOrigin: payload.quotaOrigin,
      forceClassification: payload.forceClassification === true,
      lane: 'DISCOVERY',
      jobType: 'CLASSIFY_DISCOVERED_CHANNEL',
      renderedFallbackMaxWaitMs: classificationRenderedFallbackMaxWaitMs(),
    },
  );
  if (payload.candidate.admissionNewlyCreated === true) {
    outcome.isNew = true;
    outcome.wasKnown = false;
  }
  // An audited review rejection can cancel this job while the pipeline is
  // running. Do not reconcile or complete work whose durable owner is gone.
  const liveJob = await (await getDb()).query(`SELECT status FROM jobs WHERE id=$1`, [job.id]).catch(() => null);
  const liveStatus = liveJob?.rows[0]?.status ? String(liveJob.rows[0].status) : '';
  if (liveStatus && liveStatus !== 'PROCESSING') return;
  // The pipeline's returned record can predate a confirmation that committed
  // while it was running. Reconciliation must use the durable row.
  const channel = await getChannelById(channelId) || outcome.channelRecord;
  if (!outcome.persisted || !channel) {
    // Retrieval triage or a non-persisted policy rejection leaves no semantic
    // verdict. Remove the untouched placeholder so a later independent
    // rediscovery can classify it with fresh evidence.
    await deleteClassificationPlaceholder(channelId).catch(() => undefined);
    await reconcileClassificationResult({ channelId, jobId: job.id, channel: null, outcome, persisted: false });
    return;
  }
  await reconcileClassificationResult({ channelId, jobId: job.id, channel, outcome, persisted: true });
}

/**
 * Contains a probe-origin quota refusal inside a normal-origin batch.
 *
 * Search, manual-search, playlist and featured-channel workers process a page
 * serially. A sticky-PROBE channel may be refused before dispatch when the
 * probe allocation is disabled/exhausted; that policy wait must not abort the
 * remaining NORMAL channels or make the page retry and spend its quota again.
 * Probe-origin jobs still propagate the refusal so the queue can defer them.
 */
export function shouldContainProbeQuotaRefusal(
  error: unknown,
  jobOrigin: 'NORMAL' | 'PROBE' | 'UNKNOWN' = currentOfficialYouTubeQuotaOrigin(),
): boolean {
  return jobOrigin === 'NORMAL' && probeQuotaControlInChain(error) !== null;
}

/**
 * Pure payload/key builder for the per-channel retry created when a NORMAL
 * batch contains a sticky-PROBE channel whose own allocation refuses it.
 * A page-level retry would spend the whole page again, so the deferral is
 * persisted as one PROBE-origin discovery-replay job per channel and quota
 * day. ENRICH_CHANNEL is only the queue carrier type; the handler replays the
 * original discovery pipeline so revisitable rows are not skipped by the
 * enrichment-only eligibility gate. `enqueueJob`'s idempotency key collapses
 * repeated sightings to one job.
 */
export function probeDeferredDiscoveryJob(
  raw: DiscoveredChannelRaw,
  targetCountry: string,
  source: DiscoverySource,
  control: unknown,
  now: number = Date.now(),
  forceExtraction: boolean = false,
): { payload: Record<string, unknown>; opts: { priority: number; maxAttempts: number; runAfter: string; idempotencyKey: string } } {
  const quotaDay = String((control as any)?.quotaDay || (control as any)?.details?.quotaDay || '');
  const retryAt = Number((control as any)?.retryAt);
  const runAfter = new Date(Number.isFinite(retryAt) && retryAt > now ? retryAt : now + 60_000).toISOString();
  return {
    payload: {
      channelId: raw.channelId,
      targetCountry,
      source,
      candidate: raw,
      enrichmentStage: 1,
      forceExtraction,
      quotaOrigin: 'PROBE',
      probeDeferredDiscovery: true,
    },
    opts: {
      priority: 5,
      maxAttempts: 4,
      runAfter,
      idempotencyKey: `probe-deferred-discovery:${raw.channelId}:${quotaDay || runAfter.slice(0, 10)}`,
    },
  };
}

export async function processDiscoveredChannelContained(
  raw: DiscoveredChannelRaw,
  targetCountry: string,
  source: DiscoverySource,
  options?: PipelineExecutionOptions,
  observeMs?: (elapsedMs: number) => void,
): Promise<ProcessDiscoveredChannelOutcome | null> {
  const startedAt = Date.now();
  try {
    return await processDiscoveredChannel(raw, targetCountry, source, options);
  } catch (error) {
    if (!shouldContainProbeQuotaRefusal(error)) throw error;
    const control = probeQuotaControlInChain(error);
    try {
      const deferred = probeDeferredDiscoveryJob(
        raw,
        targetCountry,
        source,
        control,
        Date.now(),
        options?.forceExtraction === true,
      );
      await enqueueJob('ENRICH_CHANNEL', deferred.payload, deferred.opts);
    } catch (scheduleError) {
      // Without a durable retry this channel would be lost, and the nomination
      // ledger may be disabled. Propagate the refusal instead of completing the
      // page: the queue then defers/retries the NORMAL job rather than silently
      // discarding the deferred channel.
      console.warn(JSON.stringify({
        event: 'probe_quota_channel_retry_schedule_failed',
        channelId: raw.channelId,
        source,
        targetCountry,
        code: String((control as any)?.code || 'PROBE_QUOTA_DEFERRED'),
        reason: String(scheduleError instanceof Error ? scheduleError.message : scheduleError).slice(0, 300),
        timestamp: new Date().toISOString(),
      }));
      throw error;
    }
    console.warn(JSON.stringify({
      event: 'probe_quota_channel_deferred',
      channelId: raw.channelId,
      source,
      targetCountry,
      code: String((control as any)?.code || 'PROBE_QUOTA_DEFERRED'),
      reason: String((control as any)?.message || control).slice(0, 300),
      retryScheduled: true,
      jobOrigin: currentOfficialYouTubeQuotaOrigin(),
      timestamp: new Date().toISOString(),
    }));
    return null;
  } finally {
    observeMs?.(Math.max(0, Date.now() - startedAt));
  }
}

/**
 * Executes the inspection and Discord quality validation for a locked channel.
 */
export interface ChannelInspectionAttributionInput {
  lane?: AcquisitionLane;
  jobType?: string;
  jobId?: string;
  slicePass?: number;
  workRemaining?: number;
  /** Classification passes a short wait so a busy browser lane defers to the
   * dedicated community consumer instead of occupying a decision worker. */
  renderedFallbackMaxWaitMs?: number;
}


export interface DiscordReclassificationDeps {
  hasActiveClassificationJob?: (channelId: string) => Promise<boolean>;
  db?: { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };
  enqueue?: (type: string, payload: unknown, opts: Record<string, unknown>) => Promise<{ status: string }>;
  config?: { priority: number; maxAttempts: number };
  checkCountryAllowed?: (country: string) => Promise<void>;
}

/**
 * After a successful Discord validation, an unconfirmed channel earns one
 * bounded classification pass with the stored invite available as evidence.
 * The pass is day-scoped and preventReopen keeps it from looping; an active
 * classification already owns the work. This never confirms by itself.
 */
export async function enqueueDiscordEvidenceReclassification(
  channel: ChannelRecord,
  rawDetails?: DiscoveredChannelRaw,
  deps: DiscordReclassificationDeps = {},
): Promise<boolean> {
  // The audience minimum is absolute: a stored or freshly validated Discord
  // invite never authorizes classification, crawling, or retrieval for a
  // channel below 30 subscribers. The pipeline gate enforces the same rule;
  // stop before creating even the classification job.
  const audienceCount = rawDetails?.subscriberCount ?? channel.subscriber_count;
  if (evaluateLowAudienceGate(audienceCount == null ? undefined : String(audienceCount)).shouldSkipDeepEnrichment) {
    return false;
  }
  const invite = validatedDiscordEvidenceInvite(channel);
  let active = false;
  try {
    active = await (deps.hasActiveClassificationJob || hasActiveClassificationJob)(channel.channel_id);
  } catch {
    active = true; // fail safe: do not add a second classification while status is unknown
  }
  if (!shouldEnqueueDiscordEvidenceReclassification({
    tradingStatus: channel.trading_status,
    invite,
    hasActiveClassificationJob: active,
  })) return false;
  try {
    const db = deps.db || await getDb();
    const sighting = await db.query(
      `SELECT metadata->>'targetCountry' AS target_country
         FROM channel_sightings
        WHERE channel_id=$1 AND metadata->>'targetCountry' IS NOT NULL
        ORDER BY observed_at DESC LIMIT 1`,
      [channel.channel_id],
    );
    // channel.country is creator evidence, never retrieval context. Without a
    // recorded target we cannot safely reconstruct the classification scope.
    const targetCountry = String(sighting.rows[0]?.target_country || '').trim();
    if (!targetCountry) return false;
    await (deps.checkCountryAllowed || assertCountryAllowed)(targetCountry, 'discord-evidence-reclassification');
    const source = (channel.discovery_source || 'recheck') as DiscoverySource;
    const candidate: DiscoveredChannelRaw = {
      ...(rawDetails || {}),
      channelId: channel.channel_id,
      channelName: channel.channel_name,
      youtubeUrl: channel.youtube_url,
      description: rawDetails?.description || '',
      videoTitles: rawDetails?.videoTitles || [],
      channelLinks: rawDetails?.channelLinks || [],
      subscriberCount: rawDetails?.subscriberCount || channel.subscriber_count,
      channelThumbnailUrl: rawDetails?.channelThumbnailUrl || channel.channel_thumbnail_url,
      enrichmentStage: rawDetails?.enrichmentStage || 0,
    };
    const config = deps.config || resolveClassificationDecouplingConfig();
    const payload = buildClassificationJobPayload({
      candidate,
      targetCountry,
      source,
      queryScopeKey: `discord:${channel.channel_id}`,
      discoveryJobId: `discord-reclassify:${channel.channel_id}`,
      quotaOrigin: channel.quota_origin === 'PROBE' ? 'PROBE' : 'NORMAL',
      forceExtraction: false,
      forceClassification: true,
    });
    const opts = {
      priority: config.priority,
      maxAttempts: config.maxAttempts,
      idempotencyKey: `discord-classify:${channel.channel_id}:${classificationDayBucket()}`,
      preventReopen: true,
    };
    const queued = deps.enqueue
      ? await deps.enqueue(CLASSIFICATION_JOB_TYPE, payload, opts)
      : await enqueueClassificationJobAtomic(channel.channel_id, payload, opts);
    return queued != null && (queued.status === 'PENDING' || queued.status === 'PROCESSING');
  } catch (error) {
    console.warn(`[DiscordEvidence] reclassification enqueue failed for ${channel.channel_id}:`, error instanceof Error ? error.message : error);
    return false;
  }
}

export async function inspectAndValidateChannel(
  channel: ChannelRecord,
  rawDetails?: DiscoveredChannelRaw,
  isManualScan: boolean = false,
  enableDebug: boolean = false,
  scheduleRetry: boolean = true,
  executionMarker?: { jobId: string; workerId?: string | null; attemptNumber: number; generation?: number; isRetryOwnedReacquire?: boolean; clickOffsets?: Record<string, number> },
  attribution?: ChannelInspectionAttributionInput,
  inspectionScope?: { allowedUrls?: ReadonlySet<string>; seedUrls?: Array<{url:string;surface:string;leaseToken?:string|null;priority?:number}>; slicePass?: number; urlOnlyRetry?: boolean; youtubeDeadlineAt?: number; legacyRetryBudget?: LegacyRetryBudget; stageTimer?: RetryStageTimer; onLegacySeedProgress?: (progress: LegacyRetryProgress) => Promise<void> | void },
): Promise<{ debugLog?: any; inspection?: Awaited<ReturnType<typeof runChannelInspection>>; retryDirective?: CommunityRetryDirective; candidatePersistenceOk?: boolean } | void> {
  // Phase 0 lane attribution: explicit caller lane > execution marker > the
  // inspection shape. The attribution is observational only and never changes
  // retry, validation, or projection behavior.
  const laneAttribution: AcquisitionAttribution = {
    lane: attribution?.lane
      || (executionMarker?.isRetryOwnedReacquire ? 'RETRY' : isManualScan ? 'MANUAL' : 'DISCOVERY'),
    ...(attribution?.jobType ? { jobType: attribution.jobType } : {}),
    ...(attribution?.jobId || executionMarker?.jobId ? { jobId: attribution?.jobId || executionMarker?.jobId } : {}),
    channelId: channel.channel_id,
    slicePass: Math.max(1, Math.floor(inspectionScope?.slicePass || attribution?.slicePass || 1)),
    ...(attribution?.workRemaining !== undefined ? { workRemaining: attribution.workRemaining } : {}),
  };
  // Call sites deliberately use `void`: telemetry is observational and a slow
  // or contended database must never hold an acquisition worker open. The
  // writer catches its own failures, so this cannot become an unhandled
  // rejection.
  const recordLaneEvent = async (
    inspection: AcquisitionLaneInspection | null | undefined,
    retryDirective?: CommunityRetryDirective,
  ): Promise<void> => {
    await recordAcquisitionInspectionEvent({
      attribution: laneAttribution,
      channelId: channel.channel_id,
      inspection,
      retryDirective,
      observedAt: new Date().toISOString(),
    }).catch(error => console.warn(JSON.stringify({
      event: 'acquisition_lane_event_failed',
      channelId: channel.channel_id,
      lane: laneAttribution.lane,
      error: error instanceof Error ? error.message : String(error),
      timestamp: new Date().toISOString(),
    })));
  };

  if (isTerminalState(channel) && !isManualScan) {
    console.log(`[Queue Manager] Channel '${channel.channel_name}' (${channel.channel_id}) is in terminal state '${channel.country_status}' / '${channel.trading_status}'. Aborting inspection.`);
    void recordLaneEvent(undefined);
    return;
  }

  const pauseStates = await getQueuePauseStates();
  if (pauseStates.channelProcessing) {
    channel.scan_status = 'PENDING';
    await upsertChannel(channel);
    void recordLaneEvent(undefined);
    return;
  }

  // Retry-owned stored-country pre-check (P2): a durable retry must not spend
  // a crawl/persist/claim cycle on a creator whose stored country evidence
  // already resolves excluded under the current policy. The live revalidation
  // below runs with whatever metadata the retry carries (often none), so
  // without this check a policy-updated exclusion list could let the retry
  // claim invites that a metadata-complete run would reject before any claim.
  // Only proven evidence blocks (CONFIRMED stored country + exclusion-list
  // match), exactly like the ENRICH claim gate; LIKELY and below stay
  // fail-open.
  if (executionMarker?.isRetryOwnedReacquire && channel.country_status === 'CONFIRMED' && channel.country) {
    const storedExclusion = await getCountryExclusion(channel.country);
    const storedBlock = shouldBlockEnrichClaimForCountry(channel.country_status, channel.country, storedExclusion);
    if (storedBlock) {
      const rejectionNow = new Date().toISOString();
      channel.country_status = 'REJECTED';
      channel.scope_eligibility = resolveScopeEligibility(channel.country);
      channel.scan_status = 'COMPLETED';
      channel.last_checked = rejectionNow;
      channel.inspection_trail = [...(channel.inspection_trail || []), {
        step: 'COUNTRY_VALIDATION',
        title: `Country Validation (${channel.country})`,
        status: 'REJECTED',
        details: `${channel.country} is excluded by policy: ${storedBlock.reason}. Blocked retry-owned reacquisition before crawl/claim.`,
        timestamp: rejectionNow,
      }];
      await upsertChannel(channel);
      console.warn(JSON.stringify({event:'excluded_channel_blocked',channelId:channel.channel_id,detectedCountry:channel.country,reason:storedBlock.reason,context:'retry_owned_reacquire',timestamp:rejectionNow}));
      void recordLaneEvent(undefined);
      return;
    }
  }

  // Durable proof that community inspection genuinely began. Both early
  // returns above (terminal state, processing pause) skip inspection without
  // marking, so they can never count as executed. The marker is bound to the
  // exact claimed attempt: a zero-row update means the claim was already
  // recovered or completed, and inspection must not start on a stale claim.
  if (executionMarker) await markCommunityInspectionStarted(executionMarker.jobId, executionMarker.attemptNumber, executionMarker.generation);

  const now = new Date().toISOString();

  let finalDebugLog: any = null;
  let inspection: Awaited<ReturnType<typeof runChannelInspection>> | null = null;
  // A started run is a work signal even when it returns no inspection object.
  // The durable marker (or an explicit manual pass) precedes country
  // validation, so a throw after either must be INCONCLUSIVE, not
  // NEVER_EXECUTED. The terminal-state/pause early returns above bypass this
  // scope and still record NEVER_EXECUTED.
  let inspectionStarted = Boolean(executionMarker) || isManualScan;
  let retryDirective: CommunityRetryDirective | undefined;
  let attemptFree = false;
  // Set only when this pass actually projected a fresh validation result onto
  // the channel. The final upsert may bypass the last-known-good guard only
  // for that authoritative projection; acquisition-only, NOT_FOUND, and
  // error paths must keep the ordinary stale-snapshot protection.
  let discordValidationProjected = false;
  let admittedInspection: typeof inspection;
  let candidatePersistenceOk = true;
  try {
    // 1. Re-check Country Validation before Discord scanning
    // Provenance boundary: only creator-level fields may enter P2 matching.
    // Inspection-trail prose must never stand in for the About/Bio text: the
    // trail quotes exchange/market references and prior validation logs that
    // mention country names (e.g. "Vietnam", "South Africa"), which would
    // manufacture false P2 creator-country evidence. Unknown bio stays empty
    // (UNCERTAIN → PROCESS), never contaminated.
    const valRes = await validateChannelCountry(
      {
        channelName: channel.channel_name,
        description: rawDetails?.description || '',
        videoTitles: rawDetails?.videoTitles || [channel.channel_name],
        locationTag: rawDetails?.locationTag,
        externalLinks: rawDetails?.channelLinks || (channel.discord_invite ? [channel.discord_invite] : []),
        metadataStatus: rawDetails?.countryMetadataStatus || channel.country_metadata_status,
        videoDescriptions: rawDetails?.videoDescriptions,
        videoDescriptionsAuthoritative: rawDetails?.videoDescriptionsAuthoritative,
        playlists: rawDetails?.playlists
      },
      // Enrichment revalidation is unscoped: no genuine query target country
      // exists here. locationTag already enters above as creator-level
      // official metadata; passing it again as the discovery target would
      // manufacture false discovery-country context (e.g. 'BR').
      null
    );

    const preInspectionLanguageSet = aggregatedLanguageCandidateSet(valRes.evidence);
    const countryStep: InspectionStep = {
      step: 'COUNTRY_VALIDATION',
      title: `Country Validation (${channel.country || 'Unknown'})`,
      status: valRes.status === 'REJECTED'
        ? 'REJECTED'
        : (valRes.status === 'CONFIRMED' || valRes.status === 'LIKELY')
        ? 'FOUND'
        : 'NOT_FOUND',
      details: valRes.decisionLogs,
      // Structured candidate set for recovery reconciliation (no prose parsing).
      ...(preInspectionLanguageSet ? { candidateCountries: preInspectionLanguageSet } : {}),
      timestamp: now
    };

    if (valRes.status === 'REJECTED') {
      // Excluded country matched — Halt execution immediately! Never reach Discord crawler.
      channel.country_status = 'REJECTED';
      // Re-attribute the detected country (never retain the previous one) and
      // re-derive scope from it, so an unsupported-country rejection flips a
      // stale IN_SCOPE to OUT_OF_SCOPE instead of preserving it.
      channel.country = valRes.detectedCreatorCountry || null;
      channel.scope_eligibility = resolveScopeEligibility(channel.country);
      channel.confidence_score = valRes.score;
      channel.scan_status = 'COMPLETED';
      channel.last_checked = now;
      channel.inspection_trail = [countryStep];
      await upsertChannel(channel);
      console.log(`[Inspection Pipeline] Excluded country detected for '${channel.channel_name}'. Aborting Discord inspection.`);
      return;
    }

    // Update country status & decision trail
    channel.country_status = valRes.status;
    channel.confidence_score = valRes.score;
    if (valRes.detectedCreatorCountry !== undefined) {
      channel.country = valRes.detectedCreatorCountry || null;
      channel.scope_eligibility = resolveScopeEligibility(channel.country);
    }

    // 2. Step-by-step Channel Inspection Engine for Discord Invites (force live YouTube scrape on manual scan)
    inspectionStarted = true;
    inspection = await runChannelInspection({
      enableDebug,
      channelId: channel.channel_id,
      channelBio: rawDetails?.description || channel.channel_name,
      channelLinks: rawDetails?.channelLinks || [],
      pinnedComment: rawDetails?.pinnedComment,
      videoDescriptions: rawDetails?.videoDescriptions || [],
      // Enrichment already acquired the authoritative recent-upload sample.
      // Carry its provenance and video IDs so Gate 3 can reuse it instead of
      // repeating the 100-unit recent-videos search.
      videoDescriptionsAuthoritative: rawDetails?.videoDescriptionsAuthoritative,
      aboutEvidenceAuthoritative: rawDetails?.aboutEvidenceAuthoritative,
      aboutEvidenceObservedAt: rawDetails?.aboutEvidenceObservedAt,
      recentVideoDescriptions: rawDetails?.videoDescriptionsAuthoritative
        ? (rawDetails.videos?.length
            ? rawDetails.videos.map(video => ({ videoId: video.id, description: video.description }))
            : rawDetails.videoDescriptions)
        : undefined,
      socialLinks: rawDetails?.channelLinks || [],
      youtubeUrl: channel.youtube_url,
      forceLiveFetch: isManualScan || (!inspectionScope?.urlOnlyRetry && !rawDetails?.description && !isFreshAuthoritativeAboutEvidence({
        aboutEvidenceAuthoritative: rawDetails?.aboutEvidenceAuthoritative,
        aboutEvidenceObservedAt: rawDetails?.aboutEvidenceObservedAt,
      })),
      scanAttempts: inspectionClickOffsetForRetry(channel.scan_attempts, executionMarker),
      clickOffsets: executionMarker?.isRetryOwnedReacquire ? resolveInspectionClickOffsets(executionMarker.clickOffsets) : undefined,
      bypassBorrowedCoverage: resolveBorrowBypassForInspectionMarker(executionMarker),
      renderedAdmissionLane: laneAttribution.lane,
      renderedFallbackMaxWaitMs: attribution?.renderedFallbackMaxWaitMs,
      allowedCommunityUrl: inspectionScope?.allowedUrls
        ? (url: string) => {
            const normalized = normalizeCommunityWorkUrl(url);
            return Boolean(normalized && inspectionScope.allowedUrls!.has(normalized));
          }
        : undefined,
      ledgerSeedUrls: inspectionScope?.seedUrls,
      urlOnlyRetry: inspectionScope?.urlOnlyRetry,
      youtubeDeadlineAt: inspectionScope?.youtubeDeadlineAt,
      legacyRetryBudget: inspectionScope?.legacyRetryBudget,
      stageTimer: inspectionScope?.stageTimer,
      onLegacySeedProgress: inspectionScope?.onLegacySeedProgress,
    });
    // Carry only controls this run actually examined into any retry directive.
    // A pre-click failure leaves the previous per-seed offsets unchanged, so
    // the next attempt reuses the same window instead of skipping it. The
    // current retry job's payload is updated too: its remaining durable
    // attempts reload that payload rather than going through enqueue again.
    if(inspection.retryDirective)inspection.retryDirective={...inspection.retryDirective,clickOffsets:inspection.nextClickOffsets};
    if(executionMarker?.jobId&&inspection.nextClickOffsets&&Object.keys(inspection.nextClickOffsets).length){
      await persistCommunityRetryClickOffsets(executionMarker.jobId,inspection.nextClickOffsets).catch(error=>{
        console.warn(JSON.stringify({event:'community_retry_click_offsets_persist_failed',jobId:executionMarker.jobId,channelId:channel.channel_id,error:error instanceof Error?error.message:String(error),timestamp:new Date().toISOString()}));
      });
    }
    if(
      executionMarker?.jobId
      &&inspection.observedAboutEvidenceAuthoritative===true
      &&inspection.observedAboutEvidenceObservedAt
      &&inspection.observedAboutEvidenceObservedAt!==rawDetails?.aboutEvidenceObservedAt
    ){
      await persistCommunityRetryAboutCache(
        executionMarker.jobId,
        {
          ...(inspection.observedAboutBioAuthoritative!==undefined?{description:inspection.observedAboutBioAuthoritative}:{}),
          ...(inspection.observedAboutLinksAuthoritative!==undefined?{channelLinks:inspection.observedAboutLinksAuthoritative}:{}),
          aboutEvidenceAuthoritative:true,
          aboutEvidenceObservedAt:inspection.observedAboutEvidenceObservedAt,
          ...(inspection.extractedThumbnailUrl?{channelThumbnailUrl:inspection.extractedThumbnailUrl}:{}),
        },
        undefined,
        {workerId:executionMarker.workerId,attemptNumber:executionMarker.attemptNumber,generation:executionMarker.generation},
      ).catch(error=>{
        console.warn(JSON.stringify({event:'community_retry_about_cache_persist_failed',jobId:executionMarker.jobId,channelId:channel.channel_id,error:error instanceof Error?error.message:String(error),timestamp:new Date().toISOString()}));
      });
    }
    // Public YouTube surfaces are a separate high-yield acquisition path.
    // Run for TRADING_CONFIRMED channels with no persisted invite, behind a
    // canary setting, so quota and parser load stay bounded. Unvalidated
    // static candidates do not suppress expansion; downstream validation and
    // global dedupe still decide the winner.
    if (inspection && !inspectionScope?.urlOnlyRetry && isYouTubeSurfaceExpansionEligible(channel)) {
      // Read the canary settings only for eligible zero-invite channels so
      // ordinary inspections do not pay two settings queries.
      let youtubeExpansionEnabled = false;
      let youtubeCanaryBasisPoints = 500;
      try {
        youtubeExpansionEnabled = await getAppSetting('youtube_surface_expansion_enabled', 'false') === 'true';
        const configuredBasisPoints = Number(await getAppSetting('youtube_surface_expansion_basis_points', '500'));
        youtubeCanaryBasisPoints = Number.isFinite(configuredBasisPoints) ? configuredBasisPoints : 500;
      } catch { /* a settings read must never block the inspection */ }
      if (youtubeExpansionEnabled && isYouTubeSurfaceCanarySelected(channel.channel_id, youtubeCanaryBasisPoints)) {
        try {
          const expansionStartedAt = Date.now();
          const client = await createYouTubeSurfaceClient();
          const snapshot = await collectYouTubeSurfaceSnapshot(channel.channel_id, client);
          const youtubeCandidates = candidatesFromYouTubeSnapshot(snapshot, channel.channel_id);
          console.info(JSON.stringify({
            event: 'youtube_surface_expansion_inspected',
            channelId: channel.channel_id,
            basisPoints: youtubeCanaryBasisPoints,
            candidates: youtubeCandidates.length,
            codes: youtubeCandidates.map(candidate => candidate.nativeInviteCode).filter(Boolean),
            durationMs: Date.now() - expansionStartedAt,
            timestamp: new Date().toISOString(),
          }));
          if (youtubeCandidates.length) {
            inspection = mergeYouTubeSurfaceCandidates(inspection, youtubeCandidates, {
              creatorName: channel.channel_name,
              creatorWebsiteHosts: creatorWebsiteHostsFromLinks(inspection.observedChannelLinks || []),
            });
            console.info(JSON.stringify({
              event: 'youtube_surface_candidates_retained',
              channelId: channel.channel_id,
              candidates: youtubeCandidates.length,
              codes: youtubeCandidates.map(candidate => candidate.nativeInviteCode).filter(Boolean),
              timestamp: new Date().toISOString(),
            }));
          }
        } catch (error) {
          console.warn(JSON.stringify({
            event: 'youtube_surface_expansion_failed',
            channelId: channel.channel_id,
            error: error instanceof Error ? error.message : String(error),
            timestamp: new Date().toISOString(),
          }));
        }
      }
    }
    if(inspection.acquisitionOutcomes?.length){
      // A claimed ledger row carries the surface that owns its work key. The
      // inspector may classify the same URL through a different surface path
      // (for example a Discord widget discovered inside a website); restore the
      // claimed surface on the durable observation so completion updates the
      // row it actually claimed instead of creating a duplicate surface row.
      if(inspectionScope?.seedUrls?.length){
        const claimedByUrl=new Map<string,Array<{surface:string;leaseToken?:string|null}>>();
        for(const seed of inspectionScope.seedUrls){
          const normalized=normalizeCommunityWorkUrl(seed.url);
          if(!normalized)continue;
          const claims=claimedByUrl.get(normalized);
          const claim={surface:seed.surface,leaseToken:seed.leaseToken};
          if(claims)claims.push(claim);else claimedByUrl.set(normalized,[claim]);
        }
        for(const outcome of inspection.acquisitionOutcomes){
          // The inspector binds claimed surfaces and leases itself; this block
          // is only a fallback for an outcome it could not match by URL.
          if((outcome as {workLeaseToken?:string}).workLeaseToken)continue;
          const normalized=normalizeCommunityWorkUrl(outcome.requestedUrl);
          const claims=normalized?claimedByUrl.get(normalized):undefined;
          if(!claims?.length)continue;
          const claimed=claims.find(entry=>entry.surface===String(outcome.surface||'').toUpperCase())||claims[0];
          outcome.surface=claimed.surface as typeof outcome.surface;
          if(claimed.leaseToken)(outcome as {workLeaseToken?:string}).workLeaseToken=claimed.leaseToken;
        }
      }
      // WorkRemaining is a per-pass snapshot, not a caller-supplied guess.
      // Compute it from the same classifier the lane event uses so persisted
      // observation telemetry and the event baseline cannot disagree.
      const observationLaneAttribution:AcquisitionAttribution={...laneAttribution,workRemaining:summarizeAcquisitionInspection({inspection,retryDirective:inspection.retryDirective}).workRemaining};
      await appendExternalAcquisitionObservations(channel.channel_id,inspection.acquisitionOutcomes,observationLaneAttribution)
        .catch(error=>console.warn(`[ExternalAcquisition] observational write failed for ${channel.channel_id}:`,error instanceof Error?error.message:error));
    }

    // Live About-page hydration can reveal stronger country evidence than the
    // search snippet. Re-evaluate BEFORE the authoritative claim (P2/E5): a
    // policy-rejected creator must never persist, claim, or validate an
    // invite — a rejected tenant winning a registry entry permanently blocks
    // the real creator (the registry has no release/reassignment path). The
    // country voter receives the FRESH channel-sampled descriptions acquired
    // during this inspection (authoritative provenance) — never the stale
    // pre-inspection rawDetails sample, which may be search-selected or
    // absent on retries. When inspection acquired nothing fresh, the voter
    // abstains on descriptions rather than evaluating stale input.
    const rawLiveCountry = await validateChannelCountry({channelName:channel.channel_name,
      description:inspection.observedAboutBio, videoTitles:rawDetails?.videoTitles || [channel.channel_name],
      locationTag:rawDetails?.locationTag, externalLinks:inspection.observedChannelLinks,
      metadataStatus:rawDetails?.countryMetadataStatus || channel.country_metadata_status,
      videoDescriptions:inspection.observedVideoDescriptions || [], videoDescriptionsAuthoritative:inspection.observedVideoDescriptionsAuthoritative || false, playlists:rawDetails?.playlists},
      // Unscoped live revalidation (see above): locationTag is creator-level
      // input, never the discovery target.
      null);
    const liveCountry = mergeCountryValidationResults(valRes, rawLiveCountry);
    const liveLanguageSet = aggregatedLanguageCandidateSet(liveCountry.evidence);
    const liveCountryStep: InspectionStep = {
      step: 'COUNTRY_VALIDATION',
      title: `Country Validation (${rawLiveCountry.detectedCreatorCountry || 'Unknown'}) — Live About`,
      status: rawLiveCountry.status === 'REJECTED' && liveCountry.status === 'REJECTED'
        ? 'REJECTED'
        : (liveCountry.status === 'CONFIRMED' || liveCountry.status === 'LIKELY')
        ? 'FOUND'
        : 'NOT_FOUND',
      details: `${rawLiveCountry.decisionLogs}${liveCountry !== rawLiveCountry ? '\\nEffective decision: earlier stronger/conflicting evidence preserved.' : ''}`,
      // Structured candidate set for recovery reconciliation (no prose parsing).
      ...(liveLanguageSet ? { candidateCountries: liveLanguageSet } : {}),
      timestamp: now
    };
    if (liveCountry.status === 'REJECTED') {
      // Terminal live rejection decided BEFORE the authoritative claim: no
      // candidate row is persisted, no registry entry is claimed, and no
      // validation runs for a rejected creator. The live verdict and the real
      // inspection steps are recorded; the existing Discord/discovery state is
      // preserved exactly as it was (nothing was admitted this run).
      //
      // The crawl already wrote this channel's candidate-bearing site-cache
      // rows as PENDING. Those rows are never reusable while pending, and a
      // rejected creator is terminal, so without finalizing them the same site
      // would be recrawled forever by later creators. Discard only this
      // channel's examined candidates; other channels' pending entries stay.
      const rejectedCandidateIds=[...new Set((inspection.discordCandidates||[])
        .map(candidate=>candidate.candidateId).filter(Boolean))];
      if(rejectedCandidateIds.length)await markSiteInspectionsRejected(channel.channel_id,rejectedCandidateIds).catch(()=>undefined);
      applyLiveCountryRejectionToInspected(channel, liveCountry, now);
      channel.inspection_trail=[countryStep, ...inspection.steps, liveCountryStep];
      console.warn(JSON.stringify({event:'live_country_rejected_before_claim',channelId:channel.channel_id,detectedCountry:liveCountry.detectedCreatorCountry||null,timestamp:now}));
      return;
    }

    // Global canonical discard (single authoritative claim for this
    // inspection). Crash-safe ordering: persist provisional rows first
    // (idempotent upsert), then claim, then delete losers. A crash between
    // steps always converges on retry, and the registry can never name a
    // code whose candidate row was never written in the same execution.
    // Codes owned by other channels are discarded completely here (row
    // deleted, no check record, no validation, no projection); same-channel
    // and unknown codes proceed exactly as before.
    // Structured candidates are authoritative for discovery; foundInvite is a
    // compatibility fallback for older inspection results without the
    // structured collection. The admitted view below preserves that
    // precedence while enforcing the global canonical discard. The choke
    // orchestration (persist, claim, delete losers) is injectable for tests;
    // production passes the real implementations below.
    const structuredCandidates=(inspection.discordCandidates||[]).filter(candidate=>!!discordInviteCodeOf(candidate.nativeInviteCode));
    const caseCollisions=detectDiscordInviteCaseCollisions(structuredCandidates);
    if(caseCollisions.length){
      console.warn(JSON.stringify({event:'discord_case_collision_detected',channelId:channel.channel_id,collisions:caseCollisions,timestamp:new Date().toISOString()}));
    }
    let chokeAdmission=await admitInspectionDiscordCandidates(structuredCandidates,inspection.foundInvite,channel.channel_id);
    const deferredCandidateIds=new Set(chokeAdmission.deferredCandidateIds);
    const executedCandidateIds=[...new Set(structuredCandidates.map(candidate=>candidate.candidateId).filter(Boolean).filter(candidateId=>!deferredCandidateIds.has(candidateId)))];
    if(chokeAdmission.discardedCount)console.info(JSON.stringify({event:'discord_duplicate_discarded',channelId:channel.channel_id,discardedCount:chokeAdmission.discardedCount,discardedOwnerChannelIds:chokeAdmission.discardedOwnerChannelIds,timestamp:new Date().toISOString()}));
    admittedInspection={...inspection,discordCandidates:chokeAdmission.candidates,foundInvite:chokeAdmission.discoveredInvite};

    // Durable cache handshake (E2): this execution is final for every
    // candidate it examined. If at least one candidate reached admission the
    // rows become reusable CLAIMED coverage; when every candidate lost the
    // global claim (foreign-owned duplicates) they become terminal DISCARDED
    // instead of staying PENDING and forcing an endless recrawl. Only this
    // channel's pending ids are finalized, so another channel's unclaimed
    // discoveries survive. Best-effort by design — a failure leaves rows
    // PENDING, which only forces an idempotent recrawl/re-admission, never a
    // silent loss.
    if(executedCandidateIds.length){
      if(chokeAdmission.candidates.length)await markSiteInspectionsClaimed(channel.channel_id,executedCandidateIds).catch(()=>undefined);
      else await markSiteInspectionsDiscarded(channel.channel_id,executedCandidateIds).catch(()=>undefined);
    }

    // Orphan drain (E6): a candidate persisted by an execution that crashed
    // before its claim has no validation attempt and no path back into
    // discovery. Re-admit those rows through the same global claim now, so a
    // discovery is never permanently stranded. Codes owned by another channel
    // are residue and are removed by exact candidate id; codes still
    // available (or already owned here) join the validation set below.
    const orphanDrain=await drainOrphanDiscordCandidates(channel.channel_id, undefined, undefined, {creatorName:channel.channel_name,creatorWebsiteHosts:creatorWebsiteHostsFromLinks(inspection.observedChannelLinks||[])}).catch(error=>{
      console.warn(JSON.stringify({event:'orphan_candidate_drain_failed',channelId:channel.channel_id,error:error instanceof Error?error.message:String(error),timestamp:new Date().toISOString()}));
      return {candidates:[] as DiscordCandidate[],removed:0,discardedOwnerChannelIds:[] as string[]};
    });
    // An orphan row can be the same candidate this execution just persisted
    // (and already admitted). Merge by canonical invite rather than appending
    // it, so one invite is never validated twice and the original-case code
    // cannot be replaced by the orphan's lowercase value.
    const admittedIds=new Set(chokeAdmission.candidates.map(candidate=>candidate.candidateId));
    const freshOrphans=orphanDrain.candidates.filter(candidate=>!admittedIds.has(candidate.candidateId));
    if(freshOrphans.length){
      const merged=mergeDiscordCandidates([...chokeAdmission.candidates,...freshOrphans],{creatorName:channel.channel_name});
      chokeAdmission={...chokeAdmission,candidates:merged,discoveredInvite:chokeAdmission.discoveredInvite||merged[0]?.nativeInviteCode||null};
      admittedInspection={...inspection,discordCandidates:chokeAdmission.candidates,foundInvite:chokeAdmission.discoveredInvite};
      console.info(JSON.stringify({event:'orphan_candidates_drained',channelId:channel.channel_id,count:freshOrphans.length,removed:orphanDrain.removed,timestamp:new Date().toISOString()}));
    } else if(orphanDrain.removed){
      console.info(JSON.stringify({event:'orphan_candidate_residue_removed',channelId:channel.channel_id,removed:orphanDrain.removed,timestamp:new Date().toISOString()}));
    }
    // Orphan residue is provenance too: the row is deleted, but its foreign
    // owner must still drive the dashboard's duplicate-owned state.
    if(orphanDrain.discardedOwnerChannelIds.length){
      chokeAdmission={...chokeAdmission,discardedOwnerChannelIds:[...new Set([...chokeAdmission.discardedOwnerChannelIds,...orphanDrain.discardedOwnerChannelIds])]};
      console.info(JSON.stringify({event:'orphan_duplicate_provenance_retained',channelId:channel.channel_id,discardedOwnerChannelIds:orphanDrain.discardedOwnerChannelIds,timestamp:new Date().toISOString()}));
    }
    // Provenance-only duplicate record: owner channel id, never the invite
    // code. A fresh processed inspection clears stale duplicate evidence; a
    // cache-only scan preserves it because borrowed coverage cannot establish
    // that the duplicate disappeared. Computed after the orphan drain so
    // foreign-owned residue contributes its owner before the row is deleted.
    channel.discord_duplicate_owner_channel_id = nextDiscordDuplicateOwnerChannelId({
      discardedOwnerChannelIds: chokeAdmission.discardedOwnerChannelIds,
      previousOwnerChannelId: channel.discord_duplicate_owner_channel_id,
      observations: inspection.acquisitionOutcomes || [],
    });

    // The admitted inspection view (computed once at the authoritative claim
    // above) shapes every downstream gate, so a duplicate-only inspection
    // can neither reconcile nor project a discarded invite.

    if (liveCountry.detectedCreatorCountry !== undefined) {
      projectLiveCountryAttribution(channel, {
        detectedCreatorCountry: liveCountry.detectedCreatorCountry,
        status: liveCountry.status,
        score: liveCountry.score,
      });
    }

    // Combine Country Validation step as Step 1 with Discord Inspection steps
    channel.inspection_trail = [countryStep, ...inspection.steps];
    finalDebugLog = inspection.debugLog;

    if (inspection.extractedThumbnailUrl) {
      channel.channel_thumbnail_url = inspection.extractedThumbnailUrl;
    } else if (rawDetails?.channelThumbnailUrl) {
      channel.channel_thumbnail_url = rawDetails.channelThumbnailUrl;
    }

    // Structured candidates are authoritative for discovery; foundInvite is a
    // compatibility fallback for older inspection results without the
    // structured collection. Admission was decided once at the authoritative
    // claim above; this block validates the admitted winners only.
    const candidates=chokeAdmission.candidates;
    const discoveredInvite=chokeAdmission.discoveredInvite;
    if (discoveredInvite) {
      // Validate bounded native candidates until a high-confidence trading
      // community is found. A live-but-ambiguous or live-but-non-trading first
      // invite is a fallback, not a reason to suppress a stronger later invite.
      let selected:Awaited<ReturnType<typeof validateDiscordInvite>>|null=null,selectedCandidate= candidates[0],selectedRank=-1;
      const terminalInvalid:Array<{validation:Awaited<ReturnType<typeof validateDiscordInvite>>;candidate:typeof selectedCandidate}>=[];
      const rejectedRegistryCodes:Array<{code:string;checkedAt:string|null}>=[];
      let currentCandidateNonTrading=false;
      for(const candidate of candidates){
        if(!candidate.nativeInviteCode)continue;
        const locator=candidate.normalizedLocator||`https://discord.gg/${candidate.nativeInviteCode}`;
        const priorInvalidObservations=await countDiscordInvalidObservations(channel.channel_id,candidate.candidateId,locator);
        // Bounded unexpected-404 budget (e.g. provider error 50270): after the
        // durable observation ceiling the lookup is terminal instead of
        // re-arming RETRY_PENDING forever.
        const priorProviderFailureObservations=await countDiscordProviderFailureObservations(channel.channel_id,candidate.candidateId,locator);
        const validation=await validateDiscordInvite(candidate.nativeInviteCode,{
          parentContext:{
            tradingStatus:channel.trading_status,
            tradingConfidence:Number(channel.trading_confidence_score||0),
            tradingCategory:channel.trading_category,
            creatorName:channel.channel_name,
            country:channel.country,
            sourceSurface:candidate.sourceSurface,
            ownershipStatus:candidate.ownershipStatus,
            ownershipConfidence:candidate.ownershipConfidence
          },
          priorInvalidObservations,
          priorProviderFailureObservations
        });
        await appendDiscordCheckAttempts(channel.channel_id,validation.candidateInviteUrl,validation.status,validation.attempts,{candidateId:candidate.candidateId,rawLocator:candidate.rawLocator,locatorType:candidate.locatorType,resolvedLocator:validation.candidateInviteUrl,sourceSurface:candidate.sourceSurface,sourceUrl:candidate.sourceUrl});
        if(validation.operationalOutcome==='CONFIRMED_INVALID'){terminalInvalid.push({validation,candidate});rejectedRegistryCodes.push({code:discordInviteCodeOf(candidate.nativeInviteCode)||'',checkedAt:validation.attempts.at(-1)?.checkedAt||null});continue;}
        if(validation.operationalOutcome==='SUCCEEDED'&&validation.status==='NON_TRADING'){
          rejectedRegistryCodes.push({code:discordInviteCodeOf(candidate.nativeInviteCode)||'',checkedAt:validation.attempts.at(-1)?.checkedAt||null});
          if(isSameSelectedDiscordCandidate(channel,candidate))currentCandidateNonTrading=true;
        }
        const rank=discordCandidateCompositeRank(candidate,validation);
        if(rank>selectedRank){selected=validation;selectedCandidate=candidate;selectedRank=rank;}
      }
      // Registry dedupe is provisional until Discord-native relevance is known.
      // Release a first-seen claim when this inspection proves the invite is
      // non-trading/dead/invalid; source relationships remain recorded.
      const rejectedByCode=new Map<string,{code:string;checkedAt:string|null}>();
      for(const item of rejectedRegistryCodes){
        if(!item.code)continue;
        const previous=rejectedByCode.get(item.code);
        if(!previous||(item.checkedAt||'')>(previous.checkedAt||''))rejectedByCode.set(item.code,item);
      }
      for(const {code,checkedAt} of rejectedByCode.values()){
        // The timestamp-aware release below already protects a newer
        // successful overlapping validation; a previous scan's serving
        // projection must not block a newer rejection from releasing.
        try{
          const released=await releaseDiscordInviteClaim(code,channel.channel_id,checkedAt);
          if(released)console.info(JSON.stringify({event:'discord_invite_claim_released',channelId:channel.channel_id,code,reason:'validated_non_trading_or_invalid',timestamp:new Date().toISOString()}));
        }catch(error){console.warn(JSON.stringify({event:'discord_invite_claim_release_failed',channelId:channel.channel_id,code,error:error instanceof Error?error.message:String(error),timestamp:new Date().toISOString()}));}
      }
      if(!selected&&terminalInvalid.length===candidates.filter(candidate=>candidate.nativeInviteCode).length){selected=terminalInvalid[0].validation;selectedCandidate=terminalInvalid[0].candidate;}
      if(!selected)throw new Error('No resolvable native Discord candidate was available for validation');
      // The projection may retain the currently served invite when this scan's
      // winner is ambiguous. That is only valid if the current candidate was
      // not itself definitively rejected (confirmed invalid or non-trading)
      // earlier in this same scan.
      const currentCandidateRejected=currentCandidateNonTrading
        ||terminalInvalid.some(entry=>isSameSelectedDiscordCandidate(channel,entry.candidate));
      const hadEstablishedSuccess=hasEstablishedValidatedDiscordSelection(channel);
      const shouldProjectValidation=canProjectDiscordValidation(channel,selected,selectedCandidate);
      if(shouldProjectValidation){
        // Project first, then select the candidate that the projection actually
        // serves. A1 retention can keep the previous serving candidate while
        // the ambiguous winner is a different candidate; selecting the winner
        // unconditionally would leave `discord_candidates.selected` pointing at
        // an invite the channel does not serve.
        const projectedDiscord=projectDiscordValidation(channel,selected,selectedCandidate,{currentCandidateRejected});
        Object.assign(channel,projectedDiscord);
        discordValidationProjected=true;
        if(projectedDiscord.discord_candidate_id)await selectDiscordCandidate(channel.channel_id,projectedDiscord.discord_candidate_id);
      }
      attemptFree=attemptFreeDiscordValidation(selected.operationalOutcome,selected.retryable);
      const preserveEstablishedInvite=hadEstablishedSuccess&&selected.operationalOutcome!=='CONFIRMED_INVALID'&&!currentCandidateRejected;
      channel.scan_status=(preserveEstablishedInvite||selected.operationalOutcome==='SUCCEEDED'||selected.operationalOutcome==='CONFIRMED_INVALID')?'COMPLETED':'FAILED';
      channel.scan_attempts=(preserveEstablishedInvite||selected.operationalOutcome==='SUCCEEDED'||selected.operationalOutcome==='CONFIRMED_INVALID')?0:attemptFree?Math.max(0,channel.scan_attempts):nextChannelScanAttempts(channel.scan_attempts,false);
      channel.last_checked=now;
      reconcileDiscordDiscoveryFromInspection(channel,admittedInspection,{validationProjected:true});
      retryDirective=attemptFree?{attemptFree:true,code:COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE,reason:`Discord validation remained ${selected.operationalOutcome}`,retryAt:undefined,retryReason:'COMMUNITY_REQUIRED_ACQUISITION_FAILURE'}:undefined;
      if(retryDirective&&inspection.nextClickOffsets&&Object.keys(inspection.nextClickOffsets).length)retryDirective={...retryDirective,clickOffsets:inspection.nextClickOffsets};
      if(selected.retryable&&scheduleRetry)await enqueueCommunityAcquisitionRetry(channel.channel_id,retryDirective);
      if(scheduleRetry&&shouldScheduleFoundGapAcquisitionRetry(inspection))await enqueueCommunityAcquisitionRetry(channel.channel_id,inspection.retryDirective);
    } else if(inspection.acquisitionStatus==='ACQUISITION_FAILED'||inspection.acquisitionStatus==='PARTIALLY_INSPECTED'||
      // Raw FOUND with zero admitted candidates: every retained candidate was
      // discarded by the global canonical claim, so the raw aggregate cannot
      // resolve this channel (E8). Branch on admitted state instead — the
      // failure/partial path re-derives required-work ownership (retryable
      // observations, FOUND+gap directives) without projecting a
      // candidate-free "not found".
      (inspection.acquisitionStatus==='FOUND'&&!discoveredInvite&&!candidates.some(candidate=>candidate.nativeInviteCode))) {
      // A failed or partial crawl is operational uncertainty, not confirmed absence.
      const alreadyValidatedSuccess=hasEstablishedValidatedDiscordSelection(channel);
      // Shared predicate (not a local outcome check): required retryable FAILED
      // and required retryable PARTIALLY_INSPECTED both own the RETRY_PENDING
      // path, so partial-only acquisitions never strand in FAILED_OPERATIONAL.
      const hasRetryableAcquisitionFailure=hasRetryableCommunityAcquisitionFailure(inspection.acquisitionOutcomes||[],inspection.retrySuppressedUrls);
      // H2: a non-attempt-free directive (real optional-surface failure) owns
      // durable retry just like a capacity deferral. The previous
      // attempt-free-only gate silently dropped it, leaving the channel
      // FAILED_OPERATIONAL with no worker to consume the uncertainty.
      const directiveOwnsDurableWork=communityRetryDirectiveOwnsDurableWork(inspection.retryDirective);
      if(!alreadyValidatedSuccess){
        channel.discord_status='UNCERTAIN';
        channel.discord_liveness_status=channel.discord_candidate_locator?channel.discord_liveness_status||'UNCERTAIN':'NOT_CHECKED';
        channel.discord_validation_status=hasRetryableAcquisitionFailure||directiveOwnsDurableWork?'RETRY_PENDING':'FAILED_OPERATIONAL';
        channel.discord_resolution_status=channel.discord_resolution_status||'RESOLVED';
        channel.discord_discovery_status=channel.discord_candidate_locator?'DISCOVERED_VALIDATION_FAILED':'NOT_DISCOVERED';
      }
      reconcileDiscordDiscoveryFromInspection(channel,admittedInspection,{validationProjected:false});
      retryDirective=inspection.retryDirective;
      attemptFree=Boolean(retryDirective?.attemptFree);
      // A later slice must not turn a channel with an established validated
      // invite back into FAILED. The invite remains authoritative while other
      // relevant URLs continue through the recall lane. Explicit invalidation
      // is handled by the validation branch, not here.
      channel.scan_status=alreadyValidatedSuccess?'COMPLETED':'FAILED';
      if(!alreadyValidatedSuccess&&!retryDirective?.attemptFree)channel.scan_attempts++;
      // An incomplete rescan cannot erase an earlier discovered locator. The
      // append-only checks remain authoritative until a new validation replaces
      // this compatibility projection.
      channel.last_checked=now;
      // One durable owner per projection: a FOUND-gap directive can satisfy
      // both gates below, and enqueueing it twice double-counts saturation
      // deferral telemetry even though the idempotency key collapses the job.
      const inspectionDirectiveEnqueued=Boolean(retryDirective&&(retryDirective.attemptFree||directiveOwnsDurableWork)&&scheduleRetry);
      if(inspectionDirectiveEnqueued)await enqueueCommunityAcquisitionRetry(channel.channel_id,retryDirective);
      // Retained-invite FOUND gap (multi-invite recall): the validation branch
      // owns this for admitted invites; discarded/unadmitted FOUND aggregates
      // reach this branch instead (E8) and must not lose the outstanding
      // bounded recovery.
      if(scheduleRetry&&!inspectionDirectiveEnqueued&&shouldScheduleFoundGapAcquisitionRetry(inspection))await enqueueCommunityAcquisitionRetry(channel.channel_id,inspection.retryDirective);
    } else {
      // Final NOT_FOUND projection after all steps (no admitted/discovered
      // invite and no FAILED/PARTIAL acquisition status). Extracted for
      // direct runtime testing without changing behavior.
      await projectNotFoundAfterInspection(channel,inspection,admittedInspection,scheduleRetry);
    }

    // P4: platform-community evidence (Whop/Skool/Circle/Patreon) observed by
    // this inspection is projected as first-class channel state, never
    // collapsed into "no community found". A confirmed paywall yields PAID;
    // any other observed surface yields COMMUNITY_INDICATED_NO_INVITE.
    // Evidence merges with existing rows by community URL and keeps the
    // strongest classification (never downgraded by a later weak observation).
    applyCommunityIntentEvidence(channel, inspection.communityIntent);

  } catch (err) {
    candidatePersistenceOk = false;
    // Preserve any structured discovery even when validation or later
    // processing throws. If the choke-point claim itself failed, fall back to
    // the raw inspection (pre-existing behavior): this must run before catch
    // persistence and retry. Community intent is independent evidence and is
    // merged here too, otherwise a failure after inspection would erase a
    // Whop/Skool/Circle/Patreon surface from the persisted channel.
    applyCommunityIntentEvidence(channel, inspection?.communityIntent);
    reconcileDiscordDiscoveryFromInspection(channel,admittedInspection??inspection,{validationProjected:false});
    attemptFree=isAttemptFreeCommunityFailure(err);
    retryDirective=attemptFree?{attemptFree:true,code:communityDeferralCodeForError(err),reason:String(err?.message||err),retryAt:retryAtFromUnknown(err),retryReason:retryReasonFromError(err)}:undefined;
    if(retryDirective&&inspection?.nextClickOffsets&&Object.keys(inspection.nextClickOffsets).length)retryDirective={...retryDirective,clickOffsets:inspection.nextClickOffsets};
    if(!attemptFree)channel.scan_attempts++;
    // Durable RETRY_COMMUNITY_ACQUISITION owns the retry budget. Keep channel
    // state retryable here so an internal scan counter cannot prematurely stop
    // a job that still has durable attempts remaining.
    channel.scan_status = 'FAILED';
    if(scheduleRetry)await enqueueCommunityAcquisitionRetry(channel.channel_id,retryDirective).catch(error=>console.warn(`[CommunityAcquisition] retry scheduling failed for ${channel.channel_id}:`,error instanceof Error?error.message:error));
  } finally {
    // A projected validation result is authoritative: fresh operational
    // failures (INVALID_OBSERVED/provider failure/timeout) and successful
    // replacements must persist instead of being reverted to the locked
    // last-known-good projection. Acquisition-only, NOT_FOUND, and error
    // paths did not project a validation result, so they keep the ordinary
    // stale-snapshot guard.
    await upsertChannel(channel,{freshDiscordValidation:discordValidationProjected});
    if (discordValidationProjected) {
      await enqueueDiscordEvidenceReclassification(channel, rawDetails).catch(error => {
        console.warn(`[DiscordEvidence] reclassification trigger failed for ${channel.channel_id}:`, error instanceof Error ? error.message : error);
      });
    }
    // Phase 0 lane baseline: classify the pass after all projection writes. A
    // post-start throw without an inspection object is INCONCLUSIVE, never
    // NEVER_EXECUTED; a capacity directive is a deferral, never a failure.
    void recordLaneEvent(
      inspection || (inspectionStarted ? { acquisitionStatus: 'INCONCLUSIVE' } : undefined),
      retryDirective || inspection?.retryDirective,
    );
  }
  return { debugLog: enableDebug ? finalDebugLog : undefined, inspection, retryDirective, candidatePersistenceOk };
}

/**
 * Post-admission Gate 3 settlement for direct-confirmed ADMITTED channels:
 * recompute quality_score and run CDL-gated term harvest + native vocabulary
 * extraction once when RETRY_COMMUNITY_ACQUISITION finishes cleanly.
 * Idempotency is tracked via jobs.payload.postAdmissionSettled so retries never
 * double-enqueue extraction or term harvest.
 */
export async function settlePostAdmissionCommunityJob(
  finalChannel: ChannelRecord,
  job: DurableJob,
  rawDetails?: DiscoveredChannelRaw,
): Promise<boolean> {
  const db = await getDb();
  let isPostAdmissionSettlement = job.payload?.postAdmissionSettle === true || job.payload?.gate3CrawlCompleted === true;
  try {
    // Persist gate3CrawlCompleted BEFORE reading the durable payload when this
    // claimed job already carries postAdmissionSettle=true so even a repeated
    // payload-read outage leaves gate3CrawlCompleted durable for reopen.
    if (job.payload?.postAdmissionSettle === true && job.payload?.gate3CrawlCompleted !== true) {
      const preMark = await db.query(
        `UPDATE jobs SET payload = payload || '{"gate3CrawlCompleted":true}'::jsonb, updated_at = now() WHERE id = $1 AND status = 'PROCESSING' AND COALESCE(reopen_generation, 0) = $2 AND COALESCE(payload->>'postAdmissionSettle','') = 'true' AND COALESCE(payload->>'postAdmissionSettled','') <> 'true'`,
        [job.id, job.reopen_generation ?? 0],
      );
      if (preMark.rowCount && job.payload && typeof job.payload === 'object') {
        (job.payload as Record<string, unknown>).gate3CrawlCompleted = true;
      }
    }
    // Reload durable payload inside the tagged settlement try so a transient
    // reload failure never loses POST_ADMISSION_SETTLE_FAILED and lets the
    // terminal handler project a confirmed channel to FAILED.
    const latestJob = await db.query(`SELECT payload FROM jobs WHERE id = $1`, [job.id]);
    const payload = (latestJob.rows?.[0]?.payload && typeof latestJob.rows[0].payload === 'object'
      ? latestJob.rows[0].payload
      : job.payload) as Record<string, any> | undefined;
    if (payload?.postAdmissionSettle !== true || payload?.postAdmissionSettled === true) {
      return false;
    }
    isPostAdmissionSettlement = true;
    // Also persist gate3CrawlCompleted when a concurrent admission upgrade
    // attached postAdmissionSettle while this retry was PROCESSING.
    if (payload?.gate3CrawlCompleted !== true) {
      const mark = await db.query(
        `UPDATE jobs SET payload = payload || '{"gate3CrawlCompleted":true}'::jsonb, updated_at = now() WHERE id = $1 AND status = 'PROCESSING' AND COALESCE(reopen_generation, 0) = $2 AND COALESCE(payload->>'postAdmissionSettle','') = 'true' AND COALESCE(payload->>'postAdmissionSettled','') <> 'true'`,
        [job.id, job.reopen_generation ?? 0],
      );
      if (mark.rowCount && job.payload && typeof job.payload === 'object') {
        (job.payload as Record<string, unknown>).gate3CrawlCompleted = true;
      }
    }
    const effectiveRawDetails = rawDetails
      ?? (rawDetailsFromCommunityRetryPayload(finalChannel, payload) as DiscoveredChannelRaw | undefined);
    const description = typeof effectiveRawDetails?.description === 'string' ? effectiveRawDetails.description : '';
    const videoTitles = Array.isArray(effectiveRawDetails?.videoTitles) ? effectiveRawDetails.videoTitles : [];
    const source = (String(payload?.source || finalChannel.discovery_source || 'automated_query')) as DiscoverySource;
    const candidate: DiscoveredChannelRaw = effectiveRawDetails || {
      channelId: finalChannel.channel_id,
      channelName: finalChannel.channel_name,
      youtubeUrl: finalChannel.youtube_url,
      description,
      videoTitles,
    };

    const qualityResult = calculateCreatorQualityScore(finalChannel, videoTitles, description);
    await updateChannelQuality(finalChannel.channel_id, qualityResult.score, qualityResult.breakdown);
    const durableChannel = (await getChannelById(finalChannel.channel_id)) || {
      ...finalChannel,
      quality_score: qualityResult.score,
      quality_breakdown: qualityResult.breakdown,
    };

    let extractionValues: Map<string, string>;
    try {
      const extractionSettings = await db.query(
        `SELECT setting_key,setting_value FROM app_settings WHERE setting_key = ANY($1)`,
        [['country_discovery_loop_enabled', 'native_vocabulary_extraction_enabled', 'native_evidence_promotion_v2_enabled']],
      );
      extractionValues = new Map<string, string>((extractionSettings.rows || []).map(
        (row: Record<string, unknown>) => [String(row.setting_key), String(row.setting_value)],
      ));
    } catch (error) {
      // Throw (tagged below as POST_ADMISSION_SETTLE_FAILED) so callers retry
      // ONLY settlement instead of completing unsettled or re-running Gate 3.
      console.warn('[CommunityGate3] CDL extraction settings read failed; deferring settlement marker:', error);
      throw error;
    }
    const extractionFlag = (key: string): boolean => (extractionValues.get(key) ?? 'false') === 'true';
    const extraction = resolveNativeExtractionEligibility({
      cdlEnabled: extractionFlag('country_discovery_loop_enabled'),
      nativeExtractionFlagEnabled: extractionFlag('native_vocabulary_extraction_enabled'),
      promotionV2Enabled: extractionFlag('native_evidence_promotion_v2_enabled'),
      qualityScore: qualityResult.score,
      source,
      countryStatus: durableChannel.country_status,
      countryInScope: resolveScopeEligibility(durableChannel.country) === 'IN_SCOPE',
      tradingStatus: durableChannel.trading_status,
    });

    if (extraction.termHarvestEnabled) {
      await enqueueTermHarvest({
        channelId: durableChannel.channel_id,
        text: [description, ...videoTitles].filter(Boolean).join('\n'),
        lineage: 'AUTONOMOUS',
      });
    }
    if (extraction.nativeEligible) {
      await invokeChannelVocabularyExtraction(
        durableChannel,
        candidate,
        selectExplicitTerminologyLanguageContext(candidate),
        undefined,
        {
          promotionEligible: extraction.promotionEligible,
          persistLegacyTerm: extraction.persistLegacyTerm,
          queryRunId: typeof payload?.queryRunId === 'string' ? payload.queryRunId : candidate.queryRunId,
          queryPageNumber: typeof payload?.queryPageNumber === 'number' ? payload.queryPageNumber : candidate.queryPageNumber,
        },
      );
    }

    // Propagate marker-write failures instead of swallowing them so retries do
    // not silently report settlement complete when persistence failed.
    await db.query(
      `UPDATE jobs SET payload = (payload - 'postAdmissionSettleFailed' - 'postAdmissionSettleFailedAt') || '{"postAdmissionSettled":true}'::jsonb, updated_at = now() WHERE id = $1`,
      [job.id],
    );
    return true;
  } catch (error) {
    if (isPostAdmissionSettlement) {
      const tagged = error instanceof Error ? error : new Error(String(error));
      (tagged as Error & { code?: string }).code = 'POST_ADMISSION_SETTLE_FAILED';
      throw tagged;
    }
    throw error;
  }
}

/**
 * Operator-triggered bounded relationship-canary run. Validates the cohort
 * payload (bounds enforced) and enqueues exactly one durable job, idempotent
 * per cohort per UTC day. preventReopen:true (existing queue control) means a
 * repeat request never resets a COMPLETED/FAILED run back to PENDING: daily
 * idempotency without reopen loops. The worker re-checks enabled/kill-switch
 * at execution time, so disabling the canary stops even queued runs.
 */
export async function enqueueRelationshipCanaryRun(
  input: unknown,
  deps?: { enqueueJob?: typeof enqueueJob; checkCountryAllowed?: (country: string) => Promise<void> },
): Promise<{ jobId: string; cohortId: string }> {
  const { validateRelationshipCanaryPayload, RELATIONSHIP_CANARY_JOB_TYPE } = await import('./relationshipCanary');
  const payload = validateRelationshipCanaryPayload(input);
  // Enqueue-time exclusion boundary (same gate as search/enrichment jobs):
  // excluded targets never enter the canary queue.
  const checkAllowed = deps?.checkCountryAllowed || (async (country: string) => { await assertCountryAllowed(country, 'relationship-canary:enqueue'); });
  await checkAllowed(payload.targetCountry);
  const day = new Date().toISOString().slice(0, 10);
  const enqueue = deps?.enqueueJob || enqueueJob;
  const job = await enqueue(
    RELATIONSHIP_CANARY_JOB_TYPE,
    { ...payload },
    { idempotencyKey: `relationship-canary:${payload.cohortId}:${day}`, priority: 5, maxAttempts: 2, preventReopen: true },
  );
  return { jobId: job.id, cohortId: payload.cohortId };
}

/**
 * Dispatcher body for RELATIONSHIP_CANARY_EXPANSION jobs, extracted so the
 * production wiring (run worker → persist summary → attempt-bound complete,
 * in that order) is directly regression-testable without a database. Default
 * dependencies are the live pipeline; overrides are test seams only.
 */
export async function handleRelationshipCanaryExpansionJob(
  job: { id: string; attempts?: number; payload?: unknown },
  deps?: {
    runCanary?: (job: { id: string; payload?: unknown }) => Promise<import('./relationshipCanary').RelationshipCanarySummary>;
    persistSummary?: (jobId: string, summary: import('./relationshipCanary').RelationshipCanarySummary, attemptNumber?: number) => Promise<void>;
    completeAttempt?: (input: { jobId: string; attemptNumber: number; workerId: string }) => Promise<{ completed: boolean }>;
  },
  claim?: { workerId: string; attemptNumber: number },
): Promise<{ completed: boolean }> {
  const { processRelationshipCanaryJob, persistRelationshipCanarySummary, completeRelationshipCanaryAttempt } = await import('./relationshipCanary');
  // Forward the claim so the worker's ownership fence is live on the default
  // path too — otherwise fencing would only exist when tests inject it.
  const runDefault = (j: { id: string; payload?: unknown }) =>
    processRelationshipCanaryJob({ id: j.id, payload: j.payload }, processDiscoveredChannel, claim ? { claim } : undefined);
  const summary = await (deps?.runCanary || runDefault)(job);
  // Persist BEFORE completing: the attempt row must carry the observable
  // summary (including pre-dispatch provider failures) rather than closing
  // as COMPLETED with empty logs. Bound to this claim's attempt number.
  if (deps?.persistSummary) {
    await deps.persistSummary(job.id, summary, job.attempts);
  } else {
    const db = await getDb();
    await persistRelationshipCanarySummary(
      (text: string, values?: unknown[]) => db.query(text, values),
      job.id,
      summary,
      job.attempts,
    );
  }
  // Attempt-bound completion: a stale worker whose job was recovered and
  // re-claimed must not complete the newer retry. When this run has no claim
  // identity (defensive fallback only), no conditional completion is possible.
  if (deps?.completeAttempt) {
    return deps.completeAttempt({ jobId: job.id, attemptNumber: claim?.attemptNumber ?? job.attempts ?? 0, workerId: claim?.workerId ?? '' });
  }
  if (!claim) {
    const db = await getDb();
    await completeJob(job.id);
    return { completed: true };
  }
  const db = await getDb();
  // One dedicated client for the whole completion transaction: BEGIN/COMMIT
  // must not split across pooled connections (the helper acquires/releases).
  const result = await completeRelationshipCanaryAttempt(() => db.connect(), {
    jobId: job.id,
    attemptNumber: claim.attemptNumber,
    workerId: claim.workerId,
  });
  if (!result.completed) {
    console.warn(`[Queue Manager] Stale relationship-canary worker lost ownership of ${job.id}; leaving the active retry untouched.`);
  }
  return result;
}
/**
 * FOUND_REQUIRED_GAP scheduler decision (v2): the discovered-invite
 * validation branch must not swallow an outstanding retryable required
 * gap. Invite A stays retained/displayed through the validation projection
 * below; returning true schedules B's bounded recovery into the same durable
 * per-channel job (idempotent merge). Validation retry behavior is untouched:
 * this only *adds* the acquisition directive alongside it. Pure and
 * unit-tested; the only caller is the discovered-invite branch.
 */
/**
 * Final NOT_FOUND projection after all steps (extracted for direct runtime
 * testing): no admitted/discovered invite and no FAILED/PARTIAL acquisition
 * status. Projects absence state exactly as before, then schedules bounded
 * recovery when a FOUND+required-gap directive is outstanding (Ashish path:
 * invites retained but unadmitted, required gap unresolved). The enqueue
 * transport defaults to the durable scheduler and is injectable in tests;
 * validation, choke, status, and retry-policy semantics are untouched.
 */
/**
 * Pending-discovery-work detector for the final NOT_FOUND projection (E7).
 * The projection may only complete a channel when no discovery obligation
 * remains outstanding; otherwise it would strand the work. Pure over
 * channel + inspection state (no DB): the durable retry job is preserved by
 * never clearing scan attempts on a pending projection. Four keep-pending
 * signals:
 *  - a stored locator whose validation never reached a terminal verdict;
 *  - a FOUND+required-gap directive (invites retained, gap unresolved);
 *  - a community retry directive (required or optional surface failure);
 *  - a mandatory community-surface observation that is retryable.
 *
 * The retryable-observation check intentionally reuses the shared
 * isCommunityRetryableObservation boundary. A raw `required && retryable`
 * check would treat YouTube About / recent-video-description upstream
 * failures as Discord work, converting a completed negative into FAILED and
 * scheduling a fabricated capacity retry.
 */
export function detectPendingDiscoveryWork(
  channel: Pick<ChannelRecord,'discord_candidate_locator'|'discord_validation_status'|'discord_discovery_status'>,
  inspection: {
    acquisitionOutcomes?: Array<{ surface?: unknown; outcome?: unknown; retryable?: unknown; required?: unknown; failureClass?: unknown }>;
    retrySuppressedUrls?: unknown;
    retryDirective?: unknown;
  } | null | undefined,
): { pending: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const locator = typeof channel.discord_candidate_locator === 'string' ? channel.discord_candidate_locator.trim() : '';
  const validationStatus = String(channel.discord_validation_status || '');
  // A stored locator owns pending work only while validation is genuinely
  // unfinished. FAILED_OPERATIONAL is a terminal operational verdict; treating
  // it as unfinished would reopen an exhausted retry forever.
  const locatorUnvalidated = !!locator && (
    validationStatus === 'RETRY_PENDING' ||
    validationStatus === 'NOT_STARTED'
  );
  if (locatorUnvalidated) reasons.push('locator-unvalidated');
  if (shouldScheduleFoundGapAcquisitionRetry(inspection)) reasons.push('found-gap-retry');
  const directive = inspection?.retryDirective;
  if (directive && typeof directive === 'object') {
    const retryReason = String((directive as { retryReason?: unknown }).retryReason || '');
    if (retryReason === COMMUNITY_RETRY_REASON.COMMUNITY_REQUIRED_ACQUISITION_FAILURE) {
      reasons.push('community-retry-directive');
    }
  }
  const outcomes = Array.isArray(inspection?.acquisitionOutcomes) ? inspection.acquisitionOutcomes : [];
  const suppressed = Array.isArray(inspection?.retrySuppressedUrls) ? inspection.retrySuppressedUrls.map(String) : undefined;
  if (hasRetryableCommunityAcquisitionFailure(outcomes as Parameters<typeof hasRetryableCommunityAcquisitionFailure>[0], suppressed)) {
    reasons.push('required-retryable-observation');
  }
  return { pending: reasons.length > 0, reasons };
}

/** Maximum locator-only pending projections before the stored locator is
 * treated as operationally exhausted. Bound is the durable retry job's own
 * 5-attempt ceiling: a stale locator can no longer re-arm itself forever when
 * a fresh inspection keeps finding no replacement candidate. */
export const LOCATOR_PENDING_PROJECTION_LIMIT = 5;

export async function projectNotFoundAfterInspection(
  channel: ChannelRecord,
  inspection: {
    acquisitionOutcomes?: Array<{ outcome?: unknown; retryable?: unknown; failureClass?: unknown }>;
    retryDirective?: CommunityRetryDirective;
    nextClickOffsets?: Record<string, number>;
  } | null | undefined,
  admittedInspection: Parameters<typeof reconcileDiscordDiscoveryFromInspection>[1],
  scheduleRetry: boolean,
  enqueue: (channelId: string, directive?: CommunityRetryDirective) => Promise<boolean | void> = enqueueCommunityAcquisitionRetry,
): Promise<void> {
      // Pending-work guard (E7): never project COMPLETED/attempts=0 onto a
      // channel that still owns discovery work — a stored unvalidated locator,
      // a FOUND+required-gap directive, or a retryable community observation.
      // Project operational failure + RETRY_PENDING instead and preserve the
      // durable job: any directive merges idempotently into the existing
      // per-channel retry job.
      //
      // Locator-only pending work is bounded by the channel's durable scan
      // attempts. Without this bound a stored locator whose site never yields
      // it again re-arms RETRY_PENDING on every pass (and the idempotent
      // enqueue resets job attempts after terminal states), so the channel
      // never reaches a verdict. After the same 5-attempt ceiling as the retry
      // job, the locator becomes terminal FAILED_OPERATIONAL and the normal
      // absence projection runs. Other pending reasons keep their established
      // unbounded-preservation semantics because they own real acquisition work.
      const pendingWork=detectPendingDiscoveryWork(channel,inspection);
      const locatorOnly=pendingWork.reasons.length===1&&pendingWork.reasons[0]==='locator-unvalidated';
      const locatorExhausted=locatorOnly&&Math.max(0,Number(channel.scan_attempts)||0)>=LOCATOR_PENDING_PROJECTION_LIMIT;
      const alreadyValidatedSuccess=hasEstablishedValidatedDiscordSelection(channel);
      // Exhaustion belongs to the stored locator's unfinished retry work, not
      // to the serving selection. It must become terminal even when an
      // established serving selection exists: leaving RETRY_PENDING/NOT_STARTED
      // in place lets the later scan_attempts reset recreate
      // `locator-unvalidated` pending work, so the channel would re-arm the
      // same retry cycle forever. The established Discord projection
      // (status/invite/discovery) stays protected by the
      // `alreadyValidatedSuccess` guards below.
      if(locatorExhausted){
        channel.discord_validation_status='FAILED_OPERATIONAL';
      }else if(locatorOnly){
        channel.scan_attempts=Math.max(0,Number(channel.scan_attempts)||0)+1;
      }
      if(pendingWork.pending&&!locatorExhausted){
        if(!alreadyValidatedSuccess){
          channel.discord_status='UNCERTAIN';
          channel.discord_liveness_status=channel.discord_candidate_locator?(channel.discord_liveness_status||'UNCERTAIN'):'NOT_CHECKED';
          channel.discord_resolution_status=channel.discord_resolution_status||'RESOLVED';
          channel.discord_validation_status='RETRY_PENDING';
          channel.discord_discovery_status=channel.discord_candidate_locator?'DISCOVERED_VALIDATION_FAILED':(channel.discord_discovery_status||'NOT_DISCOVERED');
        }
        channel.scan_status=alreadyValidatedSuccess?'COMPLETED':'FAILED';
        reconcileDiscordDiscoveryFromInspection(channel,admittedInspection,{validationProjected:false});
        // Pending work must always own a durable job. A locator/NOT_STARTED
        // or required-retryable observation may not have produced an
        // inspection directive, so fall back to a bounded retry directive
        // rather than leaving pending state with no worker to consume it.
        // The fallback is NOT attempt-free and is not labeled a capacity
        // deferral: real inspection work already ran and must consume one
        // durable attempt (only proven capacity/browser no-start keeps
        // attempt-free semantics).
        const pendingDirective:CommunityRetryDirective|undefined=inspection?.retryDirective||
          (scheduleRetry?{
            attemptFree:false,
            code:COMMUNITY_ACQUISITION_REQUIRED,
            reason:`Pending discovery work: ${pendingWork.reasons.join(', ')}`,
            retryReason:COMMUNITY_RETRY_REASON.COMMUNITY_REQUIRED_ACQUISITION_FAILURE,
          }:undefined);
        if(scheduleRetry&&pendingDirective)await enqueue(channel.channel_id,inspection?.nextClickOffsets&&Object.keys(inspection.nextClickOffsets).length?{...pendingDirective,clickOffsets:inspection.nextClickOffsets}:pendingDirective);
        channel.last_checked=new Date().toISOString();
        return;
      }
      // Nothing Found After All Steps
      if(!alreadyValidatedSuccess){
        channel.discord_status = channel.discord_candidate_locator?'UNCERTAIN':'NOT_FOUND';
        if(!channel.discord_candidate_locator){channel.discord_resolution_status='NOT_ATTEMPTED';channel.discord_liveness_status='NOT_CHECKED';channel.discord_relevance_status='NOT_CHECKED';channel.discord_validation_status='COMPLETED';}
        // Only a complete inspection with no prior established discovery may
        // project absence. An established VALIDATED candidate must not be
        // downgraded merely because this later inspection retained no invite.
        if(!channel.discord_candidate_locator)channel.discord_discovery_status='NOT_DISCOVERED';
        else channel.discord_discovery_status='DISCOVERED_VALIDATION_FAILED';
      }
      channel.scan_status = 'COMPLETED';
      channel.scan_attempts = 0;
      reconcileDiscordDiscoveryFromInspection(channel,admittedInspection,{validationProjected:false});
      // FOUND_REQUIRED_GAP with no admitted invite: the validation branch and
      // the FAILED/PARTIAL branch both skipped, so an outstanding retryable
      // required gap would be silently lost here. Schedule its bounded
      // recovery into the same durable per-channel job instead. Status,
      // choke admission, and validation behavior above are untouched.
      if(scheduleRetry&&shouldScheduleFoundGapAcquisitionRetry(inspection))await enqueue(channel.channel_id,inspection.retryDirective);
      channel.last_checked = new Date().toISOString();
}
export function shouldScheduleFoundGapAcquisitionRetry(inspection:{
  acquisitionOutcomes?:Array<{outcome?:unknown;retryable?:unknown;failureClass?:unknown}>;
  retryDirective?:unknown;
}|null|undefined):boolean{
  if(!inspection||typeof inspection!=='object')return false;
  if(!inspection.retryDirective||typeof inspection.retryDirective!=='object')return false;
  const outcomes=Array.isArray(inspection.acquisitionOutcomes)?inspection.acquisitionOutcomes:[];
  return outcomes.some(item=>item&&typeof item==='object'
    &&(item as {outcome?:unknown}).outcome==='FOUND'
    &&(item as {retryable?:unknown}).retryable===true
    &&FOUND_GAP_RETRYABLE_FAILURE_CLASSES.has(String((item as {failureClass?:unknown}).failureClass||'')));
}

/**
 * Suppressed-retry job completion (v2): when no active retry directive
 * exists precisely because deterministic-tail suppression took retry
 * ownership away, the current retry job must complete normally instead of
 * re-entering the same work through the generic unresolved-failure path.
 * True only with a non-empty suppression list and a failed scan state;
 * browser-capacity attempt-free deferral (which throws before this check)
 * and all other paths are untouched. Pure and unit-tested.
 */
export function shouldCompleteSuppressedRetryJob(inspection:{
  retryDirective?:unknown;
  retrySuppressedUrls?:unknown;
}|null|undefined|void,scanStatus:unknown):boolean{
  if(!inspection||typeof inspection!=='object')return false;
  if(inspection.retryDirective)return false;
  const suppressed=(inspection as {retrySuppressedUrls?:unknown}).retrySuppressedUrls;
  if(!Array.isArray(suppressed)||!suppressed.length)return false;
  return scanStatus==='FAILED'||scanStatus==='FAILED_PERMANENT';
}

export async function enqueueCommunityAcquisitionRetry(channelId:string,directive?:CommunityRetryDirective,source:'INSPECTION'|'RECOVERY'|'LEGACY'='INSPECTION',clientOverride?:{query:(sql:string,params?:unknown[])=>Promise<{rows:unknown[];rowCount:number}>}):Promise<boolean>{
  // A recovery sweep may have selected this channel before a concurrent
  // classification ruled it out of scope. Re-check at the enqueue boundary so
  // an OUT_OF_SCOPE terminal closure cannot be reopened by that stale sweep.
  if(source==='RECOVERY'){
    const runner:{query:(sql:string,params?:unknown[])=>Promise<{rows:any[]}>}=clientOverride||await getDb();
    const scope=await runner.query(`SELECT scope_eligibility FROM channels WHERE channel_id=$1`,[channelId]);
    if(String(scope.rows?.[0]?.scope_eligibility||'').trim().toUpperCase()==='OUT_OF_SCOPE')return false;
  }
  const metadata=buildCommunityRetryJobMetadata({
    code:directive?.code||COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE,
    retryReason:directive?.retryReason||'COMMUNITY_REQUIRED_ACQUISITION_FAILURE',
    retrySource:source,
    clickOffsets:directive?.clickOffsets
  });
  // Saturation deferrals scheduled from a fresh inspection never pass through
  // the retry-worker deferral branch; count them at the durable enqueue point.
  if(String(directive?.reason||'').includes('RENDERED_FALLBACK_SATURATED'))bumpCommunitySaturationDeferral();
  const job=await enqueueJob('RETRY_COMMUNITY_ACQUISITION',{channelId,...metadata},{idempotencyKey:communityAcquisitionRetryKey(channelId),priority:COMMUNITY_ACQUISITION_RETRY_PRIORITY,maxAttempts:5,runAfter:directive?.retryAt?new Date(directive.retryAt).toISOString():undefined,clientOverride});
  // A capped reopen leaves the durable owner terminal. Callers that project a
  // channel state (recovery sweeps) must not treat this as a runnable enqueue.
  if(job.reopen_blocked)return false;
  // Preserve a pending job's original ownership and retry window while merging
  // the latest attributable reason into its durable payload. Per-seed click
  // progress is monotonic, and the merge must read the CURRENT row inside this
  // statement: a retry worker can advance the PROCESSING job between
  // enqueueJob's RETURNING and this update, and writing back the earlier copy
  // would rewind its newer offsets. A fresh scan has no previous offset map,
  // so its lower first-page offsets must never replace a retry's higher
  // progress. When this enqueue carries offsets, keep the greater stored or
  // incoming offset for each seed while still merging the rest of the
  // incoming metadata (retry code/reason/source); otherwise leave the
  // existing offset map untouched.
  const runner:{query:(sql:string,params?:unknown[])=>Promise<unknown>} = clientOverride||await getDb();
  await runner.query(
    `UPDATE jobs SET payload=CASE
       WHEN jsonb_typeof($2::jsonb->'clickOffsets')='object'
         THEN ((payload || ($2::jsonb - 'clickOffsets')) - 'clickOffsets') || jsonb_build_object(
           'clickOffsets',
           COALESCE((
             SELECT jsonb_object_agg(keys.key, GREATEST(
               CASE WHEN jsonb_typeof(payload->'clickOffsets')='object'
                      AND jsonb_typeof(payload->'clickOffsets'->keys.key)='number'
                    THEN (payload->'clickOffsets'->keys.key #>> '{}')::numeric ELSE 0 END,
               CASE WHEN jsonb_typeof($2::jsonb->'clickOffsets'->keys.key)='number'
                    THEN ($2::jsonb->'clickOffsets'->keys.key #>> '{}')::numeric ELSE 0 END
             ))
             FROM (
               SELECT jsonb_object_keys(
                 CASE WHEN jsonb_typeof(payload->'clickOffsets')='object'
                      THEN payload->'clickOffsets' ELSE '{}'::jsonb END
               ) AS key
               UNION
               SELECT jsonb_object_keys($2::jsonb->'clickOffsets') AS key
             ) keys
             WHERE (jsonb_typeof(payload->'clickOffsets')='object'
                    AND jsonb_typeof(payload->'clickOffsets'->keys.key)='number')
                OR jsonb_typeof($2::jsonb->'clickOffsets'->keys.key)='number'
           ), '{}'::jsonb)
         )
       ELSE payload || $2::jsonb END,
       updated_at=now()
     WHERE id=$1 AND status IN('PENDING','PROCESSING')`,
    [job.id,JSON.stringify(metadata)]
  );
  return true;
}

export function operationalEnrichmentRecoveryKey(channelId:string):string{return `operational-enrichment-recovery:${channelId}`;}
/**
 * Pure payload constructor for operational enrichment recovery. The nullable
 * channel.country passes through verbatim as targetCountry (unknown country
 * is legitimate and the exclusion gate resolves it as allowed); no default
 * country is ever invented here. Extracted so the mapping is unit-testable
 * without a database; the enqueue path itself is unchanged.
 */
export function buildOperationalEnrichmentRecoveryPayload(channel:Pick<ChannelRecord,'channel_id'|'channel_name'|'youtube_url'|'country'|'discovery_source'|'subscriber_count'|'channel_thumbnail_url'>,reasonCodes:string[]){
  return {channelId:channel.channel_id,targetCountry:channel.country,source:(channel.discovery_source||'recovery') as DiscoverySource,enrichmentStage:1,evidenceAction:'CHANNEL_RECENT_METADATA',candidate:{channelId:channel.channel_id,channelName:channel.channel_name,youtubeUrl:channel.youtube_url,locationTag:channel.country,description:'',videoTitles:[],channelLinks:[],subscriberCount:channel.subscriber_count,channelThumbnailUrl:channel.channel_thumbnail_url,enrichmentStage:0},recoveryReasonCodes:reasonCodes};
}
export async function enqueueOperationalEnrichmentRecoveryJob(channel:ChannelRecord,reasonCodes:string[],clientOverride?:any,runAfter?:string):Promise<boolean>{
  const job=await enqueueJob('ENRICH_CHANNEL',buildOperationalEnrichmentRecoveryPayload(channel,reasonCodes),{idempotencyKey:operationalEnrichmentRecoveryKey(channel.channel_id),priority:OPERATIONAL_ENRICHMENT_RECOVERY_PRIORITY,maxAttempts:4,clientOverride,...(runAfter?{runAfter}:{})});
  if(job.reopen_blocked)return false;
  await (clientOverride||await getDb()).query(`UPDATE jobs SET first_transient_failure_at=NULL WHERE id=$1 AND status='PENDING'`,[job.id]);
  return true;
}

/**
 * Re-tests stored channels in the database against the updated Hard Exclusion Engine.
 * Removes / marks previously accepted excluded-country channels as REJECTED.
 *
 * Memory-bounded: the audit streams narrow batches instead of loading every
 * stored channel. Country revalidation covers non-REJECTED channels (this
 * loop never un-REJECTs, so re-stamping already-REJECTED rows is idempotent
 * churn); a second pass preserves the previous Discord invite cleanup for
 * already-REJECTED rows. The full row loads only for channels that actually
 * need a write (via getChannelById + upsertChannel, identical semantics to
 * the previous full-table loop). Each batch is released before the next is
 * fetched, so at most one 200-row batch of narrow rows plus one full row is
 * ever retained.
 */
const EXCLUSION_AUDIT_BATCH_SIZE = 200;

export type ExclusionAuditScope = 'audit' | 'rejected-cleanup';
export interface ExclusionAuditCursor {
  cursorSeen: string | null;
  cursorId: string;
}
export interface ExclusionAuditBatchRow {
  channel_id: string;
  channel_name: string;
  country: string | null;
  discord_status: string;
  discord_invite: string | null;
  scan_status: string;
  cursor_seen: string;
  /** Retention evidence for A1. Optional so older test doubles and narrow
   * callers remain valid; production always selects these columns. */
  discord_liveness_status?: string | null;
  discord_validation_status?: string | null;
  discord_discovery_status?: string | null;
  discord_relevance_status?: string | null;
}
export interface ExclusionAuditDb {
  query: (sql: string, params: any[]) => Promise<{ rows: ExclusionAuditBatchRow[]; rowCount: number | null }>;
}

/**
 * One keyset batch of audit candidates. The cursor is PostgreSQL-rendered
 * text (`first_seen::text`) passed back unchanged — never through JavaScript
 * Date, which drops microsecond precision and could skip rows at a batch
 * boundary. `channel_id` breaks ties for equal timestamps.
 */
export async function fetchExclusionAuditBatch(
  db: ExclusionAuditDb,
  cursor: ExclusionAuditCursor,
  limit: number,
  scope: ExclusionAuditScope = 'audit'
): Promise<{ rows: ExclusionAuditBatchRow[]; nextCursor: ExclusionAuditCursor | null }> {
  const statusPredicate = scope === 'rejected-cleanup'
    ? `country_status = 'REJECTED' AND discord_status IN ('DEAD','NON_TRADING','UNCERTAIN') AND discord_invite IS NOT NULL`
    : `country_status IS DISTINCT FROM 'REJECTED'`;
  const res = await db.query(
    `SELECT channel_id, channel_name, country, discord_status, discord_invite, scan_status, discord_liveness_status, discord_validation_status, discord_discovery_status, discord_relevance_status, first_seen::text AS cursor_seen FROM channels WHERE ${statusPredicate} AND ($1::timestamptz IS NULL OR (first_seen, channel_id) < ($1::timestamptz, $2::text)) ORDER BY first_seen DESC, channel_id DESC LIMIT $3`,
    [cursor.cursorSeen, cursor.cursorId, limit]
  );
  const rows = res.rows;
  if (!rows.length) return { rows, nextCursor: null };
  const last = rows[rows.length - 1];
  return { rows, nextCursor: { cursorSeen: last.cursor_seen, cursorId: last.channel_id } };
}

export type ExclusionAuditRowAction = 'reject-write' | 'invite-cleanup' | 'none';
/**
 * Per-row audit decision, mirroring the previous full-table loop branches:
 * a REJECTED validation writes only for not-yet-rejected rows (re-stamping
 * already-REJECTED rows is dropped as idempotent churn), otherwise the
 * Discord persistence rule applies to every row including already-REJECTED
 * ones. A channel explicitly withheld for human review (`NEEDS_REVIEW`) is
 * the one exception: the review-only projection intentionally stores the
 * retained invite on an UNCERTAIN row as review evidence, so the audit must
 * not clear it before the review decision has been made. Rejected-cleanup
 * still enforces the persistence rule, and a resolved review leaves
 * NEEDS_REVIEW so the normal cleanup resumes.
 */
export function decideExclusionAuditRowAction(input: {
  alreadyRejected: boolean;
  validationStatus: string;
  discordStatus: unknown;
  discordInvite: unknown;
  scanStatus?: unknown;
  discordLivenessStatus?: unknown;
  discordValidationStatus?: unknown;
  discordDiscoveryStatus?: unknown;
  discordRelevanceStatus?: unknown;
}): ExclusionAuditRowAction {
  // The status branch runs first so a fresh REJECTED write is never blocked by
  // a stale invite, matching the pre-batching if/else-if order. Already-
  // REJECTED rows are never re-stamped (idempotent churn), but the Discord
  // persistence rule still applies to them: an invite on a
  // DEAD/NON_TRADING/UNCERTAIN channel is cleared.
  if (input.validationStatus === 'REJECTED' && !input.alreadyRejected) return 'reject-write';
  // A channel explicitly withheld for human review keeps its invite until the
  // review resolves, for every cleanup-eligible status. This is the documented
  // review-only retention behavior and is independent of A1 last-known-good
  // retention: a review-pending DEAD/NON_TRADING row is still review evidence,
  // while rejected-cleanup remains terminal and still enforces hygiene.
  if (
    !input.alreadyRejected &&
    input.scanStatus === 'NEEDS_REVIEW' &&
    input.discordInvite !== null &&
    (input.discordStatus === 'DEAD' ||
      input.discordStatus === 'NON_TRADING' ||
      input.discordStatus === 'UNCERTAIN')
  ) {
    return 'none';
  }
  if (
    (input.discordStatus === 'DEAD' || input.discordStatus === 'NON_TRADING') &&
    input.discordInvite !== null
  ) {
    return 'invite-cleanup';
  }
  if (input.discordStatus === 'UNCERTAIN' && input.discordInvite !== null) {
    // A1 last-known-good retention: a retained serving invite may carry the
    // mutable top-level status UNCERTAIN (for example after a later status
    // reset). Its completed/live/validated evidence makes it intentionally
    // retained, not stale. Definitive DEAD/NON_TRADING rows above still clear,
    // and rejected-cleanup still enforces terminal invite hygiene.
    if (!input.alreadyRejected && hasRetainedLastKnownGoodDiscordInvite({
      discord_status: input.discordStatus,
      discord_invite: input.discordInvite,
      discord_liveness_status: input.discordLivenessStatus,
      discord_validation_status: input.discordValidationStatus,
      discord_discovery_status: input.discordDiscoveryStatus,
      discord_relevance_status: input.discordRelevanceStatus,
    })) return 'none';
    return 'invite-cleanup';
  }
  return 'none';
}

export async function auditExistingChannelsWithExclusionEngine(): Promise<{ total: number; rejected: number }> {
  try {
    const db = await getDb();
    let total = 0;
    let rejectedCount = 0;
    let cleanedInvites = 0;
    for (const scope of ['audit', 'rejected-cleanup'] as const) {
      const alreadyRejected = scope === 'rejected-cleanup';
      let cursor: ExclusionAuditCursor = { cursorSeen: null, cursorId: '' };
      for (;;) {
        const { rows, nextCursor } = await fetchExclusionAuditBatch(db, cursor, EXCLUSION_AUDIT_BATCH_SIZE, scope);
        if (!rows.length) break;
        for (const candidate of rows) {
          // Preserve the pre-batching `total` contract: channels whose country
          // is re-tested. The rejected-cleanup scope performs no validation, so
          // it must not inflate the re-tested count.
          if (!alreadyRejected) total++;
          // Country revalidation applies only to the audit scope: the
          // rejected-cleanup scope never re-judges country status (the row is
          // already REJECTED and the audit never un-REJECTs), so validation
          // there would be dead work. Cleanup is decided from the persistence
          // rule alone and is therefore independent of validation outcome.
          // Provenance boundary (see country revalidation above): the bulk audit
          // has no stored bio text available, and trail prose quotes country names
          // from prior validation/ acquisition logs. Feeding it as the Bio would
          // manufacture P2 evidence and terminally REJECT clean channels, so the
          // audit may only use the creator-level channelName. Unproven → untouched.
          const valRes = alreadyRejected
            ? null
            : await validateChannelCountry(
                {
                  channelName: candidate.channel_name,
                  description: '',
                  videoTitles: [candidate.channel_name],
                  externalLinks: candidate.discord_invite ? [candidate.discord_invite] : []
                },
                null
              );

          const action = decideExclusionAuditRowAction({
            alreadyRejected,
            validationStatus: valRes?.status ?? '',
            discordStatus: candidate.discord_status,
            discordInvite: candidate.discord_invite,
            scanStatus: candidate.scan_status,
            discordLivenessStatus: candidate.discord_liveness_status,
            discordValidationStatus: candidate.discord_validation_status,
            discordDiscoveryStatus: candidate.discord_discovery_status,
            discordRelevanceStatus: candidate.discord_relevance_status
          });
          if (action === 'reject-write') {
            if (!valRes) continue; // unreachable: only non-rejected rows can write a rejection
            rejectedCount++;
            const channel = await getChannelById(candidate.channel_id);
            if (!channel) continue;
            channel.country_status = 'REJECTED';
            channel.confidence_score = valRes.score;
            channel.scan_status = 'COMPLETED';
            // Project the newly detected creator country (never retain a stale
            // attribution the fresh validation overturned). scope_eligibility
            // follows from the final country inside upsertChannel; a missing
            // detection keeps the prior country rather than nulling truth.
            if (valRes.detectedCreatorCountry) {
              channel.country = valRes.detectedCreatorCountry;
            }

            const countryStep: InspectionStep = {
              step: 'COUNTRY_VALIDATION',
              title: `Database Country Exclusion Audit (${channel.country})`,
              status: 'REJECTED',
              details: valRes.decisionLogs,
              timestamp: new Date().toISOString()
            };

            const otherSteps = (channel.inspection_trail || []).filter(s => s.step !== 'COUNTRY_VALIDATION');
            channel.inspection_trail = [countryStep, ...otherSteps];

            await upsertChannel(channel);
          } else if (action === 'invite-cleanup') {
            // Enforce persistence rule: never store invite URLs for DEAD, NON_TRADING, or UNCERTAIN channels
            const channel = await getChannelById(candidate.channel_id);
            if (!channel) continue;
            channel.discord_invite = null;
            // This is an intentional cleanup decision, not a stale snapshot:
            // bypass the last-known-good upsert guard while still applying the
            // normal persistence rule.
            await upsertChannel(channel, { allowDiscordClear: true });
            cleanedInvites++;
          }
        }

        if (!nextCursor || rows.length < EXCLUSION_AUDIT_BATCH_SIZE) break;
        cursor = nextCursor;
      }
    }

    console.log(`[Database Audit] Re-tested ${total} stored channels: ${rejectedCount} excluded channels marked REJECTED; cleared ${cleanedInvites} stale invites under the Discord persistence rule.`);
    return { total, rejected: rejectedCount };
  } catch (err) {
    console.error('Error during database channel exclusion audit:', err);
    return { total: 0, rejected: 0 };
  }
}

export type ManualRecheckErrorClass = 'TIMEOUT' | 'CANCELLED' | 'RATE_LIMIT' | 'TRANSIENT' | 'PERMANENT_INPUT' | 'CREDENTIALS_EXHAUSTED';

export interface ManualRecheckResult {
  success: boolean;
  message: string;
  channel?: ChannelRecord;
  debugLog?: any;
  code?: string;
  retryable?: boolean;
    errorClass?: ManualRecheckErrorClass;
  retryAt?: number;
  retryAfterMs?: number;
  /** Probe allocation refusals remain policy waits through the worker bridge. */
  probeQuotaExceeded?: boolean;
  probeQuotaDisabled?: boolean;
  probeQuotaUnavailable?: boolean;
  languageContext?: ExplicitTerminologyLanguageContext;
}
const OFFICIAL_RECHECK_UNITS_PER_PROVIDER = 101;
const MANUAL_RECHECK_ERROR_CLASSES = new Set<ManualRecheckErrorClass>([
  'TIMEOUT', 'CANCELLED', 'RATE_LIMIT', 'TRANSIENT', 'PERMANENT_INPUT', 'CREDENTIALS_EXHAUSTED'
]);
const MANUAL_RECHECK_TRANSIENT_CLASSES = new Set<ManualRecheckErrorClass>([
  'TIMEOUT', 'CANCELLED', 'RATE_LIMIT', 'TRANSIENT', 'CREDENTIALS_EXHAUSTED'
]);


export async function reserveOfficialRecheckQuota(operationType: string, operationId: string): Promise<boolean> {
  const dailyBudget = getDailyYouTubeQuotaBudget();
  const allocationPercent = Math.max(1, Math.min(100, Number(await getAppSetting('discovery_enrichment_quota_percent', '10')) || 10));
  const maximumProviderAttempts = Math.max(1, getYouTubeKeyPool().length);
  const reservedUnits = OFFICIAL_RECHECK_UNITS_PER_PROVIDER * maximumProviderAttempts;
  return tryReserveQuota({
    operationType,
    operationId,
    allocation: 'ENRICHMENT',
    units: reservedUnits,
    dailyBudget,
    allocationPercent
  });
}

/** executeProviderCall wraps quota refusals as a provider error, so the probe
 * policy marker must be recovered from the cause chain before classification. */
function probeQuotaControlInChain(error: any, depth = 0): any {
  if (!error || typeof error !== 'object' || depth > 4) return null;
  if (isProbeQuotaControlError(error)) return error;
  return probeQuotaControlInChain(error.cause, depth + 1);
}

export function classifyManualRecheckAcquisitionFailure(error: any): {
  errorClass?: ManualRecheckErrorClass;
  retryable: boolean;
  code: string;
  retryAt?: number;
  retryAfterMs?: number;
  probeQuotaExceeded?: boolean;
  probeQuotaDisabled?: boolean;
  probeQuotaUnavailable?: boolean;
} {
  const message = String(error?.message || error || '');
  const rawErrorClass = String(error?.errorClass || '').toUpperCase() as ManualRecheckErrorClass;
  const code = String(error?.code || error?.cause?.code || 'MANUAL_RESCAN_UPSTREAM_FAILURE');
  const status = Number(error?.status || error?.statusCode || error?.response?.status);
  const retryAt = Number(error?.retryAt);
  const retryAfterMs = Number(error?.retryAfterMs);
  const probeControl = probeQuotaControlInChain(error);

  // Probe allocation refusals are policy/capacity waits, not ordinary provider
  // failures. Preserve the marker and reset time so maintenance recovery can
  // defer attempt-free until capacity returns instead of aging out as FAILED.
  if (probeControl) {
    const probeRetryAt = Number(probeControl.retryAt);
    return {
      errorClass: MANUAL_RECHECK_ERROR_CLASSES.has(rawErrorClass) ? rawErrorClass : undefined,
      retryable: true,
      code: String(probeControl.code || code),
      retryAt: Number.isFinite(probeRetryAt) ? probeRetryAt : (Number.isFinite(retryAt) ? retryAt : undefined),
      retryAfterMs: Number.isFinite(retryAfterMs) ? retryAfterMs : undefined,
      probeQuotaExceeded: probeControl.probeQuotaExceeded === true,
      probeQuotaDisabled: probeControl.probeQuotaDisabled === true,
      probeQuotaUnavailable: probeControl.probeQuotaUnavailable === true || probeControl.code === 'PROBE_QUOTA_UNAVAILABLE'
    };
  }

  // Pool-wide key-cap admission is a capacity wait, not a provider failure.
  // Preserve its code and retry horizon through manual rechecks so the job
  // defers attempt-free instead of aging into a terminal failure.
  if (String(error?.code || error?.cause?.code || '') === 'YOUTUBE_KEY_POOL_CAPACITY_EXHAUSTED') {
    return {
      errorClass: 'TRANSIENT',
      retryable: true,
      code,
      retryAt: Number.isFinite(retryAt) ? retryAt : undefined,
      retryAfterMs: Number.isFinite(retryAfterMs) ? retryAfterMs : undefined,
    };
  }

  // Attempt-free infrastructure retries are deliberately opt-in. The
  // upstream error itself must already carry a recognized transient
  // class and explicitly say it is retryable. Status codes, messages,
  // cooldown codes, and network-looking strings must never manufacture
  // transient semantics for migration-091 recovery.
  if (MANUAL_RECHECK_ERROR_CLASSES.has(rawErrorClass)) {
    return {
      errorClass: rawErrorClass,
      retryable: error?.retryable === true && MANUAL_RECHECK_TRANSIENT_CLASSES.has(rawErrorClass),
      code,
      retryAt: Number.isFinite(retryAt) ? retryAt : undefined,
      retryAfterMs: Number.isFinite(retryAfterMs) ? retryAfterMs : undefined
    };
  }

  // Untyped permanent/not-found outcomes may still be identified for
  // diagnostics, but they never receive attempt-free retry semantics.
  if (status === 404 || /channel ['"][^'"]+['"] was not found|channel not found|does not exist|deleted channel/i.test(message)) {
    return { errorClass: 'PERMANENT_INPUT', retryable: false, code };
  }
  if ([400, 422].includes(status)) {
    return { errorClass: 'PERMANENT_INPUT', retryable: false, code };
  }

  // Every other untyped failure consumes the bounded normal attempt.
  return {
    retryable: false,
    code,
    retryAt: Number.isFinite(retryAt) ? retryAt : undefined,
    retryAfterMs: Number.isFinite(retryAfterMs) ? retryAfterMs : undefined
  };
}

/**
 * Triggers a manual re-scan for a specific channel.
 * Runs 4-step inspection synchronously with force live YouTube scraping.
 * Does NOT schedule any automatic future rechecks.
 */
/**
 * Restore the pre-recheck confirmed decision when an audited manual recheck
 * fails operationally after its reopen committed. The update is conditional on
 * the row still being non-terminal so a genuine new rejection/non-trading
 * verdict is never overwritten.
 */
async function restoreConfirmedDecisionAfterFailedRecheck(
  channelId: string,
  snapshot: ChannelRecord,
  reason: string,
): Promise<ChannelRecord | null> {
  const client = await (await getDb()).connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.force_review_rescan='on'`);
    const result = await client.query(
      `UPDATE channels
          SET trading_status='TRADING_CONFIRMED',
              trading_confidence_score=$2,
              trading_category=$3,
              trading_relevance_breakdown=$4,
              scan_status=CASE WHEN scan_status IN ('NEEDS_REVIEW','FAILED','FAILED_PERMANENT','PENDING') THEN 'ENRICHMENT_PENDING' ELSE scan_status END,
              last_checked=now(),
              updated_at=now(),
              inspection_trail=COALESCE(inspection_trail,'[]'::jsonb)||$5::jsonb
        WHERE channel_id=$1
          AND trading_status IN ('UNCERTAIN','ENRICHMENT_PENDING','FAILED','FAILED_PERMANENT','PENDING')
        RETURNING channel_id`,
      [
        channelId,
        Math.max(0, Math.min(100, Number(snapshot.trading_confidence_score) || 0)),
        snapshot.trading_category || 'General Trading',
        JSON.stringify(snapshot.trading_relevance_breakdown || {}),
        JSON.stringify([{
          step: 'BIO',
          title: 'Confirmed decision restored after incomplete recheck',
          status: 'PRESERVED',
          details: reason.slice(0, 500),
          timestamp: new Date().toISOString(),
        }]),
      ],
    );
    await client.query('COMMIT');
    if (!result.rowCount) return null;
    // Post-commit: the restore is durable. Read/enqueue failures from here
    // must not be reported as restore failures — log them distinctly and
    // still return the restored row when readable.
    let restored: Awaited<ReturnType<typeof getChannelById>> = null;
    try {
      restored = await getChannelById(channelId);
    } catch (error) {
      console.warn(`[Manual Recheck] confirmed restore committed but post-commit read failed for ${channelId}; recovery sweep will rediscover:`, error instanceof Error ? error.message : error);
      return null;
    }
    // The restore just parked this confirmed channel in ENRICHMENT_PENDING;
    // enqueue its enrichment pass directly instead of leaving it for the
    // orphan-recovery sweep to rediscover later. The enqueue is deferred
    // briefly so a synchronous degraded-path inspection running on this
    // channel right now cannot race the enrichment worker's writes.
    if (restored?.scan_status === 'ENRICHMENT_PENDING') {
      const accepted = await enqueueOperationalEnrichmentRecoveryJob(restored, ['CONFIRMED_RESTORE_ENRICHMENT'], undefined, new Date(Date.now() + 5 * 60_000).toISOString())
        .then(value => (value ? true : false))
        .catch(error => {
          console.warn(`[Manual Recheck] confirmed-restore enrichment enqueue failed for ${channelId}; recovery sweep will retry:`, error instanceof Error ? error.message : error);
          return undefined;
        });
      if (accepted === false) {
        console.warn(`[Manual Recheck] confirmed-restore enrichment enqueue not accepted (duplicate job or reopen-blocked for ${channelId}); no duplicate enqueued.`);
      } else if (accepted === true) {
        // Ledger the restore enqueue for auditability. Distinct prefix on
        // purpose: restore enqueues are operator-triggered (small volume)
        // and are excluded from the sweep's 300/day cap and cycle counts,
        // which key on 'operational-enrichment:%' cycle events.
        await client.query(
          `INSERT INTO operational_enrichment_recovery_events(event_key,channel_id,job_id,prior_scan_status,reason_codes,policy_version)
           VALUES($1,$2,$3,'RESTORED_CONFIRMED',$4,'classification-resolution-recovery-v1') ON CONFLICT(event_key) DO NOTHING`,
          [`operational-enrichment-restore:${channelId}:${Date.now()}`, channelId, 'none', JSON.stringify(['CONFIRMED_RESTORE_ENRICHMENT'])],
        ).catch(error => console.warn(`[Manual Recheck] confirmed-restore ledger write failed for ${channelId}:`, error instanceof Error ? error.message : error));
      }
    }
    return restored;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.warn(`[Manual Recheck] Failed to restore confirmed decision for ${channelId}:`, error instanceof Error ? error.message : error);
    return null;
  } finally {
    client.release();
  }
}

export async function triggerManualRecheck(
  channelId: string,
  enableDebug?: boolean,
  quotaAlreadyReserved = false,
  attribution?: { lane?: AcquisitionLane; jobType?: string; jobId?: string },
): Promise<ManualRecheckResult> {
  const channel = await getChannelById(channelId);
  if (!channel) {
    return { success: false, message: 'Channel not found in database.', code: 'MANUAL_RESCAN_CHANNEL_NOT_FOUND', retryable: false, errorClass: 'PERMANENT_INPUT' };
  }

  if (channel.scan_status === 'FAILED_PERMANENT') {
    const trigger = shouldReactivateCommunityRecovery(channel, undefined, true);
    if (trigger.reactivate) {
      const reactivated = reactivateCommunityRecovery(channel, trigger.reasonCodes);
      await upsertChannel(reactivated);
      Object.assign(channel, reactivated);
    }
  }

  if (channel.trading_status === 'HUMAN_REJECTED') {
    return { success: false, message: 'Human-rejected channels require the authenticated, audited force-rescan review action.', code: 'MANUAL_RESCAN_POLICY_INELIGIBLE', retryable: false, channel };
  }

  const exclusion = await getCountryExclusion(channel.country);
  if (exclusion) {
    console.warn(JSON.stringify({ event: 'excluded_country_blocked', country: exclusion.country, reason: exclusion.reason, context: 'manual_recheck', channelId, timestamp: new Date().toISOString() }));
    return { success: false, message: `Manual re-scan blocked because ${exclusion.country} is excluded: ${exclusion.reason}`, code: 'MANUAL_RESCAN_POLICY_INELIGIBLE', retryable: false, channel };
  }

  // A stored known-low audience count must not spend recheck quota: the
  // low-audience gate would skip this channel before any enrichment work.
  if (evaluateLowAudienceGate(channel.subscriber_count).shouldSkipDeepEnrichment) {
    return { success: false, message: `Manual re-scan skipped: ${channel.subscriber_count} subscribers is below the 30-subscriber budget gate.`, code: 'MANUAL_RESCAN_LOW_AUDIENCE_SKIP', retryable: false, channel };
  }

  const quotaOperationId = `manual-recheck:${channelId}:${randomUUID()}`;
  let ownsQuotaReservation = false;
  let providerAttempted = false;

  if (!quotaAlreadyReserved) {
    const quotaReserved = await reserveOfficialRecheckQuota('MANUAL_RECHECK', quotaOperationId);
    if (!quotaReserved) {
      return {
        success: false,
        message: 'Manual re-scan is temporarily unavailable because the official YouTube enrichment quota allocation is exhausted.',
        code: 'QUOTA_ALLOCATION_EXHAUSTED',
        retryable: true,
        errorClass: 'RATE_LIMIT',
        channel
      };
    }
    ownsQuotaReservation = true;
  }

  try {
    const fallback: DiscoveredChannelRaw = {
      channelId: channel.channel_id,
      channelName: channel.channel_name,
      youtubeUrl: channel.youtube_url,
      description: channel.channel_name,
      videoTitles: [channel.channel_name],
      channelLinks: channel.discord_invite ? [channel.discord_invite] : [],
      channelThumbnailUrl: channel.channel_thumbnail_url
    };

    let freshCandidate: DiscoveredChannelRaw;
    try {
      providerAttempted = true;
      // Manual recheck runs outside a queue job, so it must establish the
      // persisted provenance itself. A probe-ingested channel is sticky PROBE;
      // fetching as NORMAL here would spend ordinary quota (and could be
      // refused when the ordinary path is fenced).
      freshCandidate = await runWithOfficialYouTubeQuotaOrigin(
        channel.quota_origin === 'PROBE' ? 'PROBE' : 'NORMAL',
        `manualRecheck:${channelId}`,
        () => fetchYouTubeChannelEnrichment(channelId, fallback, 1),
      );
    } catch (error: any) {
      const detail = error instanceof Error ? error.message : String(error);
      const failure = classifyManualRecheckAcquisitionFailure(error);
      const probeControl = failure.probeQuotaExceeded === true
        || failure.probeQuotaDisabled === true
        || failure.probeQuotaUnavailable === true;
      const capacityControl = failure.code === 'YOUTUBE_KEY_POOL_CAPACITY_EXHAUSTED';
      console.warn(`[Manual Recheck] Fresh YouTube creator acquisition failed for ${channelId}; preserving prior trading classification: ${detail}`);
      return {
        success: false,
        message: `Manual re-scan could not acquire fresh YouTube creator evidence. Existing trading classification was preserved. ${detail}`,
        code: probeControl || capacityControl ? failure.code : 'MANUAL_RESCAN_UPSTREAM_FAILURE',
        retryable: failure.retryable,
        errorClass: failure.errorClass,
        retryAt: failure.retryAt,
        retryAfterMs: failure.retryAfterMs,
        probeQuotaExceeded: failure.probeQuotaExceeded === true,
        probeQuotaDisabled: failure.probeQuotaDisabled === true,
        probeQuotaUnavailable: failure.probeQuotaUnavailable === true,
        channel
      };
    }

    freshCandidate.enrichmentStage = Math.max(1, freshCandidate.enrichmentStage || 0);
    freshCandidate.matchedDocument = { type: 'MANUAL', locator: `recheck:${channelId}` };

    // The YouTube fetch can take a long time. Re-read immediately before
    // choosing the preservation path so an audited review that committed
    // during the fetch is never overwritten by this worker's stale snapshot.
    const currentChannel = await getChannelById(channelId);
    if (!currentChannel) {
      return { success: false, message: 'Channel no longer exists.', code: 'MANUAL_RESCAN_CHANNEL_NOT_FOUND', retryable: false, errorClass: 'PERMANENT_INPUT', channel };
    }
    Object.assign(channel, currentChannel);
    if (String(channel.trading_status) === 'HUMAN_REJECTED') {
      return { success: false, message: 'Human-rejected channels require the authenticated, audited force-rescan review action.', code: 'MANUAL_RESCAN_POLICY_INELIGIBLE', retryable: false, channel };
    }

    // A confirmed trading decision may refresh country/community evidence, but
    // automatic work must never re-litigate it. Only a direct operator manual
    // recheck (no job attribution) is the audited correction lane; it first
    // reopens the row in a transaction that explicitly sets the review escape.
    // POST_APPROVAL_ENRICH and maintenance jobs stay community-only.
    let confirmedCorrectionSnapshot: ChannelRecord | null = null;
    if (channel.trading_status === 'TRADING_CONFIRMED') {
      const explicitOperatorCorrection = !attribution?.jobType;
      if (!explicitOperatorCorrection) {
        console.log(`[Manual Recheck] Preserving confirmed trading classification for ${channel.channel_name} while refreshing community evidence.`);
        try {
          await inspectAndValidateChannel(channel, freshCandidate, true, enableDebug, false, undefined, {
            lane: attribution?.lane || 'MANUAL',
            jobType: attribution?.jobType || 'MANUAL_RECHECK',
            ...(attribution?.jobId ? { jobId: attribution.jobId } : {}),
            slicePass: 1,
          });
          const refreshed = await getChannelById(channelId) || channel;
          // inspectAndValidateChannel catches operational failures and persists
          // FAILED/PENDING instead of throwing. Report that as an incomplete
          // refresh so the owning job retries or the operator sees the failure.
          if (refreshed.scan_status === 'FAILED'
            || refreshed.scan_status === 'FAILED_PERMANENT'
            || refreshed.scan_status === 'PENDING') {
            return {
              success: false,
              message: `Confirmed trading classification preserved for ${channel.channel_name}, but fresh Discord/community inspection did not complete (${refreshed.scan_status}).`,
              code: 'MANUAL_RESCAN_COMMUNITY_INCOMPLETE',
              retryable: true,
              errorClass: 'TRANSIENT',
              channel: refreshed
            };
          }
          return {
            success: true,
            message: `Confirmed trading classification preserved for ${channel.channel_name}; fresh Discord/community inspection completed.`,
            channel: refreshed,
            languageContext: selectExplicitTerminologyLanguageContext(freshCandidate)
          };
        } catch (error: any) {
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(`[Manual Recheck] Community-only refresh failed for confirmed creator ${channelId}; preserving TRADING_CONFIRMED: ${detail}`);
          return {
            success: false,
            message: `Confirmed trading classification preserved for ${channel.channel_name}, but fresh Discord/community inspection failed operationally. ${detail}`,
            code: 'MANUAL_RESCAN_COMMUNITY_INCOMPLETE',
            retryable: true,
            errorClass: 'TRANSIENT',
            channel: await getChannelById(channelId) || channel
          };
        }
      }

      // Explicit operator correction: audited, transaction-local reopen. The
      // subsequent pipeline pass starts from UNCERTAIN, so ordinary
      // preservation does not immediately short-circuit the requested recheck.
      confirmedCorrectionSnapshot = { ...channel };
      const resetClient = await (await getDb()).connect();
      let resetApplied = false;
      try {
        await resetClient.query('BEGIN');
        await resetClient.query(`SET LOCAL app.force_review_rescan='on'`);
        const reset = await resetClient.query(
          `UPDATE channels
              SET trading_status='UNCERTAIN',
                  scan_status='ENRICHMENT_PENDING',
                  last_checked=now(),
                  updated_at=now(),
                  inspection_trail=COALESCE(inspection_trail,'[]'::jsonb)||$2::jsonb
            WHERE channel_id=$1 AND trading_status='TRADING_CONFIRMED'`,
          [channelId, JSON.stringify([{
            step: 'BIO',
            title: 'Audited confirmed reclassification',
            status: 'OVERRIDDEN',
            details: 'Operator requested a full manual recheck of a TRADING_CONFIRMED creator.',
            timestamp: new Date().toISOString(),
          }])],
        );
        if (reset.rowCount) {
          await resetClient.query('COMMIT');
          resetApplied = true;
        } else {
          await resetClient.query('ROLLBACK');
        }
      } catch (error) {
        await resetClient.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        resetClient.release();
      }
      if (!resetApplied) {
        return {
          success: false,
          message: `The trading decision for ${channel.channel_name} changed while the recheck was being prepared. Refresh and retry.`,
          code: 'MANUAL_RESCAN_STATUS_CHANGED',
          retryable: false,
          channel: await getChannelById(channelId) || channel
        };
      }
      channel.trading_status = 'UNCERTAIN';
      channel.scan_status = 'ENRICHMENT_PENDING';
    }

    console.log(`[Manual Reclassification Started] Channel: ${channel.channel_name} (${channel.channel_id})`);

    try {
      const outcome = await processChannelThroughPipeline(freshCandidate, channel.country, 'recheck', true, true, {
        lane: attribution?.lane || 'MANUAL',
        jobType: attribution?.jobType || 'MANUAL_RECHECK',
        ...(attribution?.jobId ? { jobId: attribution.jobId } : {}),
      });
      const updatedChannel = outcome.channelRecord || await getChannelById(channelId) || undefined;
      console.log(`[Manual Reclassification Completed] Channel: ${channel.channel_name}, Trading Status: ${updatedChannel?.trading_status || outcome.tradingStatus}, Score: ${updatedChannel?.trading_confidence_score ?? 'unknown'}, Discord Status: ${updatedChannel?.discord_status || outcome.discordStatus}`);
      return {
        success: true,
        message: `Manual re-scan completed for ${channel.channel_name}. Trading classification and downstream inspection were refreshed from current evidence.`,
        channel: updatedChannel,
        languageContext: selectExplicitTerminologyLanguageContext(freshCandidate)
      };
    } catch (error: any) {
      const detail = error instanceof Error ? error.message : String(error);
      const preserved = await getChannelById(channelId) || channel;
      if (confirmedCorrectionSnapshot) {
        const restored = await restoreConfirmedDecisionAfterFailedRecheck(channelId, confirmedCorrectionSnapshot, detail);
        if (restored) Object.assign(preserved, restored);
      }
      const code = String(error?.code || 'MANUAL_RESCAN_OPERATIONAL_FAILURE');
      const rawErrorClass = String(error?.errorClass || '').toUpperCase() as ManualRecheckErrorClass;
      const typedTransient = MANUAL_RECHECK_TRANSIENT_CLASSES.has(rawErrorClass) && error?.retryable === true;
      console.warn(`[Manual Recheck] Reclassification failed operationally for ${channelId}; preserving prior decision where no complete classification was produced: ${detail}`);

      if (canContinueCommunityInspectionAfterDegradedManualClassification({
        existingTradingStatus: preserved.trading_status,
        errorCode: code
      }) && !evaluateLowAudienceGate(preserved.subscriber_count).shouldSkipDeepEnrichment) {
        console.warn(`[Manual Recheck] Gemini classification coverage is degraded for already-confirmed trading creator ${channelId}; preserving TRADING_CONFIRMED and continuing fresh community inspection.`);
        try {
          preserved.trading_status = 'TRADING_CONFIRMED';
          await inspectAndValidateChannel(preserved, freshCandidate, true, enableDebug, false, undefined, {
            lane: attribution?.lane || 'MANUAL',
            jobType: attribution?.jobType || 'MANUAL_RECHECK',
            ...(attribution?.jobId ? { jobId: attribution.jobId } : {}),
            slicePass: 1,
          });
          const communityRefreshed = await getChannelById(channelId) || preserved;
          const communityIncomplete = communityRefreshed.scan_status === 'FAILED' || communityRefreshed.scan_status === 'FAILED_PERMANENT';
          if (communityIncomplete) {
            return {
              success: false,
              message: `Manual re-scan preserved the existing trading classification because semantic provider coverage was degraded, but the fresh Discord/community inspection did not complete reliably.`,
              code: 'MANUAL_RESCAN_COMMUNITY_INCOMPLETE',
              retryable: true,
              errorClass: 'TRANSIENT',
              channel: communityRefreshed
            };
          }
          return {
            success: true,
            message: `Manual re-scan preserved the existing TRADING_CONFIRMED classification while semantic provider coverage was degraded, and refreshed Discord/community inspection from current evidence.`,
            channel: communityRefreshed
          };
        } catch (communityError: any) {
          const communityDetail = communityError instanceof Error ? communityError.message : String(communityError);
          console.warn(`[Manual Recheck] Community-only continuation failed for ${channelId}: ${communityDetail}`);
          return {
            success: false,
            message: `Manual re-scan preserved the existing trading classification because semantic provider coverage was degraded, but fresh Discord/community inspection failed operationally. ${communityDetail}`,
            code: 'MANUAL_RESCAN_COMMUNITY_INCOMPLETE',
            retryable: true,
            errorClass: 'TRANSIENT',
            channel: await getChannelById(channelId) || preserved
          };
        }
      }

      return {
        success: false,
        message: `Manual re-scan could not complete a reliable trading reclassification. Existing classification was preserved where the classifier had incomplete provider coverage. ${detail}`,
        code,
        retryable: typedTransient,
        errorClass: MANUAL_RECHECK_ERROR_CLASSES.has(rawErrorClass) ? rawErrorClass : undefined,
        retryAt: Number.isFinite(Number(error?.retryAt)) ? Number(error.retryAt) : undefined,
        retryAfterMs: Number.isFinite(Number(error?.retryAfterMs)) ? Number(error.retryAfterMs) : undefined,
        channel: preserved
      };
    }
  } finally {
    if (ownsQuotaReservation) {
      await finishQuotaReservation('MANUAL_RECHECK', quotaOperationId, providerAttempted)
        .catch(error => console.error(`[Manual Recheck] Failed to finalize quota reservation ${quotaOperationId}:`, error));
    }
  }
}

export interface SearchExecutionResult {
  statusFlow: string[];
  summary: {
    query: string;
    country: string;
    returnedFromYouTube: number;
    extracted: number;
    newChannels: number;
    duplicatesUpdated: number;
    acceptedCountry: number;
    rejectedCountry: number;
    insertedOrUpdatedInDb: number;
  };
  logs: string[];
  channels: ChannelRecord[];
}

/**
 * Synchronous Full Manual Search Execution Engine.
 * Traces and logs full execution status flow:
 * QUEUED -> SEARCHING -> PROCESSING CHANNELS -> VALIDATING COUNTRY -> INSPECTING -> COMPLETED
 */
function manualVariants(query: string, vocab?: Awaited<ReturnType<typeof getCountryVocabularies>>[number]): string[] {
  return [...new Set([query, vocab?.native_trading_terminology?.[0] ? `${query} ${vocab.native_trading_terminology[0]}` : '', vocab?.common_content_format_names?.[0] ? `${query} ${vocab.common_content_format_names[0]}` : ''].filter(Boolean))];
}

async function executeManualSearchPage(sessionId: string, pageNumber: number, pageToken: string | null, variantIndex = 0, jobId?: string): Promise<any> {
  const session = await getManualSearchSession(sessionId);
  if (!session || session.status !== 'RUNNING') return session;
  // A completed observation is the idempotency boundary for retried queue jobs.
  if (session.pagesProcessed >= pageNumber) return session;
  const maxPages = Math.max(1, Number(await getAppSetting('manual_search_max_pages', '8')));
  const maxCreators = Math.max(1, Number(await getAppSetting('manual_search_max_unique_creators', '150')));
  const minNovelty = Math.max(0, Number(await getAppSetting('manual_search_min_new_channel_ratio', '0.20')));
  const maxDuplicate = Math.min(1, Number(await getAppSetting('manual_search_max_duplicate_ratio', '0.80')));
  const maxLowYield = Math.max(1, Number(await getAppSetting('manual_search_max_low_yield_pages', '2')));
  const dailyBudget = getDailyYouTubeQuotaBudget();
  const quotaPercent = Number(await getAppSetting('manual_search_quota_percent', process.env.DISCOVERY_MANUAL_QUOTA_PERCENT || '20'));
  const operationId = `${sessionId}:${pageNumber}`;
  const queryVariant = session.generatedQueryVariants[variantIndex] || session.originalQuery;
  const reserved = await tryReserveQuota({ operationType: 'MANUAL_SEARCH_PAGE', operationId, allocation: 'MANUAL', units: 100, dailyBudget, allocationPercent: quotaPercent });
  if (!reserved) throw new QuotaAllocationExhaustedError('MANUAL');
  try {
    const vocabs = await getCountryVocabularies();
    const vocab = vocabs.find(v => v.country.toLowerCase() === session.country.toLowerCase());
    const page = await searchYouTubeChannelPage(queryVariant, session.country, vocab, session.retrievalLane, pageToken,'RELEVANCE',async additionalUnits=>{
      const toppedUp=await topUpQuotaReservation({
        operationType:'MANUAL_SEARCH_PAGE',operationId,allocation:'MANUAL',
        additionalUnits,dailyBudget,allocationPercent:quotaPercent
      });
      if(!toppedUp)throw new QuotaAllocationExhaustedError('MANUAL');
    },'manual');
    await finishQuotaReservation('MANUAL_SEARCH_PAGE', operationId, true);
    const rawIds = page.channels.map(c => c.channelId);
    const unique = [...new Map(page.channels.map(c => [c.channelId, c])).values()];
    const uniqueIds = unique.map(c => c.channelId);
    const knownIds: string[] = [];
    const acceptedIds: string[] = [];
    const confirmedIds: string[] = [];
    const qualityConfirmedIds: string[] = [];
    const qualityScores: number[] = [];
    const communityIds: string[] = [];
    const deferredIds = new Set<string>();
    let countryAccepted = 0;
    for (const [index,raw] of unique.entries()) {
      const nomination=await recordNomination({channelId:raw.channelId,sourceType:'manual_search',sourceActionId:sessionId,query:queryVariant,
        queryGenerationMode:'OPERATOR_DIRECTED',country:session.country,retrievalLane:session.retrievalLane,pageNumber,resultRank:index+1,
        matchedDocument:raw.matchedDocument||{type:'MANUAL'},rawObservation:{channelName:raw.channelName,youtubeUrl:raw.youtubeUrl,sessionId,variantIndex}},'INVESTIGATION_QUEUED');
      raw.nominationId=nomination.id||undefined;
      const outcome = await processDiscoveredChannelContained(raw, session.country, 'manual_search', {
        jobId,
        lane: 'MANUAL',
        jobType: 'MANUAL_SEARCH_PAGE',
      });
      if (!outcome) { deferredIds.add(raw.channelId); continue; }
      if (outcome.wasKnown) knownIds.push(outcome.channelId);
      if (outcome.persisted && outcome.countryStatus !== 'REJECTED') acceptedIds.push(outcome.channelId);
      if (outcome.countryStatus !== 'REJECTED') countryAccepted++;
      if (outcome.tradingStatus === 'TRADING_CONFIRMED') {
        confirmedIds.push(outcome.channelId);
        const score = outcome.channelRecord?.quality_score || 0;
        qualityScores.push(score);
        if (score >= 55) qualityConfirmedIds.push(outcome.channelId);
        if (outcome.discordStatus === 'ACTIVE' || outcome.discordStatus === 'ACTIVE_LOW_VOLUME') communityIds.push(outcome.channelId);
      }
    }
    const manualMetrics = manualSearchContinuationMetrics({
      rawIds,
      uniqueIds,
      deferredIds: [...deferredIds],
      previousIds: session.uniqueChannelIds,
      countryAccepted,
      confirmedCount: confirmedIds.length,
      communityCount: communityIds.length,
    });
    const projectedUnique = new Set([...session.uniqueChannelIds, ...manualMetrics.evaluatedUniqueIds]).size;
    const hasNextVariant = variantIndex + 1 < session.generatedQueryVariants.length;
    const decision = evaluateContinuation({pageNumber,maxPages,hasNextPage:!!page.nextPageToken||hasNextVariant,distinctCreators:manualMetrics.distinctCreators,cumulativeDistinctCreators:projectedUnique,maxDistinctCreators:maxCreators,newCreators:manualMetrics.novelIds.length,confirmedCreators:confirmedIds.length,qualityConfirmedCreators:qualityConfirmedIds.length,countryPrecision:manualMetrics.countryPrecision,duplicateRatio:manualMetrics.duplicateRatio,consecutiveLowYieldPages:session.consecutiveLowYieldPages,maxConsecutiveLowYieldPages:maxLowYield,deferredOnly:manualMetrics.deferredOnly});
    const stopReason = decision.shouldContinue ? null : decision.primaryReason;
    const updated = await recordManualSearchPage(sessionId, { pageNumber, queryVariant, lane: session.retrievalLane, inputPageToken: pageToken, nextPageToken: page.nextPageToken, rawResultCount:page.rawResultCount, rawIds, uniqueIds, evaluatedIds:manualMetrics.evaluatedUniqueIds, knownIds, acceptedIds, confirmedIds, qualityConfirmedIds, averageQualityScore:qualityScores.length?qualityScores.reduce((a,b)=>a+b,0)/qualityScores.length:0, countryPrecision:manualMetrics.countryPrecision,communityDiversity:manualMetrics.communityDiversity,noveltyRatio:manualMetrics.noveltyRatio, duplicateRatio:manualMetrics.duplicateRatio, quotaUnits: 100, quotaEfficiency: qualityConfirmedIds.length / 100, creatorYield: confirmedIds.length, lowYield:decision.lowYield,marginalUtility:decision.marginalUtility,shouldContinue:decision.shouldContinue,primaryReason:decision.primaryReason,reasonCodes:decision.reasonCodes,maxPages, stopReason });
    if (!stopReason) {
      const nextVariantIndex = page.nextPageToken ? variantIndex : variantIndex + 1;
      await enqueueJob('MANUAL_SEARCH_PAGE', { sessionId, pageNumber: pageNumber + 1, pageToken: page.nextPageToken, variantIndex: nextVariantIndex }, { priority: 200, maxAttempts: 3, idempotencyKey: `manual-page:${sessionId}:${pageNumber + 1}` });
    }
    return updated;
  } catch (error) { await finishQuotaReservation('MANUAL_SEARCH_PAGE', operationId, false); throw error; }
}

/** Starts a durable session and atomically queues its first page. */
export async function executeFullManualSearch(userQuery: string, countryName: string, traceId?:string): Promise<any> {
  await assertCountryAllowed(countryName, 'manual_search_session');
  const vocabs = await getCountryVocabularies();
  const vocab = vocabs.find(v => v.country.toLowerCase() === countryName.toLowerCase());
  await recordExecutionStage('JOB_CREATION','REACHED',{type:'MANUAL_SEARCH_PAGE'},traceId);
  const session = await createManualSearchSession({ id: randomUUID(), query: userQuery, country: countryName, variants: manualVariants(userQuery, vocab), lane: 'VIDEO', traceId });
  await recordExecutionStage('QUEUE_PERSISTENCE','REACHED',{sessionId:session.id,type:'MANUAL_SEARCH_PAGE'},traceId);
  return { session, traceId, message: 'Manual discovery is queued; page 1 and all continuation pages will run in the high-priority durable queue.' };
}

export { SEARCH_WORKER_CONCURRENCY_DEFAULT, ENRICHMENT_WORKER_CONCURRENCY_DEFAULT, resolveSearchWorkerCount, resolveEnrichmentWorkerCount } from './classificationDecoupling';

function startWorkerPool(type: 'SEARCH_YOUTUBE' | 'ENRICH_CHANNEL' | 'VERIFY_CHANNEL_ADMISSION' | 'CLASSIFY_DISCOVERED_CHANNEL' | 'PROCESS_DISCOVERED_CHANNEL' | 'MANUAL_SEARCH_PAGE', concurrency: number, extraClaimableTypes: ClaimableSearchJobType[] = [], workerPrefix?: string): void {
  // A zero lane is an intentional "no workers" decision (for example the
  // ENRICH-only lane of a one-worker pool). Do not let the legacy clamp turn
  // it into an extra worker beyond the operator's configured total. A NaN
  // count still reaches the legacy single-worker fallback below.
  if (concurrency <= 0) return;
  const safeConcurrency = Math.min(20, Math.max(1, Math.floor(concurrency) || 1));
  for (let index = 0; index < safeConcurrency; index++) {
    const workerId = `${(workerPrefix || type).toLowerCase()}_${process.pid}_${index}`;
    const tick = async () => {
      if (discoveryWorkersStopped) return;
      try {
        await processNextSearchJob([type, ...extraClaimableTypes], workerId);
      } catch (error) {
        console.error(`[Queue Worker:${workerId}] Worker tick failed:`, error);
      } finally {
        const timer = setTimeout(tick, 1000);
        timer.unref?.();
      }
    };
    void tick();
  }
}

export interface EnrichmentWorkerLane {
  concurrency: number;
  extraClaimableTypes: ClaimableSearchJobType[];
  workerPrefix: string;
}

/**
 * Pure lane plan for startup. Admission and classification never share a lane
 * once the pool is large enough for three lanes; both dedicated lanes retain
 * ENRICH as their base fallback so an empty own-queue does not idle them.
 */
export function enrichmentWorkerLanes(split: ReturnType<typeof resolveEnrichmentWorkerSplit>): EnrichmentWorkerLane[] {
  const lanes: EnrichmentWorkerLane[] = [];
  if (split.sharedWorkers > 0) {
    lanes.push({
      concurrency: split.sharedWorkers,
      extraClaimableTypes: [CLASSIFICATION_JOB_TYPE, ADMISSION_VERIFICATION_JOB_TYPE, 'PROCESS_DISCOVERED_CHANNEL'],
      workerPrefix: 'enrich_channel_shared',
    });
  }
  if (split.admissionWorkers > 0) {
    lanes.push({
      concurrency: split.admissionWorkers,
      extraClaimableTypes: [ADMISSION_VERIFICATION_JOB_TYPE],
      workerPrefix: 'enrich_channel_admission',
    });
  }
  if (split.classificationWorkers > 0) {
    lanes.push({
      concurrency: split.classificationWorkers,
      extraClaimableTypes: [CLASSIFICATION_JOB_TYPE, 'PROCESS_DISCOVERED_CHANNEL'],
      workerPrefix: 'enrich_channel_classification',
    });
  }
  if (split.enrichmentOnlyWorkers > 0) {
    lanes.push({
      concurrency: split.enrichmentOnlyWorkers,
      extraClaimableTypes: [],
      workerPrefix: 'enrich_channel_backlog',
    });
  }
  return lanes;
}

type EnrichmentWorkerLauncher = (
  type: 'ENRICH_CHANNEL' | 'VERIFY_CHANNEL_ADMISSION' | 'CLASSIFY_DISCOVERED_CHANNEL' | 'PROCESS_DISCOVERED_CHANNEL',
  concurrency: number,
  extraClaimableTypes: ClaimableSearchJobType[],
  workerPrefix?: string,
) => void;

/** Start exactly the lanes in the plan. Injected in tests to observe startup. */
export function startEnrichmentWorkerLanes(
  split: ReturnType<typeof resolveEnrichmentWorkerSplit>,
  start: EnrichmentWorkerLauncher = startWorkerPool,
): void {
  for (const lane of enrichmentWorkerLanes(split)) {
    start('ENRICH_CHANNEL', lane.concurrency, lane.extraClaimableTypes, lane.workerPrefix);
  }
}

export interface DedicatedDiscoveryWorkerLane {
  type: 'ENRICH_CHANNEL' | 'VERIFY_CHANNEL_ADMISSION' | 'CLASSIFY_DISCOVERED_CHANNEL' | 'PROCESS_DISCOVERED_CHANNEL';
  concurrency: number;
  extraClaimableTypes: ClaimableSearchJobType[];
  workerPrefix: string;
}

/**
 * Admission, classification, process-ingestion and generic enrichment are
 * independent lanes. The first three are discovery-critical and must never be
 * clamped by the enrichment health gate; the last remains the backfill lane.
 */
export function dedicatedDiscoveryWorkerLanes(plan: ReturnType<typeof resolveDiscoveryWorkerLanePlan>): DedicatedDiscoveryWorkerLane[] {
  const lanes: DedicatedDiscoveryWorkerLane[] = [];
  if (plan.admission > 0) {
    lanes.push({
      type: 'VERIFY_CHANNEL_ADMISSION',
      concurrency: plan.admission,
      extraClaimableTypes: [],
      workerPrefix: 'enrich_channel_admission',
    });
  }
  if (plan.classification > 0) {
    lanes.push({
      type: 'CLASSIFY_DISCOVERED_CHANNEL',
      concurrency: plan.classification,
      extraClaimableTypes: [],
      workerPrefix: 'enrich_channel_classification',
    });
  }
  if (plan.process > 0) {
    lanes.push({
      type: 'PROCESS_DISCOVERED_CHANNEL',
      concurrency: plan.process,
      extraClaimableTypes: [],
      workerPrefix: 'discovery_process',
    });
  }
  if (plan.enrichment > 0) {
    lanes.push({
      type: 'ENRICH_CHANNEL',
      concurrency: plan.enrichment,
      extraClaimableTypes: [],
      workerPrefix: 'enrich_channel_backlog',
    });
  }
  return lanes;
}

export function startDedicatedDiscoveryWorkerLanes(
  plan: ReturnType<typeof resolveDiscoveryWorkerLanePlan>,
  start: EnrichmentWorkerLauncher = startWorkerPool,
): void {
  for (const lane of dedicatedDiscoveryWorkerLanes(plan)) {
    start(lane.type, lane.concurrency, lane.extraClaimableTypes, lane.workerPrefix);
  }
}

let workersStarted = false;

/**
 * Discovery-critical lanes are explicitly sized and never clamped by the
 * enrichment/classification health gate. Provider pacing, semantic cooldowns,
 * quota guards and budget guards still apply inside each job. The gate remains
 * available for diagnostics and legacy backfill policy, but it cannot reduce
 * admission, classification, process-ingestion or generic-enrichment capacity
 * at startup.
 */
async function startDiscoveryWorkerLanes(): Promise<void> {
  const plan = resolveDiscoveryWorkerLanePlan();
  const poolMax = databasePoolMax();
  const positiveWorkers = (value: string | undefined, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  };
  // Estimated non-discovery worker loops sharing the same pool. This is a
  // lower-bound worker count, not a full connection count: HTTP handlers and
  // short-lived maintenance queries also consume connections.
  const auxiliaryWorkers = resolveSearchWorkerCount()
    + positiveWorkers(process.env.MANUAL_SEARCH_WORKER_CONCURRENCY, 1)
    + Math.min(5, positiveWorkers(process.env.COMMUNITY_RETRY_WORKER_CONCURRENCY || process.env.OPERATIONAL_MAINTENANCE_WORKER_CONCURRENCY, 1))
    + 1 // deferred AI adjudication
    + Math.min(4, positiveWorkers(process.env.DEFERRED_ENRICHMENT_BACKFILL_WORKERS, 2))
    + 4 // corpus pipeline, official recheck, country-boundary recovery, false-negative recovery
    + (String(process.env.QWEN_LANE_ENABLED || '').trim().toLowerCase() === 'true' ? 1 : 0) // Qwen lane (shared pool)
    + 1; // GLM cascade sweeper (always started; opt-out drains queued jobs fail-open)
  if (plan.total + auxiliaryWorkers > poolMax) {
    console.warn(JSON.stringify({
      event: 'discovery_lane_pool_underprovisioned',
      workers: plan.total,
      auxiliaryWorkers,
      estimatedWorkers: plan.total + auxiliaryWorkers,
      databasePoolMax: poolMax,
      timestamp: new Date().toISOString(),
    }));
  }
  setRunningEnrichmentWorkerCount(plan.total);
  console.log(JSON.stringify({
    event: 'discovery_worker_lane_plan',
    ...plan,
    scaleGate: 'DECOUPLED',
    timestamp: new Date().toISOString(),
  }));
  startDedicatedDiscoveryWorkerLanes(plan);
}

let discoveryWorkersStopped = false;

/** Stop claiming new jobs during HTTP shutdown drain (in-flight jobs finish or recover via stale leases). */
export function stopDiscoveryWorkers(): void {
  discoveryWorkersStopped = true;
}

export function isDiscoveryWorkersStopped(): boolean {
  return discoveryWorkersStopped;
}

/**
 * Start the durable queue consumers explicitly, after HTTP readiness. Keeping
 * this idempotent prevents duplicate consumers if startup orchestration is
 * retried; individual ticks already preserve the existing claim/retry rules.
 */
export function startSearchWorkers(): void {
  if (workersStarted) return;
  workersStarted = true;
  // The canary shares the SEARCH pool tick (same provider profile, same
  // lifecycle, unchanged concurrency): its own settings gate keeps the claim
  // closed unless explicitly enabled, so default pool behavior is identical.
  startWorkerPool('SEARCH_YOUTUBE', resolveSearchWorkerCount(), ['RELATIONSHIP_CANARY_EXPANSION']);
  startWorkerPool('MANUAL_SEARCH_PAGE', Math.max(1, Number(process.env.MANUAL_SEARCH_WORKER_CONCURRENCY || 1)));
  // Admission, classification, process-ingestion and enrichment are separate
  // lanes with independent env-sized concurrency. The scale gate no longer
  // throttles discovery-critical work.
  void startDiscoveryWorkerLanes();
  // Qwen lane: separate idle-only lane, no-op unless QWEN_LANE_ENABLED=true.
  // It never shares a claim path with discovery or cloud classification.
  startQwenLane();
  // GLM cascade lane: durable async batch lane, no-op unless
  // GLM_CASCADE_ENABLED=true. Never blocks admission/discovery claims.
  startGlmLane();
}
