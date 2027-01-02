import { randomUUID } from 'node:crypto';
import { ChannelActivityBand, CountryMetadataStatus, CountryVocabulary, QuotaOrigin } from '../src/types';
import {
  assertOfficialYouTubeQuotaOriginKnown,
  currentOfficialYouTubeQuotaOrigin,
  isOfficialYouTubeQuotaFenceError,
  isProbeOfficialYouTubeQuotaOrigin,
} from './officialYouTubeQuotaFence';
import { incrementQuota, getAppSetting, getDb, getYouTubeKeyPool, appendProviderCallEvent, recordYouTubeInvalidInput, isYouTubeInputQuarantined, recordYouTubeProviderSuspension } from './db';
import { fingerprintYouTubeKey } from './youtubeQuotaAttribution';
import { YOUTUBE_INPUT_QUARANTINED_CODE } from './youtubeInputQuarantine';
import {
  assertKeyCapReservationDayCurrent,
  assertProbeQuotaReservationDayCurrent,
  isProbeQuotaControlError,
  isYouTubeKeyCapError,
  readKeyCapCapacity,
  recordShadowDispatchSafe,
  releaseProbeQuotaReservation,
  reserveEnforcedKeyCap,
  reserveProbeQuota,
  resolveKeyCapEnforcement,
  selectKeyCapEligibleIndexes,
  settleKeyCapReservation,
  SHADOW_OBSERVATION_BUDGET_MS,
  summarizeKeyCapPoolCapacity,
  YouTubeKeyPoolCapacityExhaustedError,
  type KeyCapCapacitySnapshot,
  type KeyCapReservationContext,
  type ProbeQuotaReservation,
  type QuotaSettlementContext,
} from './quotaKeyCapShadow';
import { getNextYouTubeQuotaResetAt, getYouTubeQuotaDay } from './youtubeQuotaDay';
import { getConfiguredYouTubeProviders, getYouTubeQuotaGroupForKey } from './youtubeKeyPool';
import {
  YOUTUBE_INPUT_QUARANTINE_TTL_MS,
  YOUTUBE_SUSPENSION_RETRY_AFTER_MS,
  advanceYouTubeRotation,
  annotateYouTubeErrorMetadata,
  buildYouTubeTelemetryMetadata,
  clearYouTubeSuspensionIfCurrent,
  extractYouTubeQuarantineInput,
  isYouTubeInputFailure,
  isYouTubePageTokenFailure,
  isYouTubePermanentInputError,
  isYouTubeUploadsPlaylistUnavailable,
  isYouTubeQuotaAccountingError,
  normalizeYouTubeQuarantineInput,
  retryYouTubeQuotaAccounting,
  ensureYouTubeSuspensionHydration,
  serializeYouTubeSuspensionWrite,
  shouldClearYouTubeSuspension,
  youtubeDeploymentId,
  type YouTubeQuarantineInputKind,
  YouTubePermanentInputError,
  YouTubeQuotaAccountingError,
} from './youtubeKeyHealth';
import { executeProviderCall, ProviderCallError, type ProviderCallEvent } from './providerResilience';
import { RetrievalLane } from './retrievalLanes';
import { SearchOrdering, youtubeOrder } from './searchOrdering';
import { parseChannelTopicDetails } from './surfaceExtractors';
import { fetchPublicAboutEvidence } from './youtubePublicAbout';
import { hasMeaningfulCreatorText } from './evidenceEngine/creatorText';
import { countrySearchHints, normalizeLanguageCode } from './countrySearchHints';
import { assertYouTubeRelevanceLanguage } from './youtubeLanguageSupport';
import { youtubeRequestSignature } from './youtubeQuarantineSignature';
import { isQuotaExceeded, youtubePoolBackoff, type YouTubePoolAcquisition } from './youtubePoolBackoff';
import { recordExecutionStage, recordFirstYouTubeRequest } from './executionTrace';
import {
  isYouTubeSchedulerPerKeyEnabled,
  youtubeRequestScheduler,
  type YouTubeRequestPriority,
  type YouTubeSchedulerDispatchOptions,
} from './youtubeRequestScheduler';
import { youtubeProviderCooldown, YouTubeProvidersCoolingDownError } from './youtubeProviderCooldown';
import { earliestYouTubeProjectRetryAt, isYouTubeProjectSuspended, suspendYouTubeProject } from './youtubeProjectSuspension';
import { bumpInvalidApiKeyQuarantine } from './operationsTelemetry';
import { FEATURED_CHANNEL_PROVIDER_COST, parseFeaturedChannelSections, type FeaturedChannelProviderResult } from './featuredChannelAdapter';
export type { SearchOrdering } from './searchOrdering';
export type { RetrievalLane } from './retrievalLanes';

export interface YouTubeProviderLifecycle {
  requestId?: string;
  runId?: string;
  jobId?: string;
  preferredLanguage?: string;
}

/**
 * STRICT BANNED KEYWORD SANITIZER
 * Strips any occurrence of 'discord' or related forbidden search keywords.
 */
const BARE_GEOGRAPHIC_TERMS = [
  'netherlands', 'amsterdam', 'holland', 'italy', 'rome', 'milan', 'south africa',
  'united kingdom', 'london', 'germany', 'berlin', 'france', 'paris', 'spain', 'madrid',
  'australia', 'sydney', 'canada', 'toronto', 'united states'
];

export function sanitizeSearchQuery(query: string, defaultCountry = ''): string {
  let cleaned = query.replace(/discord/gi, '').trim();
  cleaned = cleaned.replace(/\s+/g, ' ');

  // If query is purely a geographic term or empty, anchor it with trading terms
  const lower = cleaned.toLowerCase();
  if (BARE_GEOGRAPHIC_TERMS.includes(lower)) {
    cleaned = `${cleaned} trading marktanalyse`;
  } else if (cleaned.length < 3) {
    cleaned = defaultCountry ? `${defaultCountry} trading analysis` : 'trading market structure';
  }

  return cleaned;
}

/**
 * Generates country-specific trading search queries using real native terminology.
 */
export function generateCountryQueries(vocab: CountryVocabulary, count = 5): string[] {
  const queries: string[] = [];

  const terms = vocab.native_trading_terminology || [];
  const instruments = vocab.popular_instruments || [];
  const formats = vocab.common_content_format_names || [];
  const phrases = vocab.local_market_phrases || [];

  // Combine terms with instruments or content formats
  for (let i = 0; i < count; i++) {
    const term = terms[i % terms.length] || 'trading';
    const inst = instruments[i % instruments.length] || '';
    const fmt = formats[i % formats.length] || '';
    const phrase = phrases[i % phrases.length] || '';

    let q = '';
    if (i % 3 === 0) q = `${term} ${fmt}`.trim();
    else if (i % 3 === 1) q = `${inst} ${term}`.trim();
    else q = `${phrase} ${term}`.trim();

    const sanitized = sanitizeSearchQuery(q);
    if (sanitized && !queries.includes(sanitized)) {
      queries.push(sanitized);
    }
  }

  return queries;
}

export interface RelationshipProvenance {
  /** Explicitly designated canary cohort this candidate was discovered under. */
  cohortId: string;
  /** Relationship kind traversed to reach this candidate. */
  kind: 'featured' | 'playlist';
  /** Traversal depth from the cohort seed: 1 for direct relations, 2 maximum. */
  depth: number;
  /** Channel the relationship was traversed from (seed at depth 1). */
  parentChannelId?: string;
  /** Full traversal path from the seed, e.g. [seed, intermediate]. */
  path: string[];
}

export interface DiscoveredChannelRaw {
  channelId: string;
  channelName: string;
  youtubeUrl: string;
  description: string;
  videoTitles: string[];
  /** Sticky provenance used by the official YouTube quota fence. */
  quotaOrigin?: QuotaOrigin;
  locationTag?: string;
  channelLinks?: string[];
  pinnedComment?: string;
  videoDescriptions?: string[];
  /**
   * Provenance gate for the aggregated-content-language country voter. True
   * ONLY when videoDescriptions are an authoritative recent-channel sample
   * (channel enrichment recent-uploads fetch). Search-selected snippets,
   * playlist-adapter observations, and any other discovery-selected subsets
   * are non-authoritative and can never vote for a country rejection.
   */
  videoDescriptionsAuthoritative?: boolean;
  /**
   * True ONLY when YouTube About and its external-links surface were actually
   * fetched without truncation or incomplete-links markers (not regex-only
   * links extracted from Data API snippet.description).
   */
  aboutEvidenceAuthoritative?: boolean;
  /** ISO timestamp when authoritative About/links evidence was observed. */
  aboutEvidenceObservedAt?: string;
  subscriberCount?: string;
  channelThumbnailUrl?: string;
  countryMetadataStatus?: CountryMetadataStatus;
  countryMetadataCheckedAt?: string;
  uploadTimestamps?: string[];
  latestUploadAt?: string;
  uploadsLast30Days?: number;
  uploadsLast90Days?: number;
  uploadsLast365Days?: number;
  activityBand?: ChannelActivityBand;
  activityScore?: number;
  activityObservedAt?: string;
  videos?: Array<{id?:string;title:string;description?:string;published_at?:string;content_type?:string;language?:string;script?:string;source_family_id?:string;source_entity_id?:string}>;
  playlists?: Array<{id?:string;name:string;description?:string}>;
  transcriptExcerpts?: Array<{video_id?:string;text:string;language?:string}>;
  detectedLanguages?: Array<{language:string;confidence?:number;field?:import('./evidenceEngine').EvidenceFieldType}>;
  /**
   * Provenance marker for provider-declared language (uploader metadata from
   * YouTube enrichment/metadata hydration — never content-analyzed language).
   * The trading classifier strips marked hints; terminology selection keeps
   * them. Transcription-derived or otherwise analyzed hints must NOT set it.
   */
  providerDeclaredLanguage?: boolean;
  externalLinkDetails?: Array<{label?:string;url:string;domain?:string;resolved_entity_type?:string;source_family_id?:string;source_entity_id?:string}>;
  visualEvidence?: Array<{source_ref:string;description:string;model_provenance:string}>;
  enrichmentStage?: number;
  investigationId?: string;
  /** Platform topicDetails metadata; never creator-owned positive evidence. */
  channelTopics?: string[];
  /** Temporary keyless evidence-acquisition failure that must stay retryable. */
  evidenceAcquisitionFailure?: string;
  /** Failure that prevented a video sample, distinct from an authoritative empty channel. */
  videoSampleFailure?: string;
  /** Retry bookkeeping for precision-adjudicator deferrals on ENRICH_CHANNEL jobs. */
  adjudicatorDeferralAttempts?: number;
  adjudicatorFirstDeferredAt?: string;
  /** The retrieval document nominated this channel; it is not channel About metadata. */
  matchedDocument?: {type:'VIDEO'|'CHANNEL'|'PLAYLIST'|'EXTERNAL'|'MANUAL'|'UNKNOWN';providerNativeId?:string;title?:string;description?:string;publishedAt?:string;locator?:string};
  /**
   * Relationship-canary provenance. Present only for candidates discovered by
   * traversing creator relationships (featured sections, playlists) inside an
   * explicitly designated canary cohort — never for keyword search results.
   * It routes admission (hypothesis only, never proof) and cohort metrics; it
   * is not creator-level evidence and must never enter country attribution.
   */
  relationshipProvenance?: RelationshipProvenance;
  nominationId?: string;
  queryRunId?: string;
  /** Page number within the autonomous run that produced this candidate. */
  queryPageNumber?: number;
  discoveryJobId?: string;
  /** Semantic admission provenance carried into the classification pipeline. */
  admissionDecisionId?: string;
  admissionStatus?: 'ADMITTED' | 'ADMITTED_AMBIGUOUS';
  admissionConfirmedTrading?: boolean;
  admissionTradingConfidence?: number;
  /** Validated semantic citations and model provenance carried into classification. */
  admissionCitations?: Array<{ field: string; index?: number; quote: string; supports: string }>;
  admissionModel?: string;
  admissionProvider?: 'gemini_semantic' | 'gemini_free_semantic' | 'qwen_semantic' | 'gemini_decision2' | 'glyph_cluster' | 'glm_cascade';
  admissionDecisionSource?: 'DETERMINISTIC' | 'SEMANTIC' | 'HUMAN' | 'CLASSIFIER_V12' | 'CLASSIFIER_V13' | 'QWEN' | 'GEMINI_DECISION_2' | 'GLYPH_CLUSTER' | 'GLM';
  admissionEvidenceHash?: string;
  /** True only when admissionEvidenceHash matched the canonical checksum of the serialized candidate at enqueue time. */
  admissionEvidenceHashVerified?: boolean;
  admissionCategory?: string;
  /** True when this admission created the channel row; reporting must not call it known. */
  admissionNewlyCreated?: boolean;
  /**
   * True only for the admission→classification handoff. This is a decision
   * boundary, not a hydration marker: `enrichmentStage` keeps reporting the
   * actual hydration state so downstream stage-based checks are unchanged.
   */
  admissionClassified?: boolean;
}

/**
 * Stage seen by the classifier input. Admission-side classification is
 * post-acquisition even when the candidate has not been hydrated, so it must
 * not replay the stage-0 retrieval-only probe. Hydration state itself stays in
 * `enrichmentStage` for evidence planning and paid metadata fetches.
 */
export function classificationStageForCandidate(
  candidate: Pick<DiscoveredChannelRaw, 'enrichmentStage' | 'admissionClassified'>,
): number {
  const stage = Math.max(0, Number(candidate.enrichmentStage || 0));
  return candidate.admissionClassified === true ? Math.max(1, stage) : stage;
}

export interface PlaylistChannelObservation {channelId:string;channelName:string;description:string;videoTitles:string[];observedAt:string}

/** One bounded channelSections.list request; only explicit multipleChannels IDs survive parsing. */
export async function fetchYouTubeFeaturedChannels(sourceChannelId: string, maximumFanout: number): Promise<FeaturedChannelProviderResult> {
  assertOfficialYouTubeQuotaOriginKnown('fetchYouTubeFeaturedChannels');
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(sourceChannelId) || !Number.isInteger(maximumFanout) || maximumFanout < 1 || maximumFanout > 10) throw new Error('INVALID_FEATURED_CHANNEL_PROVIDER_INPUT');
  const keys = getYouTubeKeyPool(); if (!keys.length) throw new Error('YouTube featured-channel inspection requires an API key.');
  const acquisition = youtubePoolBackoff.beginAcquisition();
  let quotaExceededCount = 0;
  try {
    const providerIndexes = await availableKeyIndexes(keys, FEATURED_CHANNEL_PROVIDER_COST);
    for (let attempt = 0; attempt < providerIndexes.length; attempt++) {
      const index = providerIndexes[attempt];
      const apiKey = keys[index];
      let responseAccounted = false;
      try {
        const url = buildYouTubeApiUrl('channelSections', apiKey, { part: 'snippet,contentDetails', channelId: sourceChannelId, maxResults: Math.min(50, maximumFanout) });
        const response = await youtubeFetch(url, 'featured-channel-sections', FEATURED_CHANNEL_PROVIDER_COST, attempt + 1, acquisition, 'enrichment', apiKey);
        await accountYouTubeQuotaResponse(response, FEATURED_CHANNEL_PROVIDER_COST);
        responseAccounted = true;
        return parseFeaturedChannelSections({ sourceChannelId, maximumFanout, response: await readYouTubeJsonObject(response, 'featured-channel-sections'), observedAt: new Date().toISOString() });
      } catch (error) {
        // A successful provider response that cannot be accounted must not be
        // retried on another key: the first call may already have spent units.
        // The same applies to a response that was accounted and then failed
        // body validation/parsing: refetching would charge a second request
        // against one job reservation.
        if (responseAccounted || isYouTubeQuotaAccountingError(error)) throw error;
        // The probe allocation is one Pacific-day bucket, not a per-key
        // budget. Trying another key cannot succeed and would only repeat the
        // same refusal.
        if (isProbeQuotaControlError(error)) throw error;
        // A permanent invalid input fails identically on every key.
        if (isYouTubePermanentInputError(error)) throw error;
        recordProviderFailure(apiKey, error);
        if (isQuotaExceeded(error)) quotaExceededCount++;
        if (attempt === providerIndexes.length - 1) {
          acquisition.providerFailed(quotaExceededCount === providerIndexes.length ? 'QUOTA_EXHAUSTED' : 'INDETERMINATE');
          throwIfAllProvidersCoolingDown(keys);
          throw error;
        }
      }
    }
    throw new Error('All configured YouTube API keys failed for featured-channel inspection.');
  } finally { acquisition.release(); }
}

/** One bounded playlistItems call (cost: one unit); no pagination is followed by the canary. */
export async function fetchYouTubePlaylistChannels(playlistId:string,limit:number):Promise<PlaylistChannelObservation[]> {
  assertOfficialYouTubeQuotaOriginKnown('fetchYouTubePlaylistChannels');
  const keys=getYouTubeKeyPool();if(!keys.length)throw new Error('YouTube playlist inspection requires an API key.');
  const acquisition=youtubePoolBackoff.beginAcquisition(); let quotaExceededCount=0;
  const maxResults=Math.min(50,Math.max(1,Math.trunc(limit)));const observedAt=new Date().toISOString();
  try {
    const providerIndexes=await availableKeyIndexes(keys, 1);
    for(let attempt=0;attempt<providerIndexes.length;attempt++){const index=providerIndexes[attempt];let responseAccounted=false;
      try{const url=buildYouTubeApiUrl('playlistItems',keys[index],{part:'snippet',playlistId,maxResults});const response=await youtubeFetch(url,'playlist-items',1,attempt+1,acquisition,'enrichment',keys[index]);await accountYouTubeQuotaResponse(response, 1);responseAccounted=true;const data=await readYouTubeJsonObject(response, 'playlist-items');
        return (data.items||[]).map((item:any)=>({channelId:String(item.snippet?.videoOwnerChannelId||''),channelName:String(item.snippet?.videoOwnerChannelTitle||''),description:String(item.snippet?.description||''),videoTitles:[String(item.snippet?.title||'')],observedAt})).filter((x:PlaylistChannelObservation)=>x.channelId&&x.channelName);
      }catch(error){if(responseAccounted||isYouTubeQuotaAccountingError(error))throw error;if(isProbeQuotaControlError(error))throw error;if(isYouTubePermanentInputError(error))throw error;recordProviderFailure(keys[index],error);if(isQuotaExceeded(error))quotaExceededCount++;if(attempt===providerIndexes.length-1){acquisition.providerFailed(quotaExceededCount===providerIndexes.length?'QUOTA_EXHAUSTED':'INDETERMINATE');throwIfAllProvidersCoolingDown(keys);throw error;}}
    }throw new Error('All configured YouTube API keys failed for playlist inspection.');
  } finally { acquisition.release(); }
}

/**
 * Retrieves all valid YouTube API keys available in environment variables.
 * Checks the configuration-driven YouTube key environment-variable pool.
 */
let activeKeyIndex = 0;
let outboundTraceSequence = 0;
const failedDispatchProvidersByAcquisition = new WeakMap<object, Set<string>>();
const youtubeResponseProviderContext = new WeakMap<Response, { providerKey?: string; acquisition?: YouTubePoolAcquisition; providerFailureGeneration?: number; keyCapReservation?: KeyCapReservationContext; probeQuotaReservation?: ProbeQuotaReservation }>();

function failedDispatchProviders(acquisition?: YouTubePoolAcquisition): Set<string> | undefined {
  if (!acquisition || (typeof acquisition !== 'object' && typeof acquisition !== 'function')) return undefined;
  const key = acquisition as unknown as object;
  let failed = failedDispatchProvidersByAcquisition.get(key);
  if (!failed) { failed = new Set<string>(); failedDispatchProvidersByAcquisition.set(key, failed); }
  return failed;
}

/**
 * The preflight is advisory, so it must never outlive the bounded atomic
 * reservation it precedes. A stalled pool acquisition or query falls back to
 * the existing rotation path, where reservation admission still fails closed.
 */
const KEY_CAP_PREFLIGHT_TIMEOUT_MS = 2_000;

/** Test seam: production always uses the enforcement setting and shared DB. */
export interface YouTubeKeyPoolPreflightDeps {
  resolveEnforcement?: () => Promise<boolean>;
  readCapacity?: (quotaDay: string, keyFingerprints: string[], now: Date) => Promise<KeyCapCapacitySnapshot[]>;
  timeoutMs?: number;
}

async function readKeyCapCapacityWithinDeadline(
  keyFingerprints: string[],
  quotaDay: string,
  now: Date,
  readCapacity: NonNullable<YouTubeKeyPoolPreflightDeps['readCapacity']>,
  timeoutMs: number,
): Promise<KeyCapCapacitySnapshot[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('YouTube key cap capacity preflight timed out.')),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([readCapacity(quotaDay, keyFingerprints, now), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function availableKeyIndexes(
  keys: string[],
  requestUnits = 1,
  deps: YouTubeKeyPoolPreflightDeps = {},
): Promise<number[]> {
  const rotation = keys.map((_key, index) => (activeKeyIndex + index) % keys.length);
  const indexes = rotation.filter(index =>
    youtubeProviderCooldown.eligible(keys[index])
    && !isYouTubeProjectSuspended(getYouTubeQuotaGroupForKey(keys[index])),
  );
  if (!indexes.length) {
    const projectRetryAt = earliestYouTubeProjectRetryAt(keys.map(key => getYouTubeQuotaGroupForKey(key)));
    if (projectRetryAt !== null) throw new YouTubeProvidersCoolingDownError(projectRetryAt);
    throwIfAllProvidersCoolingDown(keys);
    return [];
  }
  let enforcement = false;
  try {
    enforcement = await (deps.resolveEnforcement ?? (() => resolveKeyCapEnforcement(getAppSetting)))();
  } catch {
    enforcement = false;
  }
  // Early preflight is an optimization only. If enforcement is off, or the
  // read fails, preserve the existing rotation path; the atomic reservation
  // inside youtubeFetch still owns admission and fail-closed behavior.
  if (!enforcement) return indexes;
  try {
    const now = new Date();
    const quotaDay = getYouTubeQuotaDay(now);
    const fingerprintByIndex = new Map(rotation.map(index => [index, fingerprintYouTubeKey(keys[index])]));
    const readCapacity = deps.readCapacity ?? (async (day, fingerprints, at) => {
      const db = await getDb();
      return readKeyCapCapacity(db, day, fingerprints, at);
    });
    // Read every key, not just the dispatchable ones: a cooling key with
    // remaining quota can make work runnable before the Pacific reset, and its
    // cooldown expiry must refine the deferred retry time.
    const snapshots = await readKeyCapCapacityWithinDeadline(
      rotation.map(index => fingerprintByIndex.get(index)!),
      quotaDay,
      now,
      readCapacity,
      deps.timeoutMs ?? KEY_CAP_PREFLIGHT_TIMEOUT_MS,
    );
    const snapshotByFingerprint = new Map(snapshots.map(snapshot => [snapshot.keyFingerprint, snapshot]));
    const eligibleFingerprints = indexes.map(index => fingerprintByIndex.get(index)!);
    const eligibleSnapshots = eligibleFingerprints
      .map(fingerprint => snapshotByFingerprint.get(fingerprint))
      .filter((snapshot): snapshot is KeyCapCapacitySnapshot => snapshot !== undefined);
    // An incomplete snapshot must not be mistaken for an empty pool.
    if (eligibleSnapshots.length !== indexes.length) return indexes;
    const { eligibleIndexes, summary } = selectKeyCapEligibleIndexes(
      indexes,
      eligibleFingerprints,
      eligibleSnapshots,
      requestUnits,
      now,
    );
    if (summary.poolExhausted) {
      const allAvailable = new Set(
        summarizeKeyCapPoolCapacity(snapshots, requestUnits, now).availableKeyFingerprints,
      );
      const coolingRetryTimes = rotation
        .filter(index => !youtubeProviderCooldown.eligible(keys[index]))
        .filter(index => allAvailable.has(fingerprintByIndex.get(index)!))
        .map(index => youtubeProviderCooldown.retryAt(keys[index]))
        .filter(retryAt => retryAt > now.getTime());
      const retryAt = coolingRetryTimes.length > 0
        ? Math.min(summary.retryAt, ...coolingRetryTimes)
        : summary.retryAt;
      throw new YouTubeKeyPoolCapacityExhaustedError(
        quotaDay,
        requestUnits,
        summary.permanentlyExhausted.length,
        summary.temporarilyUnavailable.length,
        retryAt,
        summary.insufficientUntilReset.length,
      );
    }
    return eligibleIndexes;
  } catch (error) {
    if (error instanceof YouTubeKeyPoolCapacityExhaustedError) throw error;
    return indexes;
  }
}

function throwIfAllProvidersCoolingDown(keys: string[]): void {
  const retryAt = youtubeProviderCooldown.earliestRetryAtIfAllCooling(keys);
  if (retryAt !== null) throw buildYouTubeProvidersCoolingDownError(retryAt, keys);
}

/**
 * Preserve the countable quota signal when every key is cooling specifically
 * because its daily quota is exhausted. The all-cooling error is thrown both
 * after the rotation loop and from `availableKeyIndexes` on later requests, so
 * without this marker a real full-pool exhaustion storm never reaches the cap
 * monitor. Mixed cooldowns keep their ordinary retry semantics and metadata.
 */
export function buildYouTubeProvidersCoolingDownError(
  retryAt: number,
  keys: string[],
): YouTubeProvidersCoolingDownError {
  const error = new YouTubeProvidersCoolingDownError(retryAt);
  if (youtubeProviderCooldown.allDailyQuotaExhausted(keys)) {
    Object.assign(error, { quotaExceeded: true, providerReasons: ['quotaExceeded'] });
  }
  return error;
}

/** Thrown before dispatch when an input is durably quarantined after repeated
 * HTTP 400/404/422 responses. Deliberately carries no status, providerReasons,
 * or quota flags so no failure classifier (suspension, rate-limit, dead-key,
 * quota) can mistake a bad input for a bad key. */
export class YouTubeQuarantinedInputError extends Error {
  readonly code = YOUTUBE_INPUT_QUARANTINED_CODE;
  constructor(
    readonly inputKind: YouTubeQuarantineInputKind,
    readonly inputValue: string,
    readonly operation: string,
    readonly provider: string = 'youtube',
    readonly signature: string = '',
  ) {
    super(`YouTube ${operation} withheld: ${inputKind} is quarantined after repeated invalid-input responses.`);
    this.name = 'YouTubeQuarantinedInputError';
  }
}

export function isYouTubeQuarantinedInput(error: unknown): boolean {
  return error instanceof YouTubeQuarantinedInputError
    || (error as { code?: unknown } | null)?.code === YOUTUBE_INPUT_QUARANTINED_CODE;
}

/** Pre-dispatch gate: throws when this call's input is quarantined, before
 * any key is touched. Callers invoke this once, outside their key-failover
 * loops, so a bad input aborts instead of burning through every key. */
export async function throwIfYouTubeInputQuarantined(
  operation: string,
  input: { channelId?: string | null; query?: string | null; signature?: string | null; provider?: string },
): Promise<void> {
  const raw = input.channelId || input.query || null;
  const kind: YouTubeQuarantineInputKind = input.channelId ? 'channelId' : 'searchQuery';
  const value = normalizeYouTubeQuarantineInput(kind, raw);
  const provider = input.provider || 'youtube';
  const signature = input.signature || youtubeRequestSignature(provider, operation, {
    channelId: input.channelId || undefined,
    q: input.query || undefined,
  });
  if (!value || !signature) return;
  if (await isYouTubeInputQuarantined(provider, kind, value, operation, signature)) {
    throw new YouTubeQuarantinedInputError(kind, value, operation, provider, signature);
  }
}

/** Persists a suspended/dead key durably (best effort: never breaks the
 * failure path). Resolved against the current pool so the stored key_index
 * and quota group stay interpretable. */
async function persistYouTubeKeySuspension(providerKey: string, reason: string): Promise<void> {
  try {
    const pool = getYouTubeKeyPool();
    const index = pool.indexOf(providerKey);
    const configured = getConfiguredYouTubeProviders().find(item => item.key === providerKey);
    // Serialized with gated clears (arrival order): a re-suspension issued
    // after an in-flight clear executes after it, so the fresh row survives.
    const quotaGroup = configured?.quotaGroup || getYouTubeQuotaGroupForKey(providerKey) || '';
    // A deleted/mistyped key is key-scoped and must not sideline healthy
    // siblings. Only a confirmed consumer/project suspension fans out.
    if (quotaGroup && reason === 'CONSUMER_SUSPENDED') {
      suspendYouTubeProject(quotaGroup, Date.now() + YOUTUBE_SUSPENSION_RETRY_AFTER_MS);
    }
    await serializeYouTubeSuspensionWrite(() => recordYouTubeProviderSuspension({
      keyFingerprint: fingerprintYouTubeKey(providerKey),
      keyIndex: index >= 0 ? index + 1 : 0,
      envName: configured?.envName || '',
      quotaGroup,
      status: reason === 'INVALID_API_KEY' ? 'INVALID_KEY' : 'SUSPENDED',
      retryAfterMs: YOUTUBE_SUSPENSION_RETRY_AFTER_MS,
      reason,
    }));
  } catch {
    // Durable suspension is telemetry-grade hardening; a write failure must
    // never mask the original provider error.
  }
}

export function recordProviderFailure(key: string, error: unknown): void {
  // Policy/capacity controls are not provider failures. Never cool a key,
  // persist a suspension, or attribute budget exhaustion to provider health.
  if (isOfficialYouTubeQuotaFenceError(error) || isProbeQuotaControlError(error)) return;
  const dispatchedKey = typeof (error as any)?.providerKey === 'string' ? (error as any).providerKey : key;
  // A rate-limited key is retired for this acquisition, while the bounded
  // outer provider loop may continue with another eligible key. If the whole
  // pool is unavailable, the caller surfaces the governed all-provider cooldown.
  if (isConsumerSuspended(error)) {
    if ((error as any)?.providerFailureRecorded !== true) {
      youtubeProviderCooldown.failed(dispatchedKey, 'CONSUMER_SUSPENDED');
      persistYouTubeKeySuspension(dispatchedKey, 'CONSUMER_SUSPENDED').catch(() => undefined);
    }
    return;
  }
  if (isYouTubeRateLimited(error)) {
    if ((error as any)?.providerFailureRecorded !== true) youtubeProviderCooldown.failed(dispatchedKey, 'RATE_LIMITED');
    return;
  }
  // Dead-key quarantine for callers that record failures outside youtubeFetch.
  // Shares the suspended-key quarantine: the key is unusable until the window
  // lapses, then gets a single probe attempt on next use.
  if (isInvalidApiKey(error)) {
    if ((error as any)?.providerFailureRecorded !== true) {
      youtubeProviderCooldown.failed(dispatchedKey, 'CONSUMER_SUSPENDED');
      bumpInvalidApiKeyQuarantine();
      persistYouTubeKeySuspension(dispatchedKey, 'INVALID_API_KEY').catch(() => undefined);
    }
    return;
  }
  if ((error as any)?.providerFailureRecorded === true) return;
  if (isQuotaExceeded(error)) youtubeProviderCooldown.failed(dispatchedKey, 'DAILY_QUOTA_EXHAUSTED');
}

export function selectYouTubeDispatchProviderIndex(
  providerKeys: string[],
  selectedProviderKey: string | undefined,
  isEligible: (key: string) => boolean = key => youtubeProviderCooldown.eligible(key)
): number {
  if (!providerKeys.length) return -1;
  const selectedIndex = selectedProviderKey ? providerKeys.indexOf(selectedProviderKey) : -1;
  if (selectedIndex >= 0 && isEligible(providerKeys[selectedIndex])) return selectedIndex;
  for (let offset = 0; offset < providerKeys.length; offset++) {
    const index = (activeKeyIndex + offset) % providerKeys.length;
    if (isEligible(providerKeys[index])) return index;
  }
  return -1;
}

const YOUTUBE_API_ROOT = 'https://youtube.googleapis.com/youtube/v3';

/**
 * Build a canonical YouTube Data API request without hand-concatenating query
 * parameters.
 */
export function buildYouTubeApiUrl(
  resource: 'search' | 'videos' | 'channels' | 'playlistItems' | 'channelSections',
  apiKey: string,
  parameters: Record<string, string | number | undefined>
): string {
  const url = new URL(`${YOUTUBE_API_ROOT}/${resource}`);
  for (const [name, value] of Object.entries(parameters)) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  url.searchParams.set('prettyPrint', 'false');
  url.searchParams.set('key', apiKey);
  return url.toString();
}

export function buildYouTubeProviderRequestId(logicalRequestId: string | undefined, dispatchAttempt: number): string | undefined {
  if (!logicalRequestId) return undefined;
  if (!Number.isSafeInteger(dispatchAttempt) || dispatchAttempt < 1) throw new Error('INVALID_PROVIDER_DISPATCH_ATTEMPT');
  return `${logicalRequestId}:provider-attempt:${dispatchAttempt}`;
}

const youtubeResponseShadowOperations = new WeakMap<Response, string>();

function getYouTubeResponseShadowOperationId(response: Response): string | undefined {
  return youtubeResponseShadowOperations.get(response);
}

/**
 * Joins the optional shadow observation for at most one observation budget,
 * then aborts it. Completed responses never wait on a stalled shadow database;
 * the settlement tombstone prevents an aborted observation from later
 * recreating a lease or a false cap event.
 */
async function joinShadowObservation(
  observation: Promise<unknown>,
  controller: AbortController,
  budgetMs: number = SHADOW_OBSERVATION_BUDGET_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      observation,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.max(1, budgetMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

function preDispatchAbortError(signal:AbortSignal):Error{
  const error=Object.assign(new Error('YouTube provider call was cancelled before dispatch.'),{name:'AbortError'});
  if(signal.reason!==undefined)(error as Error & {cause?:unknown}).cause=signal.reason;
  return error;
}

export interface YouTubeFetchDeps {
  readAppSetting?: (key: string, defaultValue: string) => Promise<string>;
  getDb?: () => Promise<any>;
  reserveOfficialHundredUnitFallback?: typeof reserveOfficialHundredUnitFallbackCall;
  releaseOfficialHundredUnitFallback?: typeof releaseOfficialHundredUnitFallbackCall;
  emitProviderCallEvent?: (event: ProviderCallEvent) => Promise<void>;
}

export async function youtubeFetch(url:string,operation:string,actualCost:number,attempt=1,acquisition?:YouTubePoolAcquisition,priority:YouTubeRequestPriority='enrichment',providerKey?:string,lifecycle?:YouTubeProviderLifecycle,deps:YouTubeFetchDeps={}):Promise<Response>{
  const getPool=deps.getDb??getDb;
  const reserveFallback=deps.reserveOfficialHundredUnitFallback??(async (fallbackOperation: OfficialHundredUnitFallbackOperation, opts: Parameters<typeof reserveOfficialHundredUnitFallbackCall>[1] = {}) =>
    reserveOfficialHundredUnitFallbackCall(fallbackOperation, { ...opts, db: opts.db ?? await getPool() }));
  const releaseFallback=deps.releaseOfficialHundredUnitFallback??(async (fallbackOperation: OfficialHundredUnitFallbackOperation, opts: Parameters<typeof releaseOfficialHundredUnitFallbackCall>[1] = {}) =>
    releaseOfficialHundredUnitFallbackCall(fallbackOperation, { ...opts, db: opts.db ?? await getPool() }));
  const emitProviderEvent=deps.emitProviderCallEvent??appendProviderCallEvent;
  const officialFallbackOperation=actualCost===100&&isOfficialHundredUnitFallbackOperation(operation)?operation:null;
  // Single choke point for every official YouTube Data API request. Probe
  // work must never reach this line; a missing/unknown origin fails closed.
  assertOfficialYouTubeQuotaOriginKnown(`youtubeFetch:${operation}`);
  const traceId = `${operation}-${attempt}-${++outboundTraceSequence}`;
  let providerDispatchAttempt = 0;
  const trace = (stage: string) => console.log(`[YouTube Outbound Trace] ${traceId} ${stage}`);
  // Gate dispatch on durable-suspension hydration: workers start before DB
  // readiness, so without this wait a restart could reprobe an already-dead
  // key before its cooldown is restored. Resolves immediately once hydrated.
  await ensureYouTubeSuspensionHydration();
  const readSetting=deps.readAppSetting??getAppSetting;
  // Re-check the project at dispatch, not only when the claim list was built:
  // a sibling request may have suspended the group while this request queued.
  if (providerKey) {
    const quotaGroup = getYouTubeQuotaGroupForKey(providerKey);
    if (isYouTubeProjectSuspended(quotaGroup)) {
      const retryAt = earliestYouTubeProjectRetryAt([quotaGroup]);
      throw new YouTubeProvidersCoolingDownError(retryAt ?? Date.now() + 60_000);
    }
  }
  trace('entered youtubeFetch; before timeout-setting-read at server/youtube.ts:119');
  const configuredTimeout=Number(await readSetting('youtube_provider_timeout_ms',process.env.YOUTUBE_PROVIDER_TIMEOUT_MS||'30000'));
  trace('after timeout-setting-read at server/youtube.ts:119');
  const timeout=Number.isFinite(configuredTimeout)&&configuredTimeout>0?configuredTimeout:30_000;
  let dispatchedProviderKey=providerKey;
  let shadowObservation:Promise<void>|undefined;
  let shadowOperationId:string|undefined;
  let shadowAbort:AbortController|undefined;
  trace('before scheduler-run at server/youtube.ts:126');
  try {
    const claimedRawKeys = new Map<string, string>();
    const dispatchOptions: YouTubeSchedulerDispatchOptions | undefined = providerKey && isYouTubeSchedulerPerKeyEnabled()
      ? {
          claimKey: (isKeyAvailable, nowMs) => {
            const livePool = getYouTubeKeyPool();
            if (!livePool.length) return { kind: 'none' };
            const failedProviders = failedDispatchProviders(acquisition);
            const isKeyDispatchEligible = (key: string) =>
              youtubeProviderCooldown.eligible(key)
              && !isYouTubeProjectSuspended(getYouTubeQuotaGroupForKey(key));
            const eligibleKeys = livePool.filter(isKeyDispatchEligible);
            if (!eligibleKeys.length) {
              const retryCandidates = livePool.map(key => {
                const group = getYouTubeQuotaGroupForKey(key);
                const projectRetryAt = group && isYouTubeProjectSuspended(group)
                  ? (earliestYouTubeProjectRetryAt([group]) ?? 0)
                  : 0;
                return Math.max(youtubeProviderCooldown.retryAt(key), projectRetryAt);
              }).filter(t => Number.isFinite(t) && t > nowMs);
              const retryAt = retryCandidates.length ? Math.min(...retryCandidates) : nowMs + 60_000;
              return {
                kind: 'cooling',
                retryAfterMs: Math.max(1, retryAt - nowMs),
                makeError: () => new YouTubeProvidersCoolingDownError(retryAt),
              };
            }
            const computeBusyRetryMs = (keys: string[]) => {
              let earliestWaitMs = Number.POSITIVE_INFINITY;
              for (const key of keys) {
                const fp = fingerprintYouTubeKey(key);
                if (youtubeRequestScheduler.isKeyInFlight(fp)) continue;
                const remaining = youtubeRequestScheduler.getKeyNextAllowedAt(fp) - nowMs;
                if (remaining > 0 && remaining < earliestWaitMs) earliestWaitMs = remaining;
              }
              const fallbackWaitMs = Math.max(1, youtubeRequestScheduler.getRatePressureSnapshot().adaptiveIntervalMs || 250);
              return Number.isFinite(earliestWaitMs) ? earliestWaitMs : fallbackWaitMs;
            };
            const nonFailedEligible = eligibleKeys.filter(key => !failedProviders?.has(key));
            if (nonFailedEligible.length > 0) {
              const dispatchIndex = selectYouTubeDispatchProviderIndex(
                livePool,
                providerKey,
                key => isKeyDispatchEligible(key)
                  && !failedProviders?.has(key)
                  && isKeyAvailable(fingerprintYouTubeKey(key)),
              );
              if (dispatchIndex >= 0) {
                const chosenKey = livePool[dispatchIndex];
                const fp = fingerprintYouTubeKey(chosenKey);
                activeKeyIndex = advanceYouTubeRotation(livePool.length, dispatchIndex);
                claimedRawKeys.set(fp, chosenKey);
                return { kind: 'claimed', key: fp };
              }
              const anyEligibleAvailable = eligibleKeys.some(key => isKeyAvailable(fingerprintYouTubeKey(key)));
              return {
                kind: 'busy',
                retryAfterMs: computeBusyRetryMs(nonFailedEligible),
                allKeysBusy: !anyEligibleAvailable,
              };
            }
            const fallbackIndex = selectYouTubeDispatchProviderIndex(
              livePool,
              providerKey,
              key => isKeyDispatchEligible(key) && isKeyAvailable(fingerprintYouTubeKey(key)),
            );
            if (fallbackIndex >= 0) {
              const chosenKey = livePool[fallbackIndex];
              const fp = fingerprintYouTubeKey(chosenKey);
              activeKeyIndex = advanceYouTubeRotation(livePool.length, fallbackIndex);
              claimedRawKeys.set(fp, chosenKey);
              return { kind: 'claimed', key: fp };
            }
            return {
              kind: 'busy',
              retryAfterMs: computeBusyRetryMs(eligibleKeys),
              allKeysBusy: true,
            };
          },
        }
      : undefined;
    const response=await youtubeRequestScheduler.run((claimedKeyId)=>{
      const dispatchAttempt = ++providerDispatchAttempt;
      let dispatchedUrl=url;
      if(providerKey){
        const claimedKey = claimedKeyId ? claimedRawKeys.get(claimedKeyId) : undefined;
        if (claimedKeyId) claimedRawKeys.delete(claimedKeyId);
        if (claimedKey) {
          dispatchedProviderKey = claimedKey;
          if (dispatchedProviderKey !== providerKey) {
            const rebuiltUrl = new URL(url);
            rebuiltUrl.searchParams.set('key', dispatchedProviderKey);
            dispatchedUrl = rebuiltUrl.toString();
            const claimedIndex = getYouTubeKeyPool().indexOf(dispatchedProviderKey);
            trace(`reselected provider at dispatch (key #${claimedIndex >= 0 ? claimedIndex + 1 : '?'})`);
          }
        } else {
          const livePool=getYouTubeKeyPool();
          if(!livePool.length)throw new Error('YouTube provider pool became unavailable before request dispatch.');
          const failedProviders=failedDispatchProviders(acquisition);
          let dispatchIndex=selectYouTubeDispatchProviderIndex(livePool,providerKey,key=>youtubeProviderCooldown.eligible(key)&&!failedProviders?.has(key));
          if(dispatchIndex<0) dispatchIndex=selectYouTubeDispatchProviderIndex(livePool,providerKey);
          if(dispatchIndex<0){
            throwIfAllProvidersCoolingDown(livePool);
            throw new Error('No eligible YouTube provider is available at request dispatch.');
          }
          dispatchedProviderKey=livePool[dispatchIndex];
          if(dispatchedProviderKey!==providerKey){
            const rebuiltUrl=new URL(url);
            rebuiltUrl.searchParams.set('key',dispatchedProviderKey);
            dispatchedUrl=rebuiltUrl.toString();
            trace(`reselected provider at dispatch (key #${dispatchIndex+1})`);
          }
        }
      }
      const providerRequestId = buildYouTubeProviderRequestId(lifecycle?.requestId, dispatchAttempt);
      const dispatchedRequest = new URL(dispatchedUrl);
      // Per-call attribution for provider_call_events.request_metadata: the
      // dispatched (not merely preferred) key fingerprint/index/quota group
      // plus the replica identity, so failures can later be correlated with
      // specific keys, projects, and deployments. The fingerprint is the
      // existing non-reversible quota-table hash, never the key itself.
      const livePoolForTelemetry = dispatchedProviderKey ? getYouTubeKeyPool() : [];
      const requestMetadata: Record<string, string | null> = {
        regionCode: dispatchedRequest.searchParams.get('regionCode'),
        relevanceLanguage: dispatchedRequest.searchParams.get('relevanceLanguage'),
        ...buildYouTubeTelemetryMetadata({
          providerKey: dispatchedProviderKey,
          poolKeys: livePoolForTelemetry,
          quotaGroup: dispatchedProviderKey ? (getYouTubeQuotaGroupForKey(dispatchedProviderKey) || null) : null,
          deploymentId: youtubeDeploymentId(),
        }),
      };
      return executeProviderCall({context:{provider:'youtube',operation,requestId:providerRequestId,runId:lifecycle?.runId,jobId:lifecycle?.jobId,requestMetadata,attempt:dispatchAttempt,reservedCost:actualCost,actualCost},timeoutMs:timeout,enabled:true,emit:emitProviderEvent,trace,call:async signal=>{
        trace('before first-request-record at server/youtube.ts:128');
        await recordFirstYouTubeRequest(operation);
        trace('after first-request-record at server/youtube.ts:128');
        trace('before HTTP fetch at server/youtube.ts:131');
        // Capture the failure generation BEFORE dispatch: if the key is
        // suspended by a newer in-flight request while this one is on the
        // wire, this response must compare stale (not current) when the
        // reader validates it below.
        const dispatchFailureGeneration=dispatchedProviderKey?youtubeProviderCooldown.failureGeneration(dispatchedProviderKey):undefined;
        // Probe-origin work reserves from its independent daily allocation
        // even while the #533 global hard cap is OFF. The reservation is
        // atomic and shared by every probe/worker, so concurrent jobs cannot
        // overrun the bucket. The allocation is additive to the per-key cap
        // when that cap is enabled; both settle in the official-charge tx.
        let probeReservation: ProbeQuotaReservation | null = null;
        if(dispatchedProviderKey && isProbeOfficialYouTubeQuotaOrigin()){
          try {
            probeReservation=await reserveProbeQuota(
              {readSetting,pool:await getPool()},
              {keyFingerprint:fingerprintYouTubeKey(dispatchedProviderKey),operationId:`probe:${operation}:${randomUUID()}`,units:actualCost,now:new Date()}
            );
          } catch(error) {
            // Budget/policy exhaustion is not key death and must not poison
            // the provider pool. It still fails the request closed.
            if(!isProbeQuotaControlError(error)) failedDispatchProviders(acquisition)?.add(dispatchedProviderKey);
            throw error;
          }
        }
        const releaseProbeReservationSafe=async():Promise<void>=>{
          if(!probeReservation)return;
          try{const pool=await getPool();await releaseProbeQuotaReservation(pool,probeReservation);}catch{/* conservative lease expiry remains the backstop */}
        };
        // Hard cap ON: reserve before the official HTTP request. Settings,
        // database, lock and capacity failures are fatal here (fail closed).
        // Enforcement OFF keeps the observational shadow path below unchanged.
        let capReservation: KeyCapReservationContext | null = null;
        if(dispatchedProviderKey && !probeReservation){
          try {
            if(await resolveKeyCapEnforcement(readSetting)){
              const capNow=new Date();
              capReservation=await reserveEnforcedKeyCap(
                {readSetting,pool:await getPool()},
                {keyFingerprint:fingerprintYouTubeKey(dispatchedProviderKey),operationId:`cap:${operation}:${randomUUID()}`,units:actualCost,now:capNow}
              );
            }
          } catch(error) {
            // The probe lease was admitted first; do not strand it when the
            // independent global-cap admission fails.
            await releaseProbeReservationSafe();
            if(!isProbeQuotaControlError(error)) failedDispatchProviders(acquisition)?.add(dispatchedProviderKey);
            throw error;
          }
        }
        if(capReservation){
          // The reservation transaction may have waited across Pacific
          // midnight. Do not send a new-day request against yesterday's
          // capacity; fail closed and let the caller retry. Release the exact
          // lease first so a refused dispatch cannot hold capacity until reset.
          try{assertKeyCapReservationDayCurrent(capReservation, new Date());}
          catch(error){
            try{const pool=await getPool();await settleKeyCapReservation(pool,capReservation);}catch{/* expiry remains the backstop */}
            await releaseProbeReservationSafe();
            throw error;
          }
        }
        if(probeReservation){
          try{assertProbeQuotaReservationDayCurrent(probeReservation, new Date());}
          catch(error){await releaseProbeReservationSafe();throw error;}
        }
        if(signal.aborted){
          // Reservation work can outlive the provider deadline. fetch() would
          // abort without dispatching, so release the exact leases instead of
          // leaving admitted capacity stranded until the Pacific reset.
          if(capReservation){
            try{const pool=await getPool();await settleKeyCapReservation(pool,capReservation);}catch{/* expiry remains the backstop */}
          }
          await releaseProbeReservationSafe();
          throw preDispatchAbortError(signal);
        }
        if(dispatchedProviderKey && !capReservation && !probeReservation){
          // Shadow-only cap observation (never blocks or alters dispatch):          // record an in-flight lease plus any projected WOULD_DEFER/
          // WOULD_REJECT for the 9,000-unit/day per-key cap. Disabled by
          // default; every failure is swallowed inside the helper.
          //
          // Start the observation without awaiting it: the provider deadline
          // starts before this callback runs, and the shadow path can wait on
          // the setting read, pool acquisition, sweep, and advisory lock.
          // The caller joins it for at most SHADOW_OBSERVATION_BUDGET_MS
          // after the provider call, then aborts it. The operation id is
          // carried to quota settlement, which writes a zero-unit tombstone;
          // a cancelled/late observation therefore cannot recreate a lease
          // or record a false cap event. Observation is optional; the real
          // request is not.
          shadowOperationId=`shadow:${operation}:${randomUUID()}`;
          shadowAbort=new AbortController();
          const observationController=shadowAbort;
          const observationOperationId=shadowOperationId;
          shadowObservation=(async()=>{
            try{
              const pool=await getPool();
              await recordShadowDispatchSafe(
                {readSetting,pool},
                {keyFingerprint:fingerprintYouTubeKey(dispatchedProviderKey),operationId:observationOperationId,units:actualCost,signal:observationController.signal}
              );
            }catch{/* shadow accounting is observational only */}
          })();
        }
        const releaseAdmissionLeases=async()=>{
          shadowAbort?.abort();
          if(capReservation){
            try{const pool=await getPool();await settleKeyCapReservation(pool,capReservation);}catch{/* expiry remains the backstop */}
          }
          await releaseProbeReservationSafe();
        };
        if (officialFallbackOperation) {
          // Reserve the shared daily 100-unit fallback budget at the actual
          // HTTP dispatch boundary, after all admission checks and before
          // fetch(). Scheduler retries consume one slot per real dispatch;
          // rejected admissions and pre-dispatch failures consume none.
          let reservation: OfficialHundredUnitFallbackReservation;
          try {
            reservation = await reserveFallback(officialFallbackOperation);
          } catch (error) {
            await releaseAdmissionLeases();
            if (signal.aborted) throw preDispatchAbortError(signal);
            // Reservation infrastructure failures are operational failures, not
            // a daily cap: preserve the original error (and its normal retry
            // semantics) instead of delaying the caller until the quota reset.
            const capError = officialHundredUnitFallbackCapError(error);
            throw capError ?? error;
          }
          if (!reservation.allowed) {
            await releaseAdmissionLeases();
            throw new OfficialHundredUnitFallbackCapError(
              officialFallbackOperation, reservation.quotaDay, reservation.dailyMax, Date.now(),
            );
          }
          if (signal.aborted) {
            // The provider deadline can fire while the durable reservation is
            // awaiting the database. fetch() would abort without dispatching,
            // so release the exact fallback slot and other pre-dispatch leases
            // instead of consuming budget for a request that never left.
            await releaseAdmissionLeases();
            try {
              await releaseFallback(reservation.operation, { quotaDay: reservation.quotaDay });
            } catch { /* the slot stays conservatively counted until reset */ }
            throw preDispatchAbortError(signal);
          }
          // The durable fallback SQL wait (and any earlier cap/probe
          // reservation wait) may have crossed the Pacific quota day. Check
          // every applicable reservation against one dispatch timestamp and
          // release exact leases before surfacing a retryable day-rollover
          // control error; dispatching would charge yesterday's budget.
          const dispatchNow = new Date();
          try {
            if (capReservation) assertKeyCapReservationDayCurrent(capReservation, dispatchNow);
            if (probeReservation) assertProbeQuotaReservationDayCurrent(probeReservation, dispatchNow);
            if (reservation.quotaDay !== getYouTubeQuotaDay(dispatchNow)) {
              throw new OfficialHundredUnitFallbackDayRolloverError(officialFallbackOperation, reservation.quotaDay);
            }
          } catch (staleError) {
            await releaseAdmissionLeases();
            try {
              await releaseFallback(reservation.operation, { quotaDay: reservation.quotaDay });
            } catch { /* the slot stays conservatively counted until reset */ }
            throw staleError;
          }
        }
        let response: Response;
        try {
          response=await fetch(dispatchedUrl,{signal});
        } catch (error) {
          // Keep the reservation: YouTube may count a dispatched request even
          // when the transport fails. The lease expires at the next Pacific
          // reset if no charge is ever recorded; releasing here could
          // under-count real provider spend under concurrency.
          if(dispatchedProviderKey){
            failedDispatchProviders(acquisition)?.add(dispatchedProviderKey);
            if(error&&typeof error==='object')Object.assign(error,{providerKey:dispatchedProviderKey});
          }
          throw error;
        }
        trace(`after HTTP fetch at server/youtube.ts:131 (status=${response.status})`);
        if(!response.ok){
          // Hold the reservation until reset: every request, including an
          // invalid one, incurs at least one quota unit per Google's quota
          // calculator. The conservative lease prevents concurrent retries
          // from over-admitting the allocation; permanent input only stops the
          // key fan-out, it does not make the dispatch free.
          trace('before HTTP-error-body-read at server/youtube.ts:135');
          const error=await youtubeHttpError(response,trace);
          trace('after HTTP-error-body-read at server/youtube.ts:135');
          if(dispatchedProviderKey){
            const consumerSuspended=isConsumerSuspended(error);
            const runtimeRateLimited=isYouTubeRateLimited(error);
            const permanentInput=isYouTubeInputFailure(error)&&!isYouTubePageTokenFailure(error)
              &&!consumerSuspended&&!isInvalidApiKey(error)&&!isQuotaExceeded(error)&&!runtimeRateLimited;
            // A quota reservation was already written for this dispatch. Do
            // not let the scheduler re-run the whole dispatch closure up to
            // 30 times on raw 429s: each retry would reserve another full
            // request cost while the failed leases remain conservative until
            // reset. Surface it once and let the caller's bounded key
            // failover decide whether another provider is worth trying.
            if(runtimeRateLimited&&(capReservation||probeReservation)&&error&&typeof error==='object'){
              Object.assign(error,{youtubeQuotaReservationRetryBounded:true});
            }
            if(!runtimeRateLimited)failedDispatchProviders(acquisition)?.add(dispatchedProviderKey);
            if(consumerSuspended)youtubeProviderCooldown.failed(dispatchedProviderKey,'CONSUMER_SUSPENDED');
            // A dead API key is unusable like a suspended one: quarantine it for
            // the same duration so in-loop rotation reaches a healthy key instead
            // of failing every acquisition against the poisoned key.
            else if(isInvalidApiKey(error)){youtubeProviderCooldown.failed(dispatchedProviderKey,'CONSUMER_SUSPENDED');bumpInvalidApiKeyQuarantine();}
            else if(isQuotaExceeded(error))youtubeProviderCooldown.failed(dispatchedProviderKey,'DAILY_QUOTA_EXHAUSTED');
            else if(runtimeRateLimited)youtubeProviderCooldown.failed(dispatchedProviderKey,'RATE_LIMITED');
            if(error&&typeof error==='object')Object.assign(error,{providerKey:dispatchedProviderKey,providerFailureRecorded:true});
            // Failure attribution and durable hardening (best effort, never
            // masks the original error): stamp the HTTP status/API reasons
            // into the emitted event, remember bad inputs instead of
            // retrying them on every rescan, and persist dead keys so a
            // restart cannot reprobe them.
            annotateYouTubeErrorMetadata(requestMetadata, error);
            if(consumerSuspended) await persistYouTubeKeySuspension(dispatchedProviderKey,'CONSUMER_SUSPENDED').catch(()=>undefined);
            else if(isInvalidApiKey(error)) await persistYouTubeKeySuspension(dispatchedProviderKey,'INVALID_API_KEY').catch(()=>undefined);
            else if(isYouTubeInputFailure(error) && !isYouTubePageTokenFailure(error)){
              const input=extractYouTubeQuarantineInput(operation,dispatchedUrl);
              if(input) await recordYouTubeInvalidInput(input.provider,input.kind,input.value,input.operation,YOUTUBE_INPUT_QUARANTINE_TTL_MS,input.signature).catch(()=>undefined);
            }
            if(permanentInput){
              // Google charges at least one unit even for invalid requests, so
              // the dispatch lease stays conservative until reset. Only the
              // key fan-out stops: the marker makes every caller terminal.
              const permanentError=new YouTubePermanentInputError(operation,error);
              Object.assign(permanentError,{providerKey:dispatchedProviderKey,providerFailureRecorded:true});
              throw permanentError;
            }
          }
          throw error;
        }
        youtubeResponseProviderContext.set(response,{providerKey:dispatchedProviderKey,acquisition,providerFailureGeneration:dispatchFailureGeneration,keyCapReservation:capReservation ?? undefined,probeQuotaReservation:probeReservation ?? undefined});
        return response;
      }}).catch(error => {
        // executeProviderCall normalizes unknown failures into
        // ProviderCallError (classifying the "quota" wording as RATE_LIMIT).
        // The durable fallback cap is a policy terminal, not a runtime rate
        // limit: surface the typed error so the scheduler neither retries it
        // nor applies rate-pressure pacing. Quota-day rollovers and key-cap
        // control refusals are likewise not provider rate pressure.
        const capError = officialHundredUnitFallbackCapError(error);
        if (capError) throw capError;
        const rolloverError = officialHundredUnitFallbackDayRolloverError(error);
        if (rolloverError) throw rolloverError;
        if (isProbeQuotaControlError(error)) throw error;
        if (isYouTubeKeyCapError(error)) throw error;
        const wrappedCause = (error as { cause?: unknown } | null)?.cause;
        if (isProbeQuotaControlError(wrappedCause)) throw wrappedCause;
        if (isYouTubeKeyCapError(wrappedCause)) throw wrappedCause;
        throw error;
      });
    }, trace, priority, dispatchOptions);
    if(shadowObservation&&shadowAbort&&shadowOperationId){
      // The provider call (and its deadline) is complete and the scheduler
      // slot is already released. The caller receives the operation id so its
      // quota settlement can fence this exact lease. The observation is given
      // one small budget; if it is still stuck in the shadow database, abort
      // and release the response. Settlement's tombstone makes a later insert
      // harmless.
      youtubeResponseShadowOperations.set(response, shadowOperationId);
      await joinShadowObservation(shadowObservation, shadowAbort);
    }
    return response;
  } catch(error) {
    shadowAbort?.abort();
    // executeProviderCall normalizes unknown failures into ProviderCallError.
    // Cap admission failures are control-flow signals, not provider failures:
    // unwrap them so callers can see YOUTUBE_KEY_CAP_EXCEEDED/UNAVAILABLE and
    // never mark the key suspended.
    const fallbackCapError = officialHundredUnitFallbackCapError(error);
    const fallbackRolloverError = officialHundredUnitFallbackDayRolloverError(error);
    const controlError = fallbackCapError
      ?? fallbackRolloverError
      ?? (isYouTubeKeyCapError(error) || isProbeQuotaControlError(error)
        ? error
        : isYouTubeKeyCapError((error as any)?.cause) || isProbeQuotaControlError((error as any)?.cause)
          ? (error as any).cause
          : null);
    if(controlError&&typeof controlError==='object'){
      if(dispatchedProviderKey)(controlError as any).providerKey=dispatchedProviderKey;
      throw controlError;
    }
    if(dispatchedProviderKey&&error&&typeof error==='object'){
      const wrappedCause=(error as any).cause;
      const providerFailureRecorded=(error as any).providerFailureRecorded===true||(wrappedCause&&typeof wrappedCause==='object'&&(wrappedCause as any).providerFailureRecorded===true);
      Object.assign(error,{providerKey:dispatchedProviderKey,...(providerFailureRecorded?{providerFailureRecorded:true}:{})});
    }
    throw error;
  }
}

export type YouTubeAdditionalQuotaCallback = (additionalUnits: number) => Promise<void>;

/** Preserve both legacy and google.rpc ErrorInfo reasons for actionable runtime diagnostics. */
export async function youtubeHttpError(response:Response,trace?:(stage:string)=>void):Promise<Error>{
  trace?.('before response-body-json-read at server/youtube.ts:147');
  const body=await response.clone().json().catch(()=>null) as any;
  trace?.('after response-body-json-read at server/youtube.ts:147');
  const legacy=(body?.error?.errors||[]).map((item:any)=>item?.reason);
  const detailed=(body?.error?.details||[]).map((item:any)=>item?.reason);
  const providerReasons=Array.from(new Set([...legacy,...detailed].filter((reason):reason is string=>typeof reason==='string'&&reason.length>0)));
  const quotaExceeded=providerReasons.some(reason=>/^(quotaExceeded|dailyLimitExceeded)$/i.test(reason));
  const providerStatus=typeof body?.error?.status==='string'?body.error.status:'';
  return Object.assign(new Error(`YouTube HTTP ${response.status}${providerStatus?` ${providerStatus}`:''}${providerReasons.length?` (${providerReasons.join(', ')})`:''}`),{status:response.status,quotaExceeded,providerReasons});
}

/**
 * Reads a successful YouTube provider response only after validating its
 * status, content type, JSON syntax, and top-level object shape. Proxies and
 * provider edges occasionally return plain text or HTML with a successful
 * transport status; those responses are operationally retryable, not data.
 */
export function getYouTubeResponseProviderKey(response: Response): string {
  const providerKey = youtubeResponseProviderContext.get(response)?.providerKey;
  if (!providerKey) throw new Error('YOUTUBE_PROVIDER_KEY_CONTEXT_MISSING');
  return providerKey;
}

export async function readYouTubeJsonObject<T extends Record<string, any> = Record<string, any>>(response: Response, operation: string): Promise<T> {
  const context = youtubeResponseProviderContext.get(response);
  try {
    if (!response.ok) throw await youtubeHttpError(response);
    const status = response.status;
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const body = (await response.text()).trim();
    if (!body) throw new ProviderCallError(`YouTube ${operation} returned an empty response (HTTP ${status}).`, 'TRANSIENT', true, { status });
    if (!contentType.includes('json')) throw new ProviderCallError(`YouTube ${operation} returned a non-JSON response (HTTP ${status}).`, 'TRANSIENT', true, { status });
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (cause) {
      throw new ProviderCallError(`YouTube ${operation} returned invalid JSON (HTTP ${status}).`, 'TRANSIENT', true, { status, cause });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ProviderCallError(`YouTube ${operation} returned an invalid JSON object (HTTP ${status}).`, 'TRANSIENT', true, { status });
    }
    const object = parsed as Record<string, any>;
    if (object.error) {
      throw new ProviderCallError(`YouTube ${operation} returned a provider error payload (HTTP ${status}).`, 'TRANSIENT', true, { status });
    }
    if (!Array.isArray(object.items)) {
      throw new ProviderCallError(`YouTube ${operation} returned a JSON body without an items array (HTTP ${status}).`, 'TRANSIENT', true, { status });
    }
    if(context?.providerKey){
      // A rehabilitated key leaves both quarantine layers, but only when this
      // response is still current: an older in-flight success arriving after
      // a newer suspension event must not clear either layer. Candidate-aware:
      // an expired in-memory suspension can still own a durable row, so a
      // genuinely current success clears it; keys with neither stay cheap
      // (no database touch at all).
      const wasSuspended = youtubeProviderCooldown.isSuspended(context.providerKey) || youtubeProviderCooldown.hasSuspensionCandidate(context.providerKey);
      const providerSuccessIsCurrent=youtubeProviderCooldown.succeeded(context.providerKey,context.providerFailureGeneration);
      if(providerSuccessIsCurrent){
        const validatedPool=getYouTubeKeyPool();
        const validatedIndex=validatedPool.indexOf(context.providerKey);
        // Round-robin advance (not sticky): the next call starts at the
        // following eligible key so healthy keys share the workload instead
        // of one key absorbing everything until it fails. In per-key mode,
        // rotation advances synchronously at dispatch claim time so concurrent
        // completions arriving out of order cannot clobber the cursor.
        if(validatedIndex>=0 && !isYouTubeSchedulerPerKeyEnabled())activeKeyIndex=advanceYouTubeRotation(validatedPool.length,validatedIndex);
      }
      if (shouldClearYouTubeSuspension(providerSuccessIsCurrent, wasSuspended)) {
        // Generation-gated, awaited clear: another request may have
        // suspended this key after this response validated. The gate
        // rechecks the synchronously-bumped failure generation as late as
        // possible so a newer suspension's fresh durable row survives.
        // Best effort: a missed clear only delays rehabilitation.
        await clearYouTubeSuspensionIfCurrent(context.providerKey, context.providerFailureGeneration).catch(() => undefined);
      }
    }
    context?.acquisition?.providerSucceeded();
    return object as T;
  } catch (error) {
    if(context?.providerKey){
      failedDispatchProviders(context.acquisition)?.add(context.providerKey);
      if(error&&typeof error==='object')Object.assign(error,{providerKey:context.providerKey});
    }
    throw error;
  }
}

/** A request-rate limit is common to this runtime; changing project keys cannot clear it. */
export function isYouTubeRateLimited(error: unknown): boolean {
  let current: any = error;
  for (let depth = 0; current && depth < 5; depth++, current = current.cause) {
    if (current.quotaExceeded === true || isConsumerSuspended(current)) return false;
    if (current.status === 429 || current.providerReasons?.some((reason: unknown) => /^rateLimitExceeded$/i.test(String(reason)))) return true;
  }
  return false;
}

/** Detects YouTube API key rejection (HTTP 400 keyInvalid / API_KEY_INVALID). */
export function isInvalidApiKey(error: unknown): boolean {
  let current: any = error;
  for (let depth = 0; current && depth < 5; depth++, current = current.cause) {
    if (current.quotaExceeded === true) return false;
    const is400 = current.status === 400 || /\b400\b/i.test(String(current.message ?? ''));
    if (!is400) continue;
    const hasKeyReason = current.providerReasons?.some((reason: unknown) => /^(key_?invalid|api_?key_?invalid)$/i.test(String(reason)))
      || /\bkey_?invalid\b|\bapi_?key_?invalid\b/i.test(String(current.message ?? ''));
    if (hasKeyReason) return true;
  }
  return false;
}

export function isConsumerSuspended(error: unknown): boolean {
  let current: any = error;
  for (let depth = 0; current && depth < 5; depth++, current = current.cause) {
    if (current.quotaExceeded === true) return false;
    const is403 = current.status === 403 || /\b403\b/i.test(String(current.message ?? ''));
    const isPermissionDenied = /^PERMISSION_DENIED$/i.test(String(current.status ?? '')) || /\bPERMISSION_DENIED\b/i.test(String(current.message ?? ''));
    const hasSuspendedReason = current.providerReasons?.some((reason: unknown) => /^consumer_?suspended$/i.test(String(reason)))
      || /\bconsumer_?suspended\b/i.test(String(current.message ?? ''));
    // Google also reports disabled/suspended projects and restricted keys as
    // 403 ACCESS_DENIED / forbidden without the consumerSuspended reason. A
    // quota or rate-limit 403 is excluded above; these authorization denials
    // are credential-scoped and must retire the key rather than fan out across
    // the pool on every acquisition.
    // Only explicit credential-denial reasons qualify. A bare
    // PERMISSION_DENIED status/message is also used for rate limits and
    // resource-specific denials, and must not suspend a healthy key.
    const hasAuthorizationDenial = current.providerReasons?.some((reason: unknown) => /^(forbidden|access_?denied)$/i.test(String(reason)))
      // "forbidden" is specific enough to be a credential denial; generic
      // permission/access wording is not (rate limits and resource denials use it).
      || /\bforbidden\b/i.test(String(current.message ?? ''));
    if ((is403 || isPermissionDenied) && (hasSuspendedReason || hasAuthorizationDenial)) return true;
  }
  return false;
}

export function extractDiscoveredChannels(items: any[], lane: RetrievalLane, sanitizedQuery: string): DiscoveredChannelRaw[] {
  const results = new Map<string, DiscoveredChannelRaw>();
  for (const item of items) {
    const channelId = lane === 'VIDEO' ? item.snippet?.channelId : (item.id?.channelId || item.snippet?.channelId);
    const channelName = item.snippet?.channelTitle || item.snippet?.title;
    const thumb = item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url;
    if (!channelId || !channelName) continue;
    const existing = results.get(channelId);
    const videoTitle = lane === 'VIDEO' ? item.snippet?.title : undefined;
    const videoDescription = lane === 'VIDEO' ? item.snippet?.description : undefined;
    const videoId = lane === 'VIDEO' ? item.id?.videoId : undefined;
    if (existing) {
      if (videoTitle && !existing.videoTitles.includes(videoTitle)) existing.videoTitles.push(videoTitle);
      if (videoDescription && !existing.videoDescriptions?.includes(videoDescription)) existing.videoDescriptions?.push(videoDescription);
      // Keep each result's video ID alongside its title: matchedDocument only
      // retains the first result, so without this later titles lose their IDs.
      if (videoId && videoTitle && !(existing.videos || []).some(video => video.id === videoId)) {
        existing.videos = [...(existing.videos || []), { id: videoId, title: videoTitle, description: videoDescription }];
      }
      continue;
    }
    results.set(channelId, {
      channelId,
      channelName,
      youtubeUrl: `https://www.youtube.com/channel/${channelId}`,
      // A VIDEO search snippet describes the matched video, not the channel.
      // Preserve it as retrieval provenance and leave About unknown until the
      // authoritative channels resource is hydrated.
      description: lane === 'VIDEO' ? '' : (item.snippet?.description || ''),
      // Query-text fallback removed: the search query is not a video title and
      // must never carry VIDEO_TITLE provenance downstream. Retrieval context
      // is preserved separately on matchedDocument.
      videoTitles: videoTitle ? [videoTitle] : [],
      videoDescriptions: videoDescription ? [videoDescription] : [],
      videos: videoId && videoTitle ? [{ id: videoId, title: videoTitle, description: videoDescription }] : [],
      // VIDEO-search snippets are retrieval-selected, not a recent-channel
      // sample: they must never vote in the aggregated-language country path.
      videoDescriptionsAuthoritative: false,
      locationTag: item.snippet?.country || undefined,
      channelLinks: [],
      channelThumbnailUrl: thumb,
      matchedDocument: lane==='VIDEO'
        ? {type:'VIDEO',providerNativeId:item.id?.videoId,title:videoTitle,description:videoDescription,publishedAt:item.snippet?.publishedAt,locator:item.id?.videoId?`youtube:video:${item.id.videoId}`:undefined}
        : {type:'CHANNEL',providerNativeId:channelId,title:item.snippet?.title,description:item.snippet?.description,locator:`youtube:channel:${channelId}`}
    });
  }
  return [...results.values()];
}

/**
 * Searches real YouTube channels using API key rotation and fails explicitly
 * when no key can serve the request; production discovery never synthesizes results.
 */
export async function searchYouTubeChannels(
  query: string,
  countryName: string,
  vocab?: CountryVocabulary,
  lane: RetrievalLane = 'VIDEO',
  ordering: SearchOrdering = 'RELEVANCE',
  priority: YouTubeRequestPriority = 'autonomous'
): Promise<DiscoveredChannelRaw[]> {
  return (await searchYouTubeChannelPage(query, countryName, vocab, lane, null, ordering, undefined, priority)).channels;
}

/** Resolve a staged locator only through the official YouTube Data API. Handles use
 * channels.list(forHandle); video IDs use videos.list(snippet). No text-name
 * matching is permitted because ambiguous names are not authoritative identity. */
export async function resolveYouTubeLocatorAuthoritatively(identity: string, type: 'HANDLE' | 'VIDEO_ID' | 'CHANNEL_ID'): Promise<string | null> {
  assertOfficialYouTubeQuotaOriginKnown('resolveYouTubeLocatorAuthoritatively');
  if (type === 'CHANNEL_ID') return /^UC[A-Za-z0-9_-]{22}$/.test(identity) ? identity : null;
  const keys = getYouTubeKeyPool();
  if (!keys.length) throw new Error('YOUTUBE_RESOLUTION_CAPACITY_UNAVAILABLE');
  const acquisition = youtubePoolBackoff.beginAcquisition();
  try {
    const providerIndexes = await availableKeyIndexes(keys, 1);
    for (let attempt = 0; attempt < providerIndexes.length; attempt++) {
      const index = providerIndexes[attempt];
      const apiKey = keys[index];
      const url = type === 'HANDLE'
        ? buildYouTubeApiUrl('channels', apiKey, { part: 'id', forHandle: identity.replace(/^@/, '') })
        : buildYouTubeApiUrl('videos', apiKey, { part: 'snippet', id: identity });
      try {
        const response = await youtubeFetch(url, `resolve-${type.toLowerCase()}`, 1, attempt + 1, acquisition, 'enrichment', apiKey);
        await accountYouTubeQuotaResponse(response, 1);
        const data = await readYouTubeJsonObject(response, `resolve-${type.toLowerCase()}`);
        const channelId = type === 'HANDLE' ? data.items?.[0]?.id : data.items?.[0]?.snippet?.channelId;
        if (typeof channelId === 'string' && /^UC[A-Za-z0-9_-]{22}$/.test(channelId)) return channelId;
        return null;
      } catch (error) {
        // Probe allocation is global for the day; do not rotate keys.
        if (isProbeQuotaControlError(error)) throw error;
        // A permanent invalid input (deleted handle/video) will fail on every
        // key; one attempt is the authoritative answer.
        if (isYouTubePermanentInputError(error)) throw error;
        // The loop may run on a preflight-filtered subset; compare against the
        // subset actually attempted so the final provider failure propagates
        // instead of being reported as an empty resolution.
        if (attempt === providerIndexes.length - 1) throw error;
      }
    }
    return null;
  } finally {
    acquisition.release();
  }
}

export interface YouTubeChannelPage {
  channels: DiscoveredChannelRaw[];
  nextPageToken: string | null;
  rawResultCount: number;
}

/** Fetch one explicit result page so durable callers can resume without replaying pages. */
export async function searchYouTubeChannelPage(
  query: string,
  countryName: string,
  vocab?: CountryVocabulary,
  lane: RetrievalLane = 'VIDEO',
  pageToken?: string | null,
  ordering: SearchOrdering = 'RELEVANCE',
  onAdditionalQuota?: YouTubeAdditionalQuotaCallback,
  priority: YouTubeRequestPriority = 'autonomous',
  lifecycle?: YouTubeProviderLifecycle,
  /**
   * Opt-in P2 window treatment (validated publishedAfter/Before bounds).
   * Absent means an unwindowed search; existing callers are unaffected.
   */
  searchWindow?: { publishedAfter?: string; publishedBefore?: string } | null
): Promise<YouTubeChannelPage> {
  assertOfficialYouTubeQuotaOriginKnown('searchYouTubeChannelPage');
  const sanitizedQuery = sanitizeSearchQuery(query, countryName);
  if (!sanitizedQuery) return { channels: [], nextPageToken: null, rawResultCount: 0 };
  const searchHints = countrySearchHints(countryName, vocab?.languages || [], lifecycle?.preferredLanguage);
  // Invariant guard: countrySearchHints already resolves a provider-supported
  // value, but a future profile or caller must fail before dispatch instead of
  // sending a value YouTube rejects and quarantining the query.
  const relevanceLanguage = assertYouTubeRelevanceLanguage(searchHints.relevanceLanguage);
  const searchType = lane === 'VIDEO' ? 'video' : 'channel';
  // Fail fast on a durably quarantined request shape before touching any key.
  // The signature scopes the block to this provider/operation/parameter set.
  await throwIfYouTubeInputQuarantined('search', {
    query: sanitizedQuery,
    signature: youtubeRequestSignature('youtube', 'search', {
      part: 'snippet', type: searchType, order: youtubeOrder(ordering),
      regionCode: searchHints.regionCode, relevanceLanguage,
      publishedAfter: searchWindow?.publishedAfter,
      publishedBefore: searchWindow?.publishedBefore,
    }),
  });

  const keyPool = getYouTubeKeyPool();
  const configuredMaxResults = Number(await getAppSetting('youtube_discovery_max_results', process.env.YOUTUBE_DISCOVERY_MAX_RESULTS || '25'));
  const maxResults = Math.min(50, Math.max(10, Number.isFinite(configuredMaxResults) ? configuredMaxResults : 25));

  if (keyPool.length === 0) {
    throw new Error('YouTube discovery requires at least one configured YouTube API key.');
  }
  await recordExecutionStage('PROVIDER_ACQUISITION','REACHED',{provider:'youtube',configuredKeys:keyPool.length});
  const acquisition = youtubePoolBackoff.beginAcquisition();
  let quotaExceededCount = 0;
  let providerQuotaExceededCount = 0;
  let attemptedKeyCount = 0;

  try { if (keyPool.length > 0) {
    const providerIndexes = await availableKeyIndexes(keyPool, 100);
    attemptedKeyCount = providerIndexes.length;
    for (let attempt = 0; attempt < providerIndexes.length; attempt++) {
      const currentIndex = providerIndexes[attempt];
      const apiKey = keyPool[currentIndex];

      if (attempt > 0) await onAdditionalQuota?.(100);
      try {
        console.log(`[YouTube API Pool] Attempting search with key #${currentIndex + 1}/${keyPool.length} (${apiKey.slice(0, 6)}...)...`);
        console.log(`[YouTube Outbound Trace] search attempt log returned; constructing request for key #${currentIndex + 1}, attempt ${attempt + 1}`);
        const searchUrl = buildYouTubeApiUrl('search', apiKey, {
          part: 'snippet', type: searchType, order: youtubeOrder(ordering),
          q: sanitizedQuery, maxResults, pageToken: pageToken || undefined,
          regionCode: searchHints.regionCode, relevanceLanguage,
          ...(searchWindow?.publishedAfter ? { publishedAfter: searchWindow.publishedAfter } : {}),
          ...(searchWindow?.publishedBefore ? { publishedBefore: searchWindow.publishedBefore } : {})
        });

        console.log(`[YouTube Outbound Trace] search-${attempt + 1} before youtubeFetch at server/youtube.ts:255`);
        const res = await youtubeFetch(searchUrl,'search',100,attempt+1,acquisition,priority,apiKey,lifecycle);
        console.log(`[YouTube Outbound Trace] search-${attempt + 1} after youtubeFetch at server/youtube.ts:255`);

        if (res.ok) {
          console.log(`[YouTube Outbound Trace] search-${attempt + 1} before quota-write at server/youtube.ts:261`);
          await accountYouTubeQuotaResponse(res, 100); // 100 units for YouTube Search call
          console.log(`[YouTube Outbound Trace] search-${attempt + 1} after quota-write at server/youtube.ts:261`);
          console.log(`[YouTube Outbound Trace] search-${attempt + 1} before success-body-read at server/youtube.ts:264`);
          const data = await readYouTubeJsonObject(res, 'search');
          console.log(`[YouTube Outbound Trace] search-${attempt + 1} after success-body-read at server/youtube.ts:264`);
          const results = extractDiscoveredChannels(data.items || [], lane, sanitizedQuery);

          console.log(`[YouTube API Pool] Key #${currentIndex + 1} succeeded. ${lane} lane discovered ${results.length} unique channels.`);
          // An empty successful response is authoritative. Retrying the same
          // query against every key would multiply quota cost without changing it.
          return { channels: results, nextPageToken: data.nextPageToken || null, rawResultCount: (data.items || []).length };
        }
      } catch (e) {
        // A successful response that cannot be accounted must not be fetched
        // again with another key; the provider already spent the units.
        if(isYouTubeQuotaAccountingError(e))throw e;
        // A probe refusal is a single day-wide bucket, not a key failure.
        if(isProbeQuotaControlError(e))throw e;
        // A permanent invalid input (bad query, expired resource) cannot be
        // fixed by another key.
        if(isYouTubePermanentInputError(e))throw e;
        recordProviderFailure(apiKey, e);
        // Local key-cap refusals are classified as quota exhaustion so the
        // pool rotates, but they never reached YouTube. Only real provider
        // quota responses may feed the independent provider-quota stop guard.
        if (isProviderQuotaFailure(e)) providerQuotaExceededCount++;
        if (isQuotaExceeded(e)) quotaExceededCount++;
        console.warn(`[YouTube API Pool] Key #${currentIndex + 1} fetch error:`, e);
      }
    }
    acquisition.providerFailed(quotaExceededCount === providerIndexes.length ? 'QUOTA_EXHAUSTED' : 'INDETERMINATE');
    throwIfAllProvidersCoolingDown(keyPool);
    console.warn('[YouTube API Pool] All API keys in pool encountered quotaExceeded or error or returned no results.');
  }

  throw buildYouTubeDiscoveryTerminalError(providerQuotaExceededCount, attemptedKeyCount);
  } finally { acquisition.release(); }
}

/**
 * True only for actual provider quota responses. Local key-cap refusals are
 * also classified as quota exhaustion by `isQuotaExceeded` so callers rotate
 * to another key, but they never reached YouTube and must not feed the
 * independent provider-quota stop guard. Wrapped causes are inspected because
 * provider calls may preserve the original control error there.
 */
export function isProviderQuotaFailure(error: unknown): boolean {
  if (!isQuotaExceeded(error)) return false;
  let current: any = error;
  for (let depth = 0; current && depth < 5; depth++, current = current.cause) {
    if (isYouTubeKeyCapError(current)) return false;
  }
  return true;
}

/**
 * Preserve a countable provider-quota signal when every discovery key fails.
 * The per-key errors are swallowed by the rotation loop, so without this
 * metadata `failJob` would persist only the generic terminal message and the
 * cap monitor could not count the provider quota failures.
 */
export function buildYouTubeDiscoveryTerminalError(
  providerQuotaExceededCount: number,
  attemptedKeys: number,
): Error {
  const quotaExhausted = attemptedKeys > 0 && providerQuotaExceededCount === attemptedKeys;
  const error = new Error(quotaExhausted
    ? 'All configured YouTube API keys reported quota exhaustion for this discovery request.'
    : 'All configured YouTube API keys failed for this discovery request.');
  if (providerQuotaExceededCount > 0) {
    Object.assign(error, { quotaExceeded: true, providerReasons: ['quotaExceeded'] });
  }
  return error;
}

/**
 * Fetches recent video titles and descriptions for a channel using YouTube Data API.
 * Rotates API key pool automatically.
 */
export interface RecentVideoDescription {
  /** Search-result video ID; null only when the API response omits it. */
  videoId: string | null;
  description: string;
}
export async function fetchRecentVideoDescriptionsFromAPI(channelId: string): Promise<string[]> {
  return (await fetchRecentVideoDescriptionsWithIds(channelId)).map(item => item.description);
}

/**
 * ID-aware variant of the recent-video description fetch. Returns the same
 * description set as fetchRecentVideoDescriptionsFromAPI, each paired with
 * its source video ID so overlapping acquisitions (API vs keyless scrape of
 * the same uploads) merge by video instead of by exact text. Quota, rotation,
 * retry, and error semantics are identical — this is the same code path.
 */
export type RecentVideoDescriptionMethod = 'rss' | 'uploads' | 'innertube' | 'search';

export interface RecentVideoDescriptionsDetailed {
  items: RecentVideoDescription[];
  method: RecentVideoDescriptionMethod;
  cacheHits: number;
  fetchedVideoIds: number;
}

/** Parse video IDs from a YouTube channel RSS/Atom uploads feed, in feed order. */
export function parseRssVideoIds(xml: string, limit = 15): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of String(xml || '').matchAll(/<yt:videoId>([^<]+)<\/yt:videoId>/g)) {
    const id = match[1].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= limit) break;
  }
  return ids;
}

/**
 * Coverage gate for the cheap recent-video methods. Success means the
 * channel's recent videos were *authoritatively observed* (metadata acquired
 * for at least half the candidate IDs), regardless of description length:
 * Shorts/sparse creators legitimately have short or empty descriptions, and
 * re-fetching the same videos via the next method would only re-discover
 * that. Missing metadata (fetch failures, gaps) still falls through.
 */
export function assessRecentDescriptionsCoverage(
  items: RecentVideoDescription[],
  candidateIds: number,
  metadataAcquired?: number,
): { withDescription: number; metadataAcquired: number; coverageOk: boolean } {
  const withDescription = items.filter(item => (item.description || '').length > 20).length;
  const acquired = metadataAcquired ?? items.length;
  return {
    withDescription,
    metadataAcquired: acquired,
    coverageOk: candidateIds > 0 && acquired >= Math.max(1, Math.ceil(candidateIds * 0.5)),
  };
}

function decodeXmlEntities(text: string): string {
  return String(text || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Parse RSS/Atom entries: video ID paired with its media:description. */
export function parseRssEntries(xml: string, limit = 15): Array<{ videoId: string; description: string }> {
  const entries: Array<{ videoId: string; description: string }> = [];
  const seen = new Set<string>();
  for (const match of String(xml || '').matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const body = match[1];
    const videoId = body.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1]?.trim() || '';
    if (!videoId || seen.has(videoId)) continue;
    seen.add(videoId);
    const rawDescription = body.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1] || '';
    entries.push({ videoId, description: decodeXmlEntities(rawDescription) });
    if (entries.length >= limit) break;
  }
  return entries;
}

async function fetchRssEntries(channelId: string): Promise<Array<{ videoId: string; description: string }>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36' },
    });
    if (!res.ok) return [];
    return parseRssEntries(await res.text());
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Quota-free RSS video entries (Atom entry titles + publication dates) for
 * sparse channels. Best-effort: any failure returns [] so callers fall
 * through unchanged. `publishedAt` is the raw Atom <published> timestamp
 * when present, preserving the engine's recency signal.
 */
export async function fetchRssVideoEntries(
  channelId: string,
  limit = 15,
): Promise<Array<{ title: string; publishedAt?: string }>> {
  if (limit <= 0) return [];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36' },
      });
      if (!res.ok) return [];
      const xml = await res.text();
      const entries: Array<{ title: string; publishedAt?: string }> = [];
      for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
        const title = /<title>([\s\S]*?)<\/title>/.exec(match[1])?.[1] || '';
        const decoded = decodeXmlEntities(title).replace(/\s+/g, ' ').trim();
        const published = /<published>([\s\S]*?)<\/published>/.exec(match[1])?.[1]?.trim();
        if (decoded) entries.push(published ? { title: decoded, publishedAt: published } : { title: decoded });
        if (entries.length >= limit) break;
      }
      return entries;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return [];
  }
}

export async function fetchRssVideoTitles(channelId: string, limit = 15): Promise<string[]> {
  const entries = await fetchRssVideoEntries(channelId, limit);
  return entries.map((entry) => entry.title);
}

async function cachedDescriptionsByVideoId(channelId: string, videoIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (!videoIds.length) return found;
  try {
    const db = await getDb();
    const res = await db.query(
      `SELECT provider_native_id, normalized_text FROM evidence_documents
       WHERE channel_id=$1 AND document_type='VIDEO_DESCRIPTION' AND provider_native_id = ANY($2::text[])
         AND observed_at > now() - interval '30 days'
       ORDER BY observed_at DESC`,
      [channelId, videoIds],
    );
    for (const row of res.rows || []) {
      const id = String(row.provider_native_id || '');
      const text = String(row.normalized_text || '');
      if (id && text && !found.has(id)) found.set(id, text);
    }
  } catch {
    // Cache is best-effort: misses fall through to videos.list below.
  }
  return found;
}

async function fetchJsonViaKeyRotation(
  buildUrl: (apiKey: string) => string,
  operation: string,
  units: number,
): Promise<any> {
  const keyPool = getYouTubeKeyPool();
  if (!keyPool.length) throw new Error(`${operation} unavailable: no provider is configured.`);
  const acquisition = youtubePoolBackoff.beginAcquisition();
  try {
    const providerIndexes = await availableKeyIndexes(keyPool, units);
    let lastError: unknown;
    for (let attempt = 0; attempt < providerIndexes.length; attempt++) {
      const apiKey = keyPool[providerIndexes[attempt]];
      let accounted = false;
      try {
        const res = await youtubeFetch(buildUrl(apiKey), operation, units, attempt + 1, acquisition, 'enrichment', apiKey);
        // Settle the dispatched unit before parsing (house pattern from
        // fetchVideoSnippetsByIds): a malformed successful response must
        // not rotate to another key and charge twice.
        await accountYouTubeQuotaResponse(res, units);
        accounted = true;
        if (!res.ok) throw new Error(`${operation} HTTP ${res.status}`);
        return await readYouTubeJsonObject(res, operation);
      } catch (e) {
        if (accounted) throw e;
        if (isYouTubeQuotaAccountingError(e) || isProbeQuotaControlError(e) || isYouTubePermanentInputError(e)) throw e;
        recordProviderFailure(apiKey, e);
        lastError = e;
      }
    }
    acquisition.providerFailed('INDETERMINATE');
    throwIfAllProvidersCoolingDown(keyPool);
    throw lastError instanceof Error ? lastError : new Error(`${operation} failed for every configured provider.`);
  } finally {
    acquisition.release();
  }
}

async function fetchUploadsEntries(channelId: string): Promise<Array<{ videoId: string; description: string }>> {
  try {
    const signature = youtubeRequestSignature('youtube', 'channel-details', { id: channelId, part: 'contentDetails' });
    const quarantined = await isYouTubeInputQuarantined('youtube', 'channelId', normalizeYouTubeQuarantineInput('channelId', channelId), 'channel-details', signature).catch(() => false);
    if (quarantined) return [];
    const channel = await fetchJsonViaKeyRotation(
      key => buildYouTubeApiUrl('channels', key, { part: 'contentDetails', id: channelId }),
      'channel-details',
      1,
    );
    const playlistId = channel.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!playlistId) return [];
    const playlist = await fetchJsonViaKeyRotation(
      key => buildYouTubeApiUrl('playlistItems', key, { part: 'snippet,contentDetails', playlistId, maxResults: '15' }),
      'channel-uploads',
      1,
    );
    const entries: Array<{ videoId: string; description: string }> = [];
    const seen = new Set<string>();
    for (const item of playlist.items || []) {
      const videoId = String(item.contentDetails?.videoId || '');
      if (!videoId || seen.has(videoId)) continue;
      seen.add(videoId);
      entries.push({ videoId, description: String(item.snippet?.description || '') });
      if (entries.length >= 15) break;
    }
    return entries;
  } catch (e) {
    // Unsettled charges and probe-control refusals must surface, not be
    // swallowed into a silent fallback that spends again.
    if (isYouTubeQuotaAccountingError(e) || isProbeQuotaControlError(e)) throw e;
    return [];
  }
}

export interface RecentDescriptionsDeps {
  quarantineCheck?: (channelId: string) => Promise<void>;
  rssEntries?: (channelId: string) => Promise<Array<{ videoId: string; description: string }>>;
  uploadsEntries?: (channelId: string) => Promise<Array<{ videoId: string; description: string }>>;
  innertubeEntries?: (channelId: string) => Promise<Array<{ videoId: string; description: string }>>;
  searchFallback?: (channelId: string) => Promise<RecentVideoDescription[]>;
  cachedDescriptions?: (channelId: string, videoIds: string[]) => Promise<Map<string, string>>;
  /** Optional coverage-gate override; production uses the authoritative-metadata rule. */
  assessCoverage?: typeof assessRecentDescriptionsCoverage;
  /** Optional per-channel fallback cooldown state/clock seam. */
  recentSearchFallbackState?: Map<string, number>;
  /** Optional per-channel in-flight fallback seam (tests use an isolated map). */
  recentSearchFallbackInFlightState?: Map<string, Promise<RecentVideoDescription[]>>;
  nowMs?: () => number;
}

function isTerminalEnrichmentError(error: unknown): boolean {
  return isYouTubeQuotaAccountingError(error)
    || isProbeQuotaControlError(error)
    || isYouTubePermanentInputError(error)
    || isYouTubeKeyCapError(error)
    || (error as { name?: string } | null)?.name === 'YouTubeProvidersCoolingDownError';
}

async function resolveRecentDescriptions(
  channelId: string,
  entries: Array<{ videoId: string; description: string }>,
  deps: RecentDescriptionsDeps,
  sharedFetched: Map<string, string>,
): Promise<{ items: RecentVideoDescription[]; cacheHits: number; fetchedVideoIds: number; metadataAcquired: number }> {
  const videoIds = entries.map(entry => entry.videoId);
  const resolved = new Map<string, string>();
  // RSS media:description and playlistItems snippet descriptions are
  // byte-identical to videos.list output (verified in production), and an
  // empty description in either source is authoritative for that video:
  // entry IDs are therefore never detail-fetched. The evidence cache only
  // fills gaps at zero quota cost, bounded by the 30-day freshness window.
  for (const entry of entries) {
    if (entry.description) resolved.set(entry.videoId, entry.description);
  }
  for (const [id, text] of sharedFetched) {
    if (videoIds.includes(id) && text && !resolved.has(id)) resolved.set(id, text);
  }
  let cacheHits = 0;
  const stillMissing = videoIds.filter(id => !resolved.has(id));
  if (stillMissing.length) {
    const cached = deps.cachedDescriptions
      ? await deps.cachedDescriptions(channelId, stillMissing).catch(() => new Map<string, string>())
      : await cachedDescriptionsByVideoId(channelId, stillMissing);
    for (const id of stillMissing) {
      const text = cached.get(id);
      if (text) { resolved.set(id, text); sharedFetched.set(id, text); cacheHits++; }
    }
  }
  const items: RecentVideoDescription[] = [];
  for (const id of videoIds) {
    const description = resolved.get(id) || '';
    if (description) items.push({ videoId: id, description });
  }
  // Every entry is itself an authoritative metadata record from RSS or the
  // uploads playlist, so metadata coverage is the entry count.
  return { items, cacheHits, fetchedVideoIds: 0, metadataAcquired: videoIds.length };
}

/** Last-resort search.list attempts per channel (cooldown bound, see detailed). */
const recentSearchFallbackAt = new Map<string, number>();
/**
 * One in-flight last-resort search per channel. Concurrent requests for the
 * same channel share this promise instead of each dispatching another 101-unit
 * official search before the first one records the cooldown timestamp.
 */
const recentSearchFallbackInFlight = new Map<string, Promise<RecentVideoDescription[]>>();
const RECENT_SEARCH_FALLBACK_COOLDOWN_MS = 10 * 60_000;

function recentSearchFallbackCoolingDown(
  channelId: string,
  state: Map<string, number> = recentSearchFallbackAt,
  nowMs: number = Date.now(),
): boolean {
  const at = state.get(channelId);
  return at !== undefined && nowMs - at < RECENT_SEARCH_FALLBACK_COOLDOWN_MS;
}

function recordRecentSearchFallback(
  channelId: string,
  state: Map<string, number> = recentSearchFallbackAt,
  nowMs: number = Date.now(),
): void {
  if (state.size > 5_000) {
    const oldest = [...state.entries()].sort((a, b) => a[1] - b[1]).slice(0, 1_000);
    for (const [id] of oldest) state.delete(id);
  }
  state.set(channelId, nowMs);
}

export type OfficialHundredUnitFallbackOperation = 'recent-videos-search' | 'enrichment-playlists';

const OFFICIAL_HUNDRED_UNIT_FALLBACK_DEFAULTS: Record<OfficialHundredUnitFallbackOperation, number> = {
  'recent-videos-search': 50,
  'enrichment-playlists': 10,
};

/**
 * Daily cap for legacy 100-unit official search.list fallbacks. Primary
 * acquisition paths are quota-free (RSS / uploads playlist for recent
 * descriptions, InnerTube channel listings for playlists); official search.list
 * is only a bounded last resort. Set the env var to 0 to disable the fallback.
 */
export function officialHundredUnitFallbackDailyMax(
  operation: OfficialHundredUnitFallbackOperation,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const envName = operation === 'recent-videos-search'
    ? 'RECENT_VIDEO_SEARCH_FALLBACK_DAILY_MAX'
    : 'PLAYLIST_SEARCH_FALLBACK_DAILY_MAX';
  const raw = env[envName];
  const fallback = OFFICIAL_HUNDRED_UNIT_FALLBACK_DEFAULTS[operation];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(5_000, Math.max(0, Math.floor(parsed)));
}

/** Durable, deployment-shared daily cap for legacy 100-unit official search fallbacks. */
export interface OfficialHundredUnitFallbackReservation {
  allowed: boolean;
  operation: OfficialHundredUnitFallbackOperation;
  quotaDay: string;
  used: number;
  dailyMax: number;
}

export class OfficialHundredUnitFallbackCapError extends Error {
  readonly code = 'OFFICIAL_HUNDRED_UNIT_FALLBACK_CAPPED';
  readonly retryable = true;
  readonly operation: OfficialHundredUnitFallbackOperation;
  readonly quotaDay: string;
  readonly dailyMax: number;
  readonly retryAt: number;
  readonly retryAfterMs: number;
  constructor(operation: OfficialHundredUnitFallbackOperation, quotaDay: string, dailyMax: number, nowMs: number, cause?: unknown) {
    const retryAt = getNextYouTubeQuotaResetAt(new Date(nowMs));
    super(
      `Official 100-unit ${operation} fallback is capped for YouTube quota day ${quotaDay} (daily max ${dailyMax}).`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'OfficialHundredUnitFallbackCapError';
    this.operation = operation;
    this.quotaDay = quotaDay;
    this.dailyMax = dailyMax;
    this.retryAt = retryAt;
    this.retryAfterMs = Math.max(0, retryAt - nowMs);
  }
}

export function isOfficialHundredUnitFallbackOperation(operation: string): operation is OfficialHundredUnitFallbackOperation {
  return operation === 'recent-videos-search' || operation === 'enrichment-playlists';
}

export function isOfficialHundredUnitFallbackCapError(error: unknown): error is OfficialHundredUnitFallbackCapError {
  return error instanceof OfficialHundredUnitFallbackCapError
    || (error as { code?: unknown } | null)?.code === 'OFFICIAL_HUNDRED_UNIT_FALLBACK_CAPPED';
}

/**
 * The durable fallback reservation was created for the quota day that was
 * current when it started waiting on SQL. If that wait crosses the Pacific
 * reset, the reservation must be released and the request retried/deferred:
 * dispatching a new-day request against yesterday's allowance under-counts
 * today's shared fallback budget.
 */
export class OfficialHundredUnitFallbackDayRolloverError extends Error {
  readonly code = 'OFFICIAL_HUNDRED_UNIT_FALLBACK_DAY_ROLLOVER';
  readonly retryable = true;
  readonly providerFailureRecorded = true;
  readonly markSuspension = false;
  constructor(
    readonly operation: OfficialHundredUnitFallbackOperation,
    readonly quotaDay: string,
  ) {
    super(`Official 100-unit ${operation} fallback reservation crossed the Pacific quota day before dispatch.`);
    this.name = 'OfficialHundredUnitFallbackDayRolloverError';
  }
}

function officialHundredUnitFallbackCapError(error: unknown): OfficialHundredUnitFallbackCapError | null {
  let current: unknown = error;
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    if (isOfficialHundredUnitFallbackCapError(current)) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function officialHundredUnitFallbackDayRolloverError(error: unknown): OfficialHundredUnitFallbackDayRolloverError | null {
  let current: unknown = error;
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    if (current instanceof OfficialHundredUnitFallbackDayRolloverError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

const officialFallbackWarnedDays = new Set<string>();

/**
 * Reserve one 100-unit fallback attempt in shared `app_settings` state. The
 * conditional UPSERT is a single atomic statement across replicas/restarts:
 * each row is keyed by operation and the YouTube Pacific quota day, and its
 * integer counter only increments while strictly below the configured cap.
 * Refusal is fail-closed (including a malformed stored counter).
 */
export async function reserveOfficialHundredUnitFallbackCall(
  operation: OfficialHundredUnitFallbackOperation,
  opts: {
    nowMs?: number;
    dailyMax?: number;
    db?: { query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };
  } = {},
): Promise<OfficialHundredUnitFallbackReservation> {
  const nowMs = opts.nowMs ?? Date.now();
  const quotaDay = getYouTubeQuotaDay(new Date(nowMs));
  const dailyMax = opts.dailyMax ?? officialHundredUnitFallbackDailyMax(operation);
  if (!Number.isFinite(dailyMax) || dailyMax <= 0) {
    return { allowed: false, operation, quotaDay, used: 0, dailyMax: 0 };
  }
  const key = `youtube_official_100_unit_fallback:${operation}:${quotaDay}`;
  const db = opts.db ?? await getDb();
  const reserved = await db.query(
    `INSERT INTO app_settings(setting_key,setting_value)
     VALUES($1,'1')
     ON CONFLICT(setting_key) DO UPDATE
       SET setting_value = ((app_settings.setting_value)::bigint + 1)::text
       WHERE app_settings.setting_value ~ '^[0-9]+$'
         AND (app_settings.setting_value)::bigint < $2
     RETURNING setting_value`,
    [key, dailyMax],
  );
  const stored = reserved.rows[0]?.setting_value;
  const used = Number(stored);
  if (Number.isFinite(used) && used > 0) {
    return { allowed: true, operation, quotaDay, used, dailyMax };
  }
  if (!officialFallbackWarnedDays.has(key)) {
    officialFallbackWarnedDays.add(key);
    if (officialFallbackWarnedDays.size > 256) officialFallbackWarnedDays.clear();
    console.warn(JSON.stringify({
      event: 'youtube_official_100_unit_fallback_capped',
      operation,
      dailyMax,
      quotaDay,
      timestamp: new Date(nowMs).toISOString(),
    }));
  }
  return { allowed: false, operation, quotaDay, used: dailyMax, dailyMax };
}

/**
 * Return one reserved fallback slot when dispatch did not happen (for example,
 * the provider deadline aborted while the durable reservation was pending).
 * Decrements only a numeric positive counter so a corrupt value fails closed;
 * the quota day of the original reservation is used even across midnight.
 */
export async function releaseOfficialHundredUnitFallbackCall(
  operation: OfficialHundredUnitFallbackOperation,
  opts: {
    quotaDay?: string;
    nowMs?: number;
    db?: { query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };
  } = {},
): Promise<void> {
  const quotaDay = opts.quotaDay ?? getYouTubeQuotaDay(new Date(opts.nowMs ?? Date.now()));
  const key = `youtube_official_100_unit_fallback:${operation}:${quotaDay}`;
  const db = opts.db ?? await getDb();
  await db.query(
    `UPDATE app_settings
        SET setting_value = ((app_settings.setting_value)::bigint - 1)::text
      WHERE setting_key = $1
        AND app_settings.setting_value ~ '^[0-9]+$'
        AND (app_settings.setting_value)::bigint > 0`,
    [key],
  );
}

/**
 * Read-only view of the shared fallback counter (used by operations audits and
 * tests). Returns 0 when no row exists for the active quota day.
 */
export async function officialHundredUnitFallbackUsedToday(
  operation: OfficialHundredUnitFallbackOperation,
  opts: {
    nowMs?: number;
    db?: { query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };
  } = {},
): Promise<number> {
  const nowMs = opts.nowMs ?? Date.now();
  const quotaDay = getYouTubeQuotaDay(new Date(nowMs));
  const key = `youtube_official_100_unit_fallback:${operation}:${quotaDay}`;
  const db = opts.db ?? await getDb();
  const result = await db.query('SELECT setting_value FROM app_settings WHERE setting_key=$1', [key]);
  const value = Number(result.rows[0]?.setting_value);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Recent-video descriptions via the cheapest reliable source first:
 * RSS entries (0 units; media:description is byte-identical to
 * videos.list) -> evidence-document cache fills empty entry descriptions
 * (0 units, 30-day freshness) -> uploads playlist entries (2 units;
 * snippet descriptions likewise verified identical) -> keyless InnerTube
 * channel videos (0 official units) -> the legacy official search.list path
 * (101 units, daily-capped and cooldown-bound) as final fallback.
 * Entry IDs are authoritative metadata records: they are never
 * detail-fetched via videos.list, and fetchedVideoIds is therefore
 * always 0 for the rss/uploads/innertube methods (kept for reporting symmetry).
 * Coverage is authoritative-metadata based (>=50% of candidate IDs
 * observed), so legitimately short/empty descriptions (Shorts creators)
 * do not trigger redundant fallbacks. A failed final search propagates
 * instead of returning a partial sample as success; terminal
 * quota/accounting/probe/permanent/cooling errors always propagate.
 */
export async function fetchRecentVideoDescriptionsDetailed(
  channelId: string,
  deps: RecentDescriptionsDeps = {},
): Promise<RecentVideoDescriptionsDetailed> {
  assertOfficialYouTubeQuotaOriginKnown('fetchRecentVideoDescriptionsWithIds');
  if (!channelId) return { items: [], method: 'search', cacheHits: 0, fetchedVideoIds: 0 };
  if (deps.quarantineCheck) {
    await deps.quarantineCheck(channelId);
  } else {
    await throwIfYouTubeInputQuarantined('recent-videos-search', {
      channelId,
      signature: youtubeRequestSignature('youtube', 'recent-videos-search', {
        part: 'snippet', channelId, order: 'date', type: 'video',
      }),
    });
  }
  // No upfront no-provider throw: RSS + evidence cache can legitimately
  // produce a full sample with zero configured keys. Provider-needing
  // stages fail individually below and fall through in order.

  let best: (RecentVideoDescriptionsDetailed & { _coverage: ReturnType<typeof assessRecentDescriptionsCoverage> }) | null = null;
  const sharedFetched = new Map<string, string>();
  const assessCoverage = deps.assessCoverage || assessRecentDescriptionsCoverage;
  const cooldownState = deps.recentSearchFallbackState || recentSearchFallbackAt;
  const nowMs = deps.nowMs || Date.now;
  const attempts: Array<{ method: 'rss' | 'uploads' | 'innertube'; loadEntries: () => Promise<Array<{ videoId: string; description: string }>> }> = [
    { method: 'rss', loadEntries: () => (deps.rssEntries ? deps.rssEntries(channelId) : fetchRssEntries(channelId)) },
    { method: 'uploads', loadEntries: () => (deps.uploadsEntries ? deps.uploadsEntries(channelId) : fetchUploadsEntries(channelId)) },
    {
      method: 'innertube',
      loadEntries: async () => {
        if (deps.innertubeEntries) return deps.innertubeEntries(channelId);
        const { fetchChannelVideoDescriptionsViaInnertube } = await import('./youtubeInnertubeProvider');
        const sample = await fetchChannelVideoDescriptionsViaInnertube(channelId, { maxVideos: 10 });
        return sample.items
          .filter(item => Boolean(item.videoId))
          .map(item => ({ videoId: item.videoId, description: String(item.description || '') }));
      },
    },
  ];
  for (const attempt of attempts) {
    let entries: Array<{ videoId: string; description: string }>;
    try {
      entries = await attempt.loadEntries();
    } catch (e) {
      if (isTerminalEnrichmentError(e)) throw e;
      continue;
    }
    if (!entries.length) continue;
    const resolved = await resolveRecentDescriptions(channelId, entries, deps, sharedFetched);
    const coverage = assessCoverage(resolved.items, entries.length, resolved.metadataAcquired);
    const detailed: RecentVideoDescriptionsDetailed & { _coverage: typeof coverage } = {
      items: resolved.items,
      method: attempt.method,
      cacheHits: resolved.cacheHits,
      fetchedVideoIds: resolved.fetchedVideoIds,
      _coverage: coverage,
    };
    if (!best || coverage.metadataAcquired > best._coverage.metadataAcquired
      || (coverage.metadataAcquired === best._coverage.metadataAcquired && coverage.withDescription > best._coverage.withDescription)) {
      best = detailed;
    }
    if (coverage.coverageOk) {
      const { _coverage, ...result } = detailed;
      return result;
    }
  }

  // Final fallback: legacy official search.list (101 units). Cooldown-bound
  // when a partial sample already exists, and durably capped per Pacific quota
  // day inside the official fetch so repeated incomplete cheap attempts do not
  // pay 100 units per inspection; a failed or capped search propagates instead
  // of returning the partial sample as a completed acquisition.
  const inFlightState = deps.recentSearchFallbackInFlightState || recentSearchFallbackInFlight;
  const existingFallback = inFlightState.get(channelId);
  // Only an already-completed search acquisition's cooldown may suppress the
  // fallback behind a partial sample. An in-flight fallback must still be
  // awaited (below) so concurrent callers receive its result and observe
  // provider/cap failures instead of treating the partial sample as success.
  if (best && best.items.length && recentSearchFallbackCoolingDown(channelId, cooldownState, nowMs())) {
    const { _coverage, ...result } = best;
    return result;
  }
  let fallbackPromise = existingFallback;
  if (!fallbackPromise) {
    fallbackPromise = (async () => {
      const items = deps.searchFallback
        ? await deps.searchFallback(channelId)
        : await fetchRecentViaSearchListWithIds(channelId);
      // Start the per-channel cooldown only after a validated search acquisition
      // actually ran. A cap refusal or provider failure before acquisition must
      // not suppress the next inspection's fallback attempt.
      recordRecentSearchFallback(channelId, cooldownState, nowMs());
      return items;
    })();
    inFlightState.set(channelId, fallbackPromise);
    void fallbackPromise.finally(() => {
      if (inFlightState.get(channelId) === fallbackPromise) inFlightState.delete(channelId);
    }).catch(() => undefined);
  }
  const searchItems = await fallbackPromise;
  if (searchItems.length) return { items: searchItems, method: 'search', cacheHits: 0, fetchedVideoIds: 0 };
  if (best) {
    const { _coverage, ...result } = best;
    return result;
  }
  return { items: [], method: 'search', cacheHits: 0, fetchedVideoIds: 0 };
}

export async function fetchRecentVideoDescriptionsWithIds(
  channelId: string,
  onMethod?: (method: RecentVideoDescriptionMethod) => void,
): Promise<RecentVideoDescription[]> {
  const detailed = await fetchRecentVideoDescriptionsDetailed(channelId);
  onMethod?.(detailed.method);
  return detailed.items;
}

export interface RecentSearchListDeps {
  keyPool?: string[];
  quarantineCheck?: (channelId: string) => Promise<void>;
  availableIndexes?: (keys: string[], units: number) => Promise<number[]>;
  fetchImpl?: typeof youtubeFetch;
  accountResponse?: (response: Response, units: number) => Promise<string>;
  readJson?: (response: Response, operation: string) => Promise<any>;
}

export async function fetchRecentViaSearchListWithIds(channelId: string, deps: RecentSearchListDeps = {}): Promise<RecentVideoDescription[]> {
  assertOfficialYouTubeQuotaOriginKnown('fetchRecentVideoDescriptionsWithIds');
  const keyPool = deps.keyPool ?? getYouTubeKeyPool();
  if (!channelId) return [];
  if (keyPool.length === 0) throw new Error('Recent-video description API is unavailable because no provider is configured.');
  // Fail fast on a durably quarantined channel before touching any key.
  if (deps.quarantineCheck) {
    await deps.quarantineCheck(channelId);
  } else {
    await throwIfYouTubeInputQuarantined('recent-videos-search', {
      channelId,
      signature: youtubeRequestSignature('youtube', 'recent-videos-search', {
        part: 'snippet', channelId, order: 'date', type: 'video',
      }),
    });
  }
  const acquisition = youtubePoolBackoff.beginAcquisition();
  let quotaExceededCount = 0;
  const fetchSearch = deps.fetchImpl ?? youtubeFetch;
  const accountResponse = deps.accountResponse ?? accountYouTubeQuotaResponse;
  const readJson = deps.readJson ?? readYouTubeJsonObject;

  let acquiredResponse = false;
  // The primary search.search call is the gate: 100 units. The optional
  // 1-unit video-details follow-up degrades gracefully if it cannot run.
  try { const providerIndexes=await (deps.availableIndexes ?? availableKeyIndexes)(keyPool, 100);
    // Each actual search dispatch reserves the shared daily cap inside
    // youtubeFetch (including scheduler retries). A refusal before any sample
    // is acquired propagates as a typed retryable error so callers never
    // mistake an unbounded/unacquired result for an observed empty sample.
    for (let attempt = 0; attempt < providerIndexes.length; attempt++) {
    const currentIndex = providerIndexes[attempt];
    const apiKey = keyPool[currentIndex];

    try {
      const searchUrl = buildYouTubeApiUrl('search',apiKey,{part:'snippet',channelId,order:'date',type:'video',maxResults:10});
      const res = await fetchSearch(searchUrl,'recent-videos-search',100,attempt+1,acquisition,'enrichment',apiKey);

      if (res.ok) {
        acquiredResponse = true;
        await accountResponse(res, 100);
        const data = await readJson(res, 'recent-videos-search');
        const searchItems: RecentVideoDescription[] = [];
        const videoIds: string[] = [];

        for (const item of data.items || []) {
          const vId = item.id?.videoId ?? null;
          if (vId) videoIds.push(vId);
          if (item.snippet?.description) {
            searchItems.push({ videoId: vId, description: item.snippet.description });
          }
        }

        if (videoIds.length > 0) {
          try {
            const videosUrl = buildYouTubeApiUrl('videos',apiKey,{part:'snippet',id:videoIds.join(',')});
            const vRes = await fetchSearch(videosUrl,'video-details',1,1,acquisition,'enrichment',apiKey);
            await accountResponse(vRes, 1);
            const vData = await readJson(vRes, 'video-details');
            const fullItems: RecentVideoDescription[] = [];
            for (const item of vData.items || []) {
              if (item.snippet?.description) {
                fullItems.push({ videoId: item.id ?? null, description: item.snippet.description });
              }
            }
            if (fullItems.length > 0) return fullItems;
          } catch (error) {
            // The 100-unit search above is already paid for and its snippets
            // are usable. A cap rejection or provider failure on the optional
            // 1-unit follow-up must not discard them and repeat the search on
            // another key. Accounting failures still surface: the follow-up
            // call may already have spent units.
            if (isYouTubeQuotaAccountingError(error)) throw error;
            if (!isYouTubeKeyCapError(error)) {
              console.warn(`[YouTube API] Optional video-details fetch failed for ${channelId}; using paid search descriptions:`, error);
            }
          }
        }

        // A validated successful response is a completed acquisition even when
        // it contains no items. Return it before advancing to another key,
        // whose cap refusal must not discard the acquired empty sample.
        return searchItems;
      }
    } catch (e) {
      if(isYouTubeQuotaAccountingError(e))throw e;
      // The optional video-details refusal above keeps the already-paid search
      // snippets; a refusal on the primary search is global and must not be
      // retried against every remaining key.
      if(isProbeQuotaControlError(e))throw e;
      const fallbackCapError=officialHundredUnitFallbackCapError(e);
      if(fallbackCapError)throw fallbackCapError;
      // A deleted/malformed channel returns the same 404/400 on every key.
      if(isYouTubePermanentInputError(e))throw e;
      recordProviderFailure(apiKey,e);
      if (isQuotaExceeded(e)) quotaExceededCount++;
      console.warn(`[YouTube API] Failed to fetch video descriptions for ${channelId}:`, e);
    }
  }

  acquisition.providerFailed(quotaExceededCount === keyPool.length ? 'QUOTA_EXHAUSTED' : 'INDETERMINATE');
  // Preserve a structured provider-capacity error so the community retry worker
  // can defer without consuming a meaningful retry opportunity.
  throwIfAllProvidersCoolingDown(keyPool);

  if(!acquiredResponse)throw new Error('Recent-video description API acquisition failed for every configured provider.');
  return [];
  } finally { acquisition.release(); }
}

/** Maximum video IDs per videos.list request (API limit is 50; 1 quota unit per call). */
export const VIDEO_SNIPPETS_MAX_IDS = 50;

/** Fetches full snippet fields for up to fifty known video IDs (1 quota unit). */
export async function fetchVideoSnippetsByIds(videoIds: string[]): Promise<Array<{
  videoId: string;
  title: string;
  description: string;
  publishedAt?: string;
  language?: string;
}>> {
  const ids = [...new Set(videoIds.map(String).filter(Boolean))].slice(0, VIDEO_SNIPPETS_MAX_IDS);
  if (!ids.length) return [];
  assertOfficialYouTubeQuotaOriginKnown('fetchVideoSnippetsByIds');
  const keyPool = getYouTubeKeyPool();
  if (keyPool.length === 0) throw new Error('Video snippet API is unavailable because no provider is configured.');
  const acquisition = youtubePoolBackoff.beginAcquisition();
  let quotaExceededCount = 0;
  let accounted = false;
  let attemptedProviderCount = 0;
  try {
    const providerIndexes = await availableKeyIndexes(keyPool, 1);
    attemptedProviderCount = providerIndexes.length;
    for (let attempt = 0; attempt < providerIndexes.length; attempt += 1) {
      const currentIndex = providerIndexes[attempt];
      const apiKey = keyPool[currentIndex];
      try {
        const url = buildYouTubeApiUrl('videos', apiKey, { part: 'snippet', id: ids.join(',') });
        const response = await youtubeFetch(url, 'video-details', 1, attempt + 1, acquisition, 'enrichment', apiKey);
        await accountYouTubeQuotaResponse(response, 1);
        accounted = true;
        const data = await readYouTubeJsonObject(response, 'video-details');
        return (data.items || []).map((item: any) => ({
          videoId: String(item.id || ''),
          title: String(item.snippet?.title || ''),
          description: String(item.snippet?.description || ''),
          publishedAt: item.snippet?.publishedAt ? String(item.snippet.publishedAt) : undefined,
          language: snippetLanguage(item.snippet),
        })).filter((item: { videoId: string; title: string }) => item.videoId && item.title);
      } catch (error) {
        if (isYouTubeQuotaAccountingError(error)) throw error;
        if (isProbeQuotaControlError(error)) throw error;
        if (isYouTubePermanentInputError(error)) throw error;
        // The response was already charged; a parse failure must surface as a
        // provider failure, not be retried on another key and reported as an
        // empty video list.
        if (accounted) throw error;
        recordProviderFailure(apiKey, error);
        if (isQuotaExceeded(error)) quotaExceededCount += 1;
      }
    }
    acquisition.providerFailed(quotaExceededCount === attemptedProviderCount ? 'QUOTA_EXHAUSTED' : 'INDETERMINATE');
    throwIfAllProvidersCoolingDown(keyPool);
    if (!accounted) throw new Error('Video snippet acquisition failed for every configured provider.');
    return [];
  } finally {
    acquisition.release();
  }
}

/** Accounts one successful provider response: the checkpoint that lets later
 * attempts skip this provider call is assigned by callers only after this
 * resolves, so a consumed unit can never go unaccounted. Each response gets
 * one stable accounting operation ID (stable across this call's internal
 * retries, unique per response) so a retry after an unknown commit outcome
 * cannot charge the same response twice. Exhausted retries throw
 * YouTubeQuotaAccountingError (never a provider error) so the attempt flow
 * surfaces it without key failover or a refetch. */
async function accountYouTubeQuotaResponse(response: Response, units: number): Promise<string> {
  const providerKey = getYouTubeResponseProviderKey(response);
  const operationId = randomUUID();
  const context = youtubeResponseProviderContext.get(response);
  const keyCap = context?.keyCapReservation;
  const probe = context?.probeQuotaReservation;
  const shadowOperationId = getYouTubeResponseShadowOperationId(response);
  const settlement: QuotaSettlementContext | string | undefined =
    keyCap || probe
      ? { keyCap, probe, shadowOperationId }
      : shadowOperationId;
  try {
    await retryYouTubeQuotaAccounting(unitsConsumed => incrementQuota(unitsConsumed, providerKey, operationId, settlement), units);
  } catch (error) {
    // Any accounting/settlement failure after a successful provider response
    // must stop the caller from refetching the same logical request with
    // another key. Preserve the cause for diagnostics, but surface one typed
    // accounting error so every provider loop breaks out before failover.
    throw new YouTubeQuotaAccountingError(units, providerKey, { cause: error });
  }
  return providerKey;
}

/** Adapts a playlistItems.list payload into the search.list item shape the
 * enrichment activity stats consume ({id.videoId, snippet.title,
 * snippet.description, snippet.publishedAt}). Pure and unit-tested.
 * Timestamp fidelity: playlistItem snippet.publishedAt is when the item was
 * added to the playlist, not when the video was published. Prefer
 * contentDetails.videoPublishedAt (callers request the contentDetails part
 * at no extra quota cost), falling back to snippet.publishedAt when absent
 * so older payloads still adapt. */
export function adaptPlaylistItemsToSearchShape(payload: { items?: Array<Record<string, any>> }): { items: Array<{ id: { videoId: string | null }; snippet: Record<string, any> }> } {
  return {
    items: (Array.isArray(payload.items) ? payload.items : []).map(item => {
      const snippet = (item && typeof item.snippet === 'object' ? { ...item.snippet } : {}) as Record<string, any>;
      const contentDetails = item && typeof item.contentDetails === 'object' ? (item.contentDetails as Record<string, any>) : null;
      const videoPublishedAt = contentDetails?.videoPublishedAt;
      if (typeof videoPublishedAt === 'string' && videoPublishedAt && Number.isFinite(Date.parse(videoPublishedAt))) {
        snippet.publishedAt = videoPublishedAt;
      }
      return {
        id: { videoId: item?.snippet?.resourceId?.videoId ?? null },
        snippet,
      };
    }),
  };
}
/**
 * Provider-supplied uploader language from an already-fetched YouTube snippet
 * (videos.list `defaultAudioLanguage` first, then channels/videos.list
 * `defaultLanguage`). Zero extra quota: the snippet is in hand. Never
 * inferred from country; invalid tags are dropped downstream by
 * normalizeLanguageCode, and the language selector stays fail-closed on
 * missing/conflicting signals. Exported for unit testing.
 */
/**
 * Effective channel language snippet: the channels.list snippet plus the
 * channel's configured default from brandingSettings (YouTube exposes the
 * uploader default there, not in the snippet). Snippet fields win on
 * conflict; nothing is inferred from country.
 */
export function channelLanguageSnippet(channel: any): { defaultAudioLanguage?: unknown; defaultLanguage?: unknown } {
  const snippetDefault = channel?.snippet?.defaultLanguage;
  const brandingDefault = channel?.brandingSettings?.channel?.defaultLanguage;
  // Validate before choosing: an invalid snippet default must not suppress a
  // valid branding default (validated downstream by snippetLanguage).
  const validSnippetDefault =
    typeof snippetDefault === 'string' && normalizeLanguageCode(snippetDefault) !== '' ? snippetDefault : undefined;
  return {
    defaultAudioLanguage: channel?.snippet?.defaultAudioLanguage,
    defaultLanguage: validSnippetDefault ?? brandingDefault,
  };
}

export function snippetLanguage(snippet: any): string | undefined {
  // First VALID tag wins: an invalid audio tag must never suppress a valid
  // default. The raw tag is returned (region preserved for explicitLocale);
  // validity is judged by the shared normalizer.
  for (const tag of [snippet?.defaultAudioLanguage, snippet?.defaultLanguage]) {
    if (typeof tag === 'string' && tag.trim() !== '' && normalizeLanguageCode(tag) !== '') return tag;
  }
  return undefined;
}

/**
 * Usable video-language signals: raw tags that survive normalization. Only
 * these count when deciding whether the channel fallback applies — invalid
 * tags are ignored instead of suppressing the fallback.
 */
export function usableVideoLanguages(videos: Array<{ language?: unknown }>): string[] {
  return videos
    .map(video => video.language)
    .filter((tag): tag is string => typeof tag === 'string' && normalizeLanguageCode(tag) !== '');
}

/**
 * Channel-fallback selection for enrichment: usable video languages always
 * win (even conflicting ones — the selector then fail-closes); the channel
 * default applies only when no video carries a usable signal; a stale
 * fallback survives only when nothing newer exists. A valid transcript
 * language disagreeing with the selected context vetoes it: transcripts
 * describe actual spoken content, so disagreement fails closed instead of
 * trusting one signal. `dissented` tells callers to also suppress transcript
 * languages — otherwise the vetoed transcript would become the selector's
 * only document signal and classify anyway.
 */
export interface EnrichmentLanguageResolution {
  detectedLanguages: Array<{ language: string }> | undefined;
  dissented: boolean;
}

export function resolveEnrichmentDetectedLanguages(
  channelSnippet: any,
  videos: Array<{ language?: unknown }>,
  fallbackDetectedLanguages: Array<{ language: string; confidence?: number }> | undefined,
  transcripts: Array<{ language?: unknown }> = []
): EnrichmentLanguageResolution {
  if (usableVideoLanguages(videos).length > 0) return { detectedLanguages: undefined, dissented: false };
  // Resolve the same confidence winner the terminology selector will use:
  // highest-confidence entries must agree on one language, or no selection
  // exists to keep or veto (mirrors the selector's fail-closed rule).
  const channelTag = snippetLanguage(channelSnippet);
  const pool: Array<{ language: string; confidence?: number }> =
    channelTag !== undefined ? [{ language: channelTag }] : (fallbackDetectedLanguages ?? []);
  const scored = pool
    .map(item => ({
      language: item.language,
      confidence: Number.isFinite(item.confidence) ? Number(item.confidence) : 0,
    }))
    .filter(item => normalizeLanguageCode(item.language) !== '');
  if (!scored.length) return { detectedLanguages: undefined, dissented: false };
  const top = Math.max(...scored.map(item => item.confidence));
  const winners = [
    ...new Set(
      scored.filter(item => item.confidence === top).map(item => normalizeLanguageCode(item.language))
    ),
  ];
  if (winners.length !== 1) return { detectedLanguages: undefined, dissented: false };
  const dissent = usableVideoLanguages(transcripts)
    .map(tag => normalizeLanguageCode(tag))
    .some(lang => lang !== '' && lang !== winners[0]);
  if (dissent) return { detectedLanguages: undefined, dissented: true };
  return {
    detectedLanguages: channelTag !== undefined ? [{ language: channelTag }] : fallbackDetectedLanguages,
    dissented: false,
  };
}

/**
 * Transcript-language suppression for vetoed selections: drops language keys
 * so a dissenting transcript cannot become the terminology selector's only
 * document-language signal. Text is untouched.
 */
export function withoutTranscriptLanguages(
  excerpts: Array<{ video_id?: string; text: string; language?: string }>
): Array<{ video_id?: string; text: string }> {
  return excerpts.map(({ language: _terminologyOnly, ...rest }) => rest);
}

/**
 * Trading-classification isolation: provider video language is a
 * terminology-selection signal only. Classifier inputs keep their
 * pre-existing shape (no language key); everything else is identical.
 */
/** Video shape shared with trading-classification inputs (superset kept local so youtube.ts gains no new imports). */
export interface ClassifiableVideo {
  id?: string;
  title: string;
  description?: string;
  published_at?: string;
  content_type?: string;
  script?: string;
  source_family_id?: string;
  source_entity_id?: string;
  language?: string;
}

/**
 * Terminology-isolation boundary for classifier inputs. Provider-declared
 * language (uploader metadata flagged by YouTube enrichment/metadata
 * hydration) is a terminology-selection signal only and must not reach the
 * trading classifier — on ANY pass, since hydration can attach it outside
 * enrichment. Unflagged candidate hints (content-analyzed or future
 * legitimate producers) are preserved untouched. The terminology selector
 * reads the same signals from the candidate object, which is never modified
 * here. The enrichment pass flag remains as defense in depth.
 */
export function classifierLanguageInputs(
  candidate: Pick<DiscoveredChannelRaw, 'detectedLanguages' | 'providerDeclaredLanguage'>,
  structuredVideos: ClassifiableVideo[],
  isEnrichmentPass: boolean
): {
  videos: Array<ClassifiableVideo> | Array<Omit<ClassifiableVideo, 'language'>>;
  detected_languages: Array<{ language: string; confidence?: number }> | undefined;
} {
  if (!isEnrichmentPass && candidate.providerDeclaredLanguage !== true) {
    return { videos: structuredVideos, detected_languages: candidate.detectedLanguages };
  }
  return { videos: withoutVideoLanguages(structuredVideos), detected_languages: undefined };
}

export function withoutVideoLanguages(videos: Array<ClassifiableVideo>): Array<Omit<ClassifiableVideo, 'language'>> {
  return videos.map(({ language: _terminologyOnly, ...rest }) => rest);
}

/**
 * Convert keyless InnerTube channel videos into the playlistItems shape used by
 * the official Data API path. This keeps the downstream activity/video mapping
 * identical whether the sample came from the uploads playlist or the fallback.
 */
export function adaptInnertubeVideosToRecentItems(
  items: Array<{ videoId: string; title?: string; description?: string; publishedAt?: string }>,
): { items: Array<Record<string, any>> } {
  return {
    items: items
      .filter(item => Boolean(item.videoId)
        && Boolean(String(item.title || '').trim() || String(item.description || '').trim()))
      .map(item => ({
        id: { videoId: item.videoId },
        snippet: {
          // A description-only response is still creator-authored evidence.
          title: String(item.title || '').trim(),
          description: String(item.description || ''),
          ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
        },
      })),
  };
}

/**
 * Public About is a creator-owned fallback for missing bio/links. It is
 * deliberately best-effort: a temporary fetch failure must not be treated as
 * authoritative empty evidence.
 */
const PLAYLIST_DISCOVERY_SIGNAL = /\b(?:trading|trader|market|invest|futures|forex|crypto|bitcoin|stock|finance|financial|broker|portfolio|technical analysis|price action)\b/iu;

export function shouldAttemptAdmissionPublicAbout(input: {
  description?: string;
  links?: string[];
  hasVideoSample?: boolean;
}): boolean {
  // A meaningful bio plus a real video sample is sufficient creator evidence;
  // most creators keep links in YouTube's About widget rather than the bio, so
  // a missing bio-URL alone must not trigger two more unofficial HTML fetches.
  if (!hasMeaningfulCreatorText(input.description)) return true;
  if (input.hasVideoSample) return false;
  return (input.links?.length || 0) === 0;
}

/**
 * Fetches richer official channel metadata and recent uploads for a borderline
 * creator. Unlike discovery search, this is only called by a durable enrichment
 * job and throws when all configured keys fail so queue retry/backoff applies.
 */
export async function fetchYouTubeChannelEnrichment(
  channelId: string,
  fallback: DiscoveredChannelRaw,
  stage:1|2|3=1,
  onAdditionalQuota?: YouTubeAdditionalQuotaCallback,
  priority:YouTubeRequestPriority='enrichment',
  aboutCallerClass: 'retry' | 'admission' | 'enrichment' | 'search' | 'other' = 'enrichment',
  deadlineAtMs?: number
): Promise<DiscoveredChannelRaw> {
  assertOfficialYouTubeQuotaOriginKnown('fetchYouTubeChannelEnrichment');
  const keyPool = getYouTubeKeyPool();
  if (keyPool.length === 0) {
    throw new Error('YouTube enrichment requires at least one configured YouTube API key.');
  }
  // Fail fast on a durably quarantined channel before touching any key.
  await throwIfYouTubeInputQuarantined('channel-details', {
    channelId,
    signature: youtubeRequestSignature('youtube', 'channel-details', {
      id: channelId, part: 'snippet,brandingSettings,statistics,contentDetails,topicDetails',
    }),
  });
  const acquisition = youtubePoolBackoff.beginAcquisition();

  let lastError: Error | null = null;
  let quotaExceededCount = 0;
  let uploadsCheckpoint:Record<string,any>|null=null;
  let channelCheckpoint:Record<string,any>|null=null;
  let playlistsCheckpoint:Record<string,any>|null=null;
  let videoDetailsCheckpoint:Record<string,any>|null=null;
  let quotaAdmissionError:unknown;
  let innertubeAboutCheckpoint: any | undefined;
  let innertubeAboutObservedAt: string | undefined;
  let publicAboutCheckpoint: any | undefined;
  let publicAboutObservedAt: string | undefined;
  let innertubePlaylistCheckpoint: { items: Array<{id?:string;name:string;description?:string}>; failed: boolean } | undefined;
  let playlistOfficialFallbackAttempted = false;
  let evidenceAcquisitionFailure: string | undefined;
  let videoSampleFailure: string | undefined;
  const rememberAcquisitionFailure = (reason: string | undefined): void => {
    if (reason) evidenceAcquisitionFailure ??= reason;
  };
  const loadInnertubeAbout = async (): Promise<any> => {
    if (innertubeAboutCheckpoint !== undefined) return innertubeAboutCheckpoint;
    innertubeAboutCheckpoint = await import('./youtubeInnertubeProvider')
      .then(module => module.fetchChannelAboutViaInnertube(channelId))
      .catch(error => ({ status: 'TEMPORARY_FAILURE', reason: error instanceof Error ? error.message : String(error) }));
    if (innertubeAboutCheckpoint?.status === 'AVAILABLE' && (hasMeaningfulCreatorText(innertubeAboutCheckpoint.description) || innertubeAboutCheckpoint.links?.length)) {
      innertubeAboutObservedAt = new Date().toISOString();
    }
    if (!['AVAILABLE', 'AUTHORITATIVE_EMPTY', 'NOT_FOUND'].includes(String(innertubeAboutCheckpoint?.status))) {
      rememberAcquisitionFailure(`INNERTUBE_ABOUT_${String(innertubeAboutCheckpoint?.status || 'FAILED')}:${String(innertubeAboutCheckpoint?.reason || '')}`);
    }
    return innertubeAboutCheckpoint;
  };
  const loadPublicAbout = async (): Promise<any> => {
    if (publicAboutCheckpoint !== undefined) return publicAboutCheckpoint;
    publicAboutCheckpoint = await fetchPublicAboutEvidence(
      `https://www.youtube.com/channel/${channelId}`,
      fetch,
      {
        callerClass: aboutCallerClass,
        ...(typeof deadlineAtMs === 'number' && Number.isFinite(deadlineAtMs) ? { deadlineAt: deadlineAtMs } : {}),
      },
    )
      .catch(error => ({ status: 'TEMPORARY_FAILURE', reason: error instanceof Error ? error.message : String(error) }));
    if (
      publicAboutCheckpoint?.status === 'AUTHORITATIVE_EMPTY'
      || (publicAboutCheckpoint?.status === 'AVAILABLE'
        && publicAboutCheckpoint.about?.aboutSurfaceComplete === true
        && publicAboutCheckpoint.about?.truncated !== true
        && publicAboutCheckpoint.about?.externalLinksIncomplete !== true
        && publicAboutCheckpoint.about?.rootSkippedByDeadline !== true)
    ) {
      publicAboutObservedAt = new Date().toISOString();
    }
    if (!['AVAILABLE', 'AUTHORITATIVE_EMPTY', 'NOT_FOUND'].includes(String(publicAboutCheckpoint?.status))) {
      rememberAcquisitionFailure(`PUBLIC_ABOUT_${String(publicAboutCheckpoint?.status || 'FAILED')}:${String(publicAboutCheckpoint?.reason || '')}`);
    }
    return publicAboutCheckpoint;
  };
  const loadInnertubePlaylists = async (): Promise<{ items: Array<{id?:string;name:string;description?:string}>; failed: boolean }> => {
    if (innertubePlaylistCheckpoint !== undefined) return innertubePlaylistCheckpoint;
    try {
      const { fetchChannelPlaylistsViaInnertube } = await import('./youtubeInnertubeProvider');
      const result = await fetchChannelPlaylistsViaInnertube(channelId, { maxPlaylists: 10 });
      const failed = ['NOT_FOUND', 'TEMPORARY_FAILURE', 'RATE_LIMITED', 'CONSENT_BLOCKED', 'INCOMPLETE_RESPONSE'].includes(String(result.status));
      if (failed) rememberAcquisitionFailure(`INNERTUBE_PLAYLISTS_${String(result.status)}:${String(result.reason || '')}`);
      innertubePlaylistCheckpoint = { items: Array.isArray(result.items) ? result.items : [], failed };
    } catch (error) {
      rememberAcquisitionFailure(`INNERTUBE_PLAYLISTS_FAILED:${error instanceof Error ? error.message : String(error)}`);
      innertubePlaylistCheckpoint = { items: [], failed: true };
    }
    return innertubePlaylistCheckpoint;
  };
  const topUp=async(units:number):Promise<void>=>{
    try{await onAdditionalQuota?.(units);}catch(error){quotaAdmissionError=error;throw error;}
  };
  // What the first attempt on a fresh key must be able to spend: one
  // channels.list (1) + one playlistItems.list (1). The stage-2 playlist
  // search (100) and the 1-unit videos.list follow-up are optional and are
  // admitted only when actually needed, so they do not gate keyless InnerTube.
  const enrichmentRequestUnits = 2;
  const innertubeSample = async (): Promise<{ items: Array<Record<string, any>> }> => {
    try {
      // Dynamic import avoids the youtube.ts -> youtubeInnertubeProvider ->
      // providerAwareRetrieval -> youtube.ts initialization cycle.
      const { fetchChannelVideoDescriptionsViaInnertube } = await import('./youtubeInnertubeProvider');
      const fallbackSample = await fetchChannelVideoDescriptionsViaInnertube(channelId, { maxVideos: 10 });
      return adaptInnertubeVideosToRecentItems(fallbackSample.items);
    } catch (error) {
      videoSampleFailure ??= error instanceof Error ? error.message : String(error);
      console.warn(JSON.stringify({
        event: 'youtube_innertube_sample_unavailable',
        channelId,
        reason: videoSampleFailure,
        timestamp: new Date().toISOString(),
      }));
      return { items: [] };
    }
  };
  try { const providerIndexes=await availableKeyIndexes(keyPool, enrichmentRequestUnits); for (let attempt = 0; attempt < providerIndexes.length; attempt++) {
    const currentIndex = providerIndexes[attempt];
    const apiKey = keyPool[currentIndex];
    try {
      const channelUrl = buildYouTubeApiUrl('channels',apiKey,{part:'snippet,brandingSettings,statistics,contentDetails,topicDetails',id:channelId});
      if(!uploadsCheckpoint){
        // Failover top-up covers what this key is actually about to spend:
        // both requests (2) when the channel checkpoint is still missing,
        // only the uploads request (1) when it can be reused.
        if(attempt>0)await topUp(channelCheckpoint?1:2);
        // Resolve recent uploads through the channel's uploads playlist
        // (channels.list 1 unit + playlistItems.list 1 unit) instead of a
        // 100-unit search.list scoped to the channel. The uploads playlist
        // returns the same snippet fields in reverse-chronological order, so
        // every activity stat below is preserved while quota burn drops 50x.
        if(!channelCheckpoint){
          const channelFirstResponse = await youtubeFetch(channelUrl,'channel-details',1,attempt+1,acquisition,priority,apiKey);
          // Account the provider call before parsing: a malformed successful
          // body must still settle its reservation, otherwise the lease holds
          // capacity until the Pacific reset and the loop rotates keys.
          await accountYouTubeQuotaResponse(channelFirstResponse, 1);
          const channelFirstPayload = await readYouTubeJsonObject(channelFirstResponse, 'channel-details');
          channelCheckpoint = channelFirstPayload;
        }
        const uploadsPlaylistId = channelCheckpoint.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
        if (uploadsPlaylistId) {
          try {
            const recentResponse = await youtubeFetch(buildYouTubeApiUrl('playlistItems',apiKey,{part:'snippet,contentDetails',playlistId:String(uploadsPlaylistId),maxResults:10}),'channel-uploads',1,attempt+1,acquisition,priority,apiKey);
            await accountYouTubeQuotaResponse(recentResponse, 1);
            uploadsCheckpoint = adaptPlaylistItemsToSearchShape(await readYouTubeJsonObject(recentResponse, 'channel-uploads'));
            if (!uploadsCheckpoint.items?.length) uploadsCheckpoint = await innertubeSample();
          } catch (error) {
            // A playlist the API reports as absent is a missing sample, not a
            // provider outage. Try the keyless channel-browse fallback before
            // treating it as empty.
            if (!isYouTubeUploadsPlaylistUnavailable(error)) throw error;
            uploadsCheckpoint = await innertubeSample();
            console.warn(JSON.stringify({
              event: 'youtube_uploads_playlist_unavailable',
              channelId,
              operation: 'channel-uploads',
              reason: 'playlistNotFound',
              fallback: uploadsCheckpoint.items?.length ? 'innertube' : 'empty',
              timestamp: new Date().toISOString(),
            }));
          }
        } else {
          uploadsCheckpoint = await innertubeSample();
        }
      }
      if(!channelCheckpoint){
        if(attempt>0)await topUp(1);
        const channelResponse = await youtubeFetch(channelUrl,'channel-details',1,attempt+1,acquisition,priority,apiKey);
        await accountYouTubeQuotaResponse(channelResponse, 1);
        const channelPayload = await readYouTubeJsonObject(channelResponse, 'channel-details');
        channelCheckpoint = channelPayload;
      }
      const recentData=uploadsCheckpoint;
      const channelData=channelCheckpoint;
      const channel = channelData.items?.[0];
      if (!channel) throw new Error(`YouTube channel '${channelId}' was not found.`);

      let description = channel.snippet?.description || fallback.description;
      let publicAboutSubscriber: string | undefined;
      let publicAboutThumbnail: string | undefined;
      const recentItems = recentData.items || [];
      const observedAt = new Date();
      const uploadTimestamps = recentItems.map((item: any) => item.snippet?.publishedAt).filter((value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)));
      const countSince = (days: number) => uploadTimestamps.filter(value => Date.parse(value) >= observedAt.getTime() - days * 86_400_000).length;
      const latestUploadAt = uploadTimestamps.slice().sort().at(-1);
      const uploadsLast30Days = countSince(30), uploadsLast90Days = countSince(90), uploadsLast365Days = countSince(365);
      const ageDays = latestUploadAt ? (observedAt.getTime() - Date.parse(latestUploadAt)) / 86_400_000 : Infinity;
      const activityBand: ChannelActivityBand = !latestUploadAt ? 'UNKNOWN' : ageDays <= 30 ? 'VERY_ACTIVE' : ageDays <= 90 ? 'ACTIVE' : ageDays <= 365 ? 'OCCASIONAL' : 'DORMANT';
      const activityScore = !latestUploadAt ? 50 : Math.max(5, Math.round(100 * Math.exp(-ageDays / 365)));
      const officialCountry = channel.brandingSettings?.channel?.country;
      const snippetExtractedLinks = description.match(/https?:\/\/[^\s)\]}]+/g) || [];
      let extractedLinks = [...snippetExtractedLinks];
      const fetchedAboutLinks = new Set<string>();
      // Public About is creator-owned fallback, not a replacement for the
      // Data API. A temporary About failure leaves the API evidence intact.
      const hasUsableRecentVideo = recentItems.some((item: any) => String(item.snippet?.title || '').trim() || String(item.snippet?.description || '').trim());
      if (shouldAttemptAdmissionPublicAbout({ description, links: extractedLinks, hasVideoSample: hasUsableRecentVideo })) {
        // Keyless channel-browse About is attempted before the public HTML
        // page. Both results are cached outside the key loop so a failover
        // cannot repeat unofficial fetches.
        const innertubeAbout = await loadInnertubeAbout();
        if (innertubeAbout?.status === 'AVAILABLE') {
          if (!hasMeaningfulCreatorText(description) && hasMeaningfulCreatorText(innertubeAbout.description)) {
            description = innertubeAbout.description.trim();
          }
          if (innertubeAbout.links?.length) {
            for (const link of innertubeAbout.links) fetchedAboutLinks.add(link);
            extractedLinks = Array.from(new Set([...extractedLinks, ...innertubeAbout.links]));
          }
          publicAboutSubscriber = publicAboutSubscriber || innertubeAbout.subscriberCount;
        }
        // Recheck after merging InnerTube: if it supplied the missing bio
        // and links, do not spend two more HTML requests.
        if (shouldAttemptAdmissionPublicAbout({ description, links: extractedLinks, hasVideoSample: hasUsableRecentVideo })) {
          const publicAbout = await loadPublicAbout();
          if (publicAbout?.status === 'AVAILABLE' && publicAbout.about) {
            if (!hasMeaningfulCreatorText(description) && hasMeaningfulCreatorText(publicAbout.about.bio)) {
              description = publicAbout.about.bio.trim();
            }
            if (publicAbout.about.channelLinks?.length) {
              for (const link of publicAbout.about.channelLinks) fetchedAboutLinks.add(link);
              extractedLinks = Array.from(new Set([...extractedLinks, ...publicAbout.about.channelLinks]));
            }
            publicAboutSubscriber = publicAbout.about.subscriberCountText || publicAboutSubscriber;
            publicAboutThumbnail = publicAbout.about.thumbnailUrl || publicAboutThumbnail;
          } else if (publicAbout && !['AUTHORITATIVE_EMPTY', 'NOT_FOUND'].includes(publicAbout.status)) {
            console.warn(JSON.stringify({
              event: 'youtube_public_about_deferred',
              channelId,
              status: publicAbout.status,
              reason: publicAbout.reason,
              timestamp: new Date().toISOString(),
            }));
          }
        }
      }
      let videos: Array<{id?:string;title:string;description?:string;published_at?:string;content_type?:string;language?:string}>=recentItems.map((item:any)=>({id:item.id?.videoId,title:String(item.snippet?.title||''),description:String(item.snippet?.description||''),published_at:item.snippet?.publishedAt,content_type:'youtube_video'})).filter((video:any)=>String(video.title||'').trim()||String(video.description||'').trim());
      let playlists=fallback.playlists||[];
      // Stage 2 playlist discovery previously spent 100 official units via
      // search.list. Use keyless InnerTube channel playlists first; only a
      // transient InnerTube failure reaches the daily-capped official fallback.
      const playlistDiscoveryJustified = stage >= 2
        && videos.length === 0
        && playlists.length === 0
        && PLAYLIST_DISCOVERY_SIGNAL.test(`${description} ${fallback.channelName || ''}`);
      if(playlistDiscoveryJustified){
        if(playlistsCheckpoint){
          const playlistPayload=playlistsCheckpoint;
          playlists=playlistPayload.items.map((item:any)=>({id:item.id?.playlistId,name:String(item.snippet?.title||''),description:String(item.snippet?.description||'')})).filter((item:any)=>item.name);
        }else{
          const innertubePlaylists=await loadInnertubePlaylists();
          if(innertubePlaylists.items.length){
            playlists=innertubePlaylists.items;
          }else if(innertubePlaylists.failed){
            // Admit the optional 100-unit fallback only after keyless InnerTube
            // failed: preflight a key with 100 units of local headroom and
            // reserve the shared daily cap. Any local admission refusal
            // degrades this optional block instead of failing the enrichment.
            let fallbackEligible=false;
            let fallbackKeyIndex=currentIndex;
            try {
              const officialIndexes=await availableKeyIndexes(keyPool, 100);
              // The mandatory two-unit preflight admits keys with only stage
              // capacity; the optional 100-unit playlist search needs a key
              // with 100 units of headroom. Prefer the current key when it
              // qualifies, otherwise reuse the eligible key selected above.
              const selectedIndex=officialIndexes.includes(currentIndex)
                ? currentIndex
                : officialIndexes.find(index=>Number.isInteger(index)&&index>=0&&index<keyPool.length);
              if(selectedIndex!==undefined){fallbackEligible=true;fallbackKeyIndex=selectedIndex;}
            } catch (error) {
              if (!isYouTubeKeyCapError(error)) throw error;
              rememberAcquisitionFailure(`INNERTUBE_PLAYLISTS_OFFICIAL_CAPACITY:${error instanceof Error ? error.message : String(error)}`);
            }
            if(fallbackEligible&&!playlistOfficialFallbackAttempted){
              // A key-retry loop must not repeat the optional 100-unit
              // fallback after a key fails. The shared daily budget is
              // reserved per actual HTTP dispatch inside youtubeFetch, so a
              // rejected topUp(100) admission consumes no slot.
              playlistOfficialFallbackAttempted=true;
              const fallbackApiKey=keyPool[fallbackKeyIndex];
              try {
                if(attempt>0)await topUp(100);
                const playlistResponse=await youtubeFetch(buildYouTubeApiUrl('search',fallbackApiKey,{part:'snippet',channelId,type:'playlist',maxResults:10}),'enrichment-playlists',100,attempt+1,acquisition,priority,fallbackApiKey);
                await accountYouTubeQuotaResponse(playlistResponse, 100);
                const playlistPayload=await readYouTubeJsonObject(playlistResponse,'enrichment-playlists');
                playlistsCheckpoint=playlistPayload;
                playlists=playlistPayload.items.map((item:any)=>({id:item.id?.playlistId,name:String(item.snippet?.title||''),description:String(item.snippet?.description||'')})).filter((item:any)=>item.name);
              } catch (error) {
                const fallbackCapError=officialHundredUnitFallbackCapError(error);
                if(fallbackCapError){
                  rememberAcquisitionFailure(`INNERTUBE_PLAYLISTS_OFFICIAL_CAPPED:${fallbackCapError.quotaDay}`);
                }else{
                  if(isYouTubeQuotaAccountingError(error)||isProbeQuotaControlError(error)||isYouTubePermanentInputError(error))throw error;
                  rememberAcquisitionFailure(`INNERTUBE_PLAYLISTS_OFFICIAL_FALLBACK_FAILED:${error instanceof Error ? error.message : String(error)}`);
                  recordProviderFailure(fallbackApiKey,error);
                }
              }
            }
          }
        }
      }
      // The 1-unit videos.list follow-up is independent of the 100-unit
      // playlist search: keep hydrating descriptions/languages whenever a
      // stage-2 pass already has a video sample.
      if(stage>=2){
        const ids=videos.map(video=>video.id).filter(Boolean).join(',');
        if(ids){
          if(!videoDetailsCheckpoint){
            try {
              if(attempt>0)await topUp(1);
              const videoResponse=await youtubeFetch(buildYouTubeApiUrl('videos',apiKey,{part:'snippet',id:ids}),'enrichment-video-details',1,attempt+1,acquisition,priority,apiKey);
              await accountYouTubeQuotaResponse(videoResponse, 1);
              videoDetailsCheckpoint=await readYouTubeJsonObject(videoResponse,'enrichment-video-details');
            } catch (error) {
              // The mandatory stage is already paid for. A local cap refusal
              // of this optional 1-unit details call must keep the playlist
              // snippets instead of rotating keys and refetching the stage.
              if (!isYouTubeKeyCapError(error)) throw error;
            }
          }
          if(videoDetailsCheckpoint){
            const byId=new Map(videoDetailsCheckpoint.items?.map((item:any)=>[item.id,item.snippet])||[]);
            videos=videos.map(video=>({...video,description:String((byId.get(video.id) as any)?.description||video.description||''),language:snippetLanguage(byId.get(video.id))}));
          }
        }
      }

      // Channel-level provider language as fallback only, resolved through
      // resolveEnrichmentDetectedLanguages: usable video languages suppress
      // every fallback (even each other — the selector fail-closes); the
      // channel default applies solely when no video carries a usable
      // signal; a stale fallback survives only when nothing newer exists.
      // A transcript veto additionally suppresses transcript languages so
      // the vetoed transcript cannot classify alone. Provider-asserted,
      // never country-derived.
      const languageResolution = resolveEnrichmentDetectedLanguages(
        channelLanguageSnippet(channel), videos, fallback.detectedLanguages, fallback.transcriptExcerpts ?? []
      );
      const channelFallbackLangs = languageResolution.detectedLanguages;
      // Provenance marker: any language below came from provider metadata
      // (videos.list/channel.list uploader tags), so the trading classifier
      // strips it while terminology selection keeps it.
      const providerDeclaredLanguage =
        channelFallbackLangs !== undefined ||
        videos.some(video => typeof video.language === 'string') ||
        fallback.providerDeclaredLanguage || undefined;
      const transcriptExcerpts = languageResolution.dissented && fallback.transcriptExcerpts
        ? withoutTranscriptLanguages(fallback.transcriptExcerpts)
        : fallback.transcriptExcerpts;

      const publicAboutIncomplete = Boolean(
        publicAboutCheckpoint
        && (
          publicAboutCheckpoint.about?.truncated === true
          || publicAboutCheckpoint.about?.externalLinksIncomplete === true
          || (publicAboutCheckpoint.status !== 'AVAILABLE' && !['AUTHORITATIVE_EMPTY', 'NOT_FOUND'].includes(String(publicAboutCheckpoint.status)))
        ),
      );
      const innertubeHasAboutContent = Boolean(
        innertubeAboutCheckpoint?.status === 'AVAILABLE'
        && (hasMeaningfulCreatorText(innertubeAboutCheckpoint.description) || innertubeAboutCheckpoint.links?.length),
      );
      const fallbackLinksCovered = (fallback.channelLinks || []).every(
        link => fetchedAboutLinks.has(link) || snippetExtractedLinks.includes(link),
      );
      const aboutFetchCompletedAt = publicAboutObservedAt || innertubeAboutObservedAt;
      const aboutEvidenceAuthoritative =
        !publicAboutIncomplete
        && fallbackLinksCovered
        && Boolean(aboutFetchCompletedAt)
        && (publicAboutCheckpoint?.status === 'AVAILABLE' || publicAboutCheckpoint?.status === 'AUTHORITATIVE_EMPTY' || innertubeHasAboutContent);
      return {
        ...fallback,
        channelId,
        channelName: channel.snippet?.title || fallback.channelName,
        youtubeUrl: `https://www.youtube.com/channel/${channelId}`,
        description,
        videoTitles: recentItems.map((item: any) => item.snippet?.title || ''),
        videos,playlists,videoDescriptions:videos.map(video=>video.description||''),
        detectedLanguages:channelFallbackLangs,transcriptExcerpts,providerDeclaredLanguage,
        // Authoritative recent-channel sample (order=date recent uploads):
        // the only discovery-side descriptions permitted to vote in the
        // aggregated-content-language country path.
        videoDescriptionsAuthoritative: true,
        aboutEvidenceAuthoritative: aboutEvidenceAuthoritative ? true : undefined,
        aboutEvidenceObservedAt: aboutEvidenceAuthoritative ? aboutFetchCompletedAt : undefined,
        locationTag: officialCountry || fallback.locationTag,
        countryMetadataStatus: officialCountry ? 'AVAILABLE_DECLARED' : 'AVAILABLE_NOT_DECLARED',
        countryMetadataCheckedAt: observedAt.toISOString(),
        channelLinks: Array.from(new Set([...(fallback.channelLinks || []), ...extractedLinks])),
        channelTopics: parseChannelTopicDetails(channel),
        subscriberCount: channel.statistics?.subscriberCount || publicAboutSubscriber || fallback.subscriberCount,
        channelThumbnailUrl: channel.snippet?.thumbnails?.high?.url || channel.snippet?.thumbnails?.default?.url || publicAboutThumbnail || fallback.channelThumbnailUrl,
        uploadTimestamps, latestUploadAt, uploadsLast30Days, uploadsLast90Days, uploadsLast365Days,
        activityBand, activityScore, activityObservedAt: observedAt.toISOString(), enrichmentStage:stage,
        evidenceAcquisitionFailure: evidenceAcquisitionFailure || videoSampleFailure,
        videoSampleFailure,
        externalLinkDetails:extractedLinks.map(url=>{try{return {url,domain:new URL(url).hostname.toLowerCase()};}catch{return {url};}})
      };
    } catch (error: any) {
      if(error===quotaAdmissionError)throw error;
      // Accounting already succeeded at the provider: failing over to
      // another key would burn a second provider call while the first
      // call's units stay unrecorded. Surface immediately instead.
      if(isYouTubeQuotaAccountingError(error))throw error;
      // Probe allocation refusals are global for the Pacific day; key
      // failover cannot change the outcome.
      if(isProbeQuotaControlError(error))throw error;
      // A permanent invalid input (e.g. the uploads playlist no longer
      // exists) is rejected identically by every key. Stop after the first
      // answer instead of burning one request per key.
      if(isYouTubePermanentInputError(error))throw error;
      recordProviderFailure(apiKey,error);
      if (isQuotaExceeded(error)) quotaExceededCount++;
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }

  acquisition.providerFailed(quotaExceededCount === keyPool.length ? 'QUOTA_EXHAUSTED' : 'INDETERMINATE');
  throwIfAllProvidersCoolingDown(keyPool);

  throw lastError || new Error(`YouTube enrichment failed for '${channelId}'.`);
  } finally { acquisition.release(); }
}


/** One-unit basic metadata hydration used when country or subscriber evidence is missing. */
export async function fetchYouTubeChannelCountryMetadata(channelId: string, fallback: DiscoveredChannelRaw): Promise<DiscoveredChannelRaw> {
  assertOfficialYouTubeQuotaOriginKnown('fetchYouTubeChannelCountryMetadata');
  const checkedAt = new Date().toISOString();
  const keys = getYouTubeKeyPool();
  if (!keys.length) return { ...fallback, countryMetadataStatus: 'UNAVAILABLE', countryMetadataCheckedAt: checkedAt };
  // A quarantined channel degrades to the fallback. Ordinary provider
  // failures also degrade to the fallback; probe quota refusals below are
  // policy signals and propagate to the caller's normal failure lifecycle.
  try {
    await throwIfYouTubeInputQuarantined('channel-country-metadata', {
      channelId,
      signature: youtubeRequestSignature('youtube', 'channel-country-metadata', {
        id: channelId, part: 'snippet,brandingSettings,statistics',
      }),
    });
  } catch (error) {
    if (isYouTubeQuarantinedInput(error)) return { ...fallback, countryMetadataStatus: 'UNAVAILABLE', countryMetadataCheckedAt: checkedAt };
  }
  let acquisition; try { acquisition=youtubePoolBackoff.beginAcquisition(); }
  catch { return { ...fallback, countryMetadataStatus: 'UNAVAILABLE', countryMetadataCheckedAt: checkedAt }; }
  let quotaExceededCount = 0;
  try {
    // The keyless public About source is a valid fallback for this optional
    // hydration. A pool-wide cap wait must degrade to UNAVAILABLE instead of
    // aborting a paid ingestion candidate loop.
    let providerIndexes: number[];
    try {
      providerIndexes = await availableKeyIndexes(keys, 1);
    } catch (error) {
      if (error instanceof YouTubeKeyPoolCapacityExhaustedError) {
        return { ...fallback, countryMetadataStatus: 'UNAVAILABLE', countryMetadataCheckedAt: checkedAt };
      }
      throw error;
    }
    for (let attempt = 0; attempt < providerIndexes.length; attempt++) {
    const index = providerIndexes[attempt];
    try {
      const url = buildYouTubeApiUrl('channels',keys[index],{part:'snippet,brandingSettings,statistics',id:channelId});
      const response = await youtubeFetch(url, 'channel-country-metadata', 1, attempt + 1, acquisition, 'enrichment', keys[index]);
      // A successful channels.list response consumed one unit even when the
      // payload has no items[0] or later fails validation. Account before
      // inspecting the body so not-found/invalid bodies cannot hide spend.
      await accountYouTubeQuotaResponse(response, 1);
      const data = await readYouTubeJsonObject(response, 'channel-country-metadata');
      const channel = data.items?.[0];
      if (!channel) throw new Error(`YouTube channel '${channelId}' was not found.`);
      const officialCountry = channel.brandingSettings?.channel?.country;
      const subscriberCount = channel.statistics?.hiddenSubscriberCount === true ? fallback.subscriberCount : (channel.statistics?.subscriberCount || fallback.subscriberCount);
      // Same validated fallback rules as enrichment: already-fetched
      // snippet/branding language is retained so later extraction passes
      // without a full enrichment round. A transcript veto additionally
      // suppresses transcript languages (see enrichment return).
      const metadataLanguage = resolveEnrichmentDetectedLanguages(
        channelLanguageSnippet(channel), fallback.videos ?? [], fallback.detectedLanguages,
        fallback.transcriptExcerpts ?? []
      );
      // Provenance marker (see enrichment return): provider-declared hints
      // are stripped from trading-classifier inputs on every pass.
      const metadataProviderLanguage =
        metadataLanguage.detectedLanguages !== undefined ||
        (fallback.videos ?? []).some(video => typeof video.language === 'string') ||
        fallback.providerDeclaredLanguage || undefined;
      return { ...fallback, description: channel.snippet?.description || fallback.description,
        locationTag: officialCountry || fallback.locationTag,
        subscriberCount,
        detectedLanguages: metadataLanguage.detectedLanguages,
        providerDeclaredLanguage: metadataProviderLanguage,
        transcriptExcerpts: metadataLanguage.dissented && fallback.transcriptExcerpts
          ? withoutTranscriptLanguages(fallback.transcriptExcerpts)
          : fallback.transcriptExcerpts,
        countryMetadataStatus: officialCountry ? 'AVAILABLE_DECLARED' : 'AVAILABLE_NOT_DECLARED', countryMetadataCheckedAt: checkedAt };
    } catch (error) {
      if(isYouTubeQuotaAccountingError(error))throw error;
      // A probe refusal is a day-wide policy signal. Returning UNAVAILABLE
      // here would hide it and retrying another key cannot succeed.
      if(isProbeQuotaControlError(error))throw error;
      // This hydration is optional: a permanently invalid channel degrades to
      // the fallback after one answer instead of rotating through every key.
      if(isYouTubePermanentInputError(error))return { ...fallback, countryMetadataStatus: 'UNAVAILABLE', countryMetadataCheckedAt: checkedAt };
      recordProviderFailure(keys[index],error);if (isQuotaExceeded(error)) quotaExceededCount++;
    }
  }
  acquisition.providerFailed(quotaExceededCount === keys.length ? 'QUOTA_EXHAUSTED' : 'INDETERMINATE');
  return { ...fallback, countryMetadataStatus: 'UNAVAILABLE', countryMetadataCheckedAt: checkedAt };
  } finally { acquisition.release(); }
}