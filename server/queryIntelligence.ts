import { GoogleGenAI } from '@google/genai';
import { assessExtractedQueryAdmission } from './channelAdmission/policy';
import { ChannelRecord, CountryVocabulary, DiscoverySource, QualityScoreBreakdown, QueryRecord, QueryCollection, ExtractedTermRecord } from '../src/types';
import {
  getDb,
  getCountryVocabularies,
  getQueriesByCountry,
  upsertQueryRecord,
  updateQueryExecutionStats,
  setQueryCollection,
  saveExtractedTerm,
  getExtractedVocabulary,
  getChannelById,
  upsertChannel,
  getAppSetting,
  setAppSetting,
  getQueryDemandSignals,
  reserveNativeVocabularyAiRun,
  completeNativeVocabularyAiRun,
  releaseNativeVocabularyAiRun,
  recordNativeVocabularyAiResponse,
  getQueryQualityDecayedCounts,
  getQueryPortfolioBudgetState,
  isQuotaFreeProviderAvailable,
  getQueryQuotaSpendRows,
  getQueryFailureStates,
  getInFlightPrimaryTermUsage,
  getActiveQueryRunQueryIds,
  getQueryTerminologyCurrentStatuses,
  persistExtractedQueryCandidates,
  getStandaloneExtractedQueryCandidates,
  linkExtractedQueryCandidate,
  markExtractedQueryCandidatesAttempted,
  markExtractedQueryCandidatesCapDeferred,
  reconcileExtractedQueryCandidates,
  persistQueryTerminologyDigest,
  getQueryRunReward,
  isRetryableInfrastructureFailure
} from './db';
import {
  computeNativeVocabularyMetadataHash,
  computeNativeVocabularyRequestId,
  estimateNativeVocabularyActualCostMicrounits,
} from './nativeVocabularyBudget';
import { getYouTubeQuotaDay } from './youtubeQuotaDay';
import { assertCountryAllowed } from './countryExclusion';
import { evaluateAutonomousQueryAuthority } from './autonomousQueryAuthority';
import { isTerminologyKillSwitchActive, TERMINOLOGY_KILL_SWITCH_KEY } from './terminologyKillSwitch';
import { isForbiddenProseQuery, normalizeQuery, planCountryNativeProposalQuery, planDiverseQueries, planFrontierTargetedQuery, rotateAwayFromMostRecentIntent, reformulatePollutedQuery, shouldGenerateNativeQueries } from './queryPlanner';
import { parseGenerationMetadata, revalidateQueryRecordAdmission, withQueryAdmission, type QueryRecordAdmission } from './queryQuality/admission';
import { parseQueryGenerationProvenance } from './queryGenerationProvenance';
import { rememberQueryCandidates } from './queryGenerationMemory';
import { isRewardEligibleQuota } from './queryQuality/accounting';
import { selectionHistoryFor } from './queryQuality/composition';
import {
  DECAY_HALF_LIFE_DAYS,
  MAX_SELECTION_INDEX,
  MIN_SELECTION_SAMPLE,
  SELECTOR_C,
  boundedPortfolioRatio,
  computePosterior,
  decayWeight,
  empiricalPrior,
  promotionQualityScore,
} from './queryQuality/posterior';
import { coverageCellFor, portfolioBudget, buildHierarchy, capReason, selectHierarchicalUcb } from './queryQuality/selector';
import { isQuerySelectable } from './queryQuality/lifecycle';
import { preservedCollisionAction, preservedRowBlocksNormalScheduling, preservedRowFrontierExactMatch } from './frontierLineage';
import { classifyLifecycleTier, coverageComplete, coverageDeficit, ARM_MIN_RESULTS, ARM_MIN_RUNS, PRODUCTIVE_FRESH_PER_RUN_DEFAULT, type ArmEvidence, type LifecycleTier } from './queryLifecycle';
import { classifyQueryShape, discoveryArmPlan } from './queryDiscoveryArms';
import { shouldSkipTargetedGeneration } from './discoveryFallbackPolicy';
import { getCountryMarketProfile } from './queryQuality/profiles';
import type { DecayedArmCounts, SelectorCandidate, SelectorContext, SelectorDecision } from './queryQuality/types';
import { selectQueryCollection, isCollectionChangeEligible, isSeverelyContaminatedQuery, type QueryFunnelMetrics, type QueryPromotionGuard } from './queryPerformance';
import { resolveProvenPolicy } from './queryQuality/provenPolicy';
import { digestQueryTerminologyMetadata, resolveSavedTerminologyDisposition } from './queryQuality/terminologyRevalidation';
import { attributeTerminologyPerformance, buildNoveltyBaseline, classifyNativeCandidate, detectSpamSignals, findLiteralSpan, getPlannerTerminology, normalizeTerm, observeTerminology, observeTerminologyDetailed, KNOWN_INSTRUMENT_TERMS, type LiteralSourceText, type LiteralSpanMatch, type NativeAdmissionRejectReason, type NoveltyBaseline, type TerminologyObservationResult } from './terminologyIntelligence';
import type { ExplicitTerminologyLanguageContext } from './terminologyLanguageContext';
import { canonicalCountry } from './countryInference';
import { selectExplicitTerminologyLanguageContext } from './terminologyLanguageContext';
import { isExtractedStandaloneQuery, isNuisanceVocabularySurface, isSearchableTradingTerm, reviewedNativePhraseLanguages } from './terminologySearchability';
import { assessLlmQueryCandidates, deriveDeterministicQueryCandidates, type ExtractedQueryCandidate, type ExtractedQuerySource } from './extractedQueryDiscovery';
import { countrySearchLanguageCandidates, normalizeLanguageCode } from './countrySearchHints';
import { executeProviderCall, getGeminiOrgSemanticCooldownExpiry } from './providerResilience';
import {
  attachGeminiRouteErrorSidecar,
  configuredGeminiRoutes,
  geminiRouteOrg,
  persistAllRoutesUnauthorized,
  resolveBlockedGeminiOrgs,
  resolveCoolingGeminiOrgs,
  runGeminiRouteFailover,
  withGeminiProbeLease,
  type GeminiRoute,
} from './evidenceEngine/providers/GeminiSemanticProvider';
import { appendProviderCallEvent } from './db';
import { getPublishedOrganicQueryCandidates } from './organicQueryExpansion';
import { type DiscoveryNeighborhoodDimensions, createNeighborhoodKey } from './discoveryNeighborhood';
import {
  freeSignalToQueryCandidates,
  getStoredFreeQuerySignals,
  refreshFreeQuerySignalsForCountry,
  type FreeSignalQueryCandidate,
} from './freeQuerySignals';
import type { DemandSignalQueryCandidate } from './queryPlanner';

/**
 * Extracted-query discovery is paused while the semantic extractor is rebuilt.
 * The flag is fail-closed: only a trimmed, case-insensitive `true` re-enables
 * generation and serving. The ledger/schema stay in place for the future rewrite.
 */
export const EXTRACTED_QUERY_DISCOVERY_ENABLED_KEY = 'extracted_query_discovery_enabled';

export function isExtractedQueryDiscoveryEnabled(value: unknown): boolean {
  return String(value ?? '').trim().toLowerCase() === 'true';
}

/** Single fail-closed reader used by extraction, generation and selection. */
export async function loadExtractedQueryDiscoveryEnabled(): Promise<boolean> {
  return isExtractedQueryDiscoveryEnabled(
    await getAppSetting(EXTRACTED_QUERY_DISCOVERY_ENABLED_KEY, 'false')
  );
}

/** True for rows owned by the paused feature, including its quarantine marker. */
export function isExtractedStandaloneQueryRow(row: { generation_metadata?: unknown }): boolean {
  const metadata = row.generation_metadata;
  if (!metadata || typeof metadata !== 'object') return false;
  const value = metadata as Record<string, unknown>;
  return value.queryTemplate === 'EXTRACTED_STANDALONE' || value.extractedQueryPaused === true;
}

/** Keep the paused feature out of every selection path while disabled. */
export function filterPausedExtractedQueryRows<T extends { generation_metadata?: unknown }>(
  rows: T[],
  enabled: boolean,
): T[] {
  return enabled ? rows : rows.filter(row => !isExtractedStandaloneQueryRow(row));
}

// AI Client lazy initialization (per-route cache so failover rotates across all GEMINI_API_KEY slots)
const queryIntelligenceGeminiClients = new Map<string, GoogleGenAI>();
function getGeminiClientForRoute(route: GeminiRoute): GoogleGenAI {
  const existing = queryIntelligenceGeminiClients.get(route.id);
  if (existing) return existing;
  const created = new GoogleGenAI({
    apiKey: route.key,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  queryIntelligenceGeminiClients.set(route.id, created);
  return created;
}

async function callGeminiSafe<T>(promptFn: () => Promise<T>, retries = 2, delayMs = 1500): Promise<T> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await promptFn();
    } catch (e: any) {
      if (e?.providerCapacityExhausted === true || e?.errorClass === 'RATE_LIMIT' || e?.errorClass === 'CREDENTIALS_EXHAUSTED') {
        throw e;
      }
      const errStr = String(e?.message || e || '');
      const isQuotaError = e?.status === 429 || e?.code === 429 || errStr.includes('429') || errStr.includes('RESOURCE_EXHAUSTED') || /\bquota\b/i.test(errStr);
      if (isQuotaError) throw e;
      const isTransient = e?.status === 503 || e?.code === 503 || errStr.includes('503') || errStr.includes('high demand');
      if (isTransient && attempt < retries) {
        const backoff = delayMs * Math.pow(2, attempt);
        await new Promise(r => setTimeout(r, backoff));
        continue;
      }
      throw e;
    }
  }
  throw new Error('Gemini API call failed after retries');
}

// ==========================================
// 1. CREATOR QUALITY SCORER
// ==========================================

const TECHNICAL_TRADING_KEYWORDS = [
  'order flow', 'market structure', 'price action', 'volume profile',
  'delta divergence', 'fair value gap', 'fvg', 'liquidity sweep', 'ict concepts',
  'smc', 'smart money', 'premarket', 'technical analysis', 'backtest', 'session analysis',
  'dax analyse', 'cac 40', 'ftse', 'ibex 35', 'nq futures', 'es futures', 'xetra',
  'risk management', 'journal de trading', 'bitácora', 'morgenbriefing', 'analyse technique'
];

const SPAM_HYPE_KEYWORDS = [
  '1000x', '100% win rate', 'get rich', 'guaranteed profit', 'easy money',
  'millionaire overnight', 'secret hack', 'copy my trades 100%', 'free signal group'
];

/**
 * Calculates a non-engagement-dominant Creator Quality Score (0 - 100).
 * Freshness must come from observed publication timestamps/activity metadata;
 * merely receiving one or more search-result titles is not proof that a creator
 * is currently active.
 */
export function calculateCreatorQualityScore(
  channel: Partial<ChannelRecord> & { channel_name: string },
  videoTitles: string[] = [],
  description: string = ''
): { score: number; breakdown: QualityScoreBreakdown } {
  const reasons: string[] = [];
  const textCorpus = `${channel.channel_name} ${description} ${videoTitles.join(' ')}`.toLowerCase();

  // 1. Educational & Trading Authenticity (Max 35)
  let educationalScore = 15; // baseline neutral
  let techMatchCount = 0;
  for (const kw of TECHNICAL_TRADING_KEYWORDS) {
    if (textCorpus.includes(kw)) {
      techMatchCount++;
    }
  }
  if (techMatchCount >= 4) {
    educationalScore += 20;
    reasons.push(`High density of authentic trading concepts (${techMatchCount} technical terms found)`);
  } else if (techMatchCount >= 2) {
    educationalScore += 12;
    reasons.push(`Includes native technical trading terms (${techMatchCount} found)`);
  } else if (techMatchCount === 1) {
    educationalScore += 5;
    reasons.push('Basic trading terms present');
  } else {
    reasons.push('Limited explicit technical analysis keywords found');
  }

  // Deduct for spam hype
  let hypePenalty = 0;
  for (const hype of SPAM_HYPE_KEYWORDS) {
    if (textCorpus.includes(hype)) {
      hypePenalty += 10;
    }
  }
  if (hypePenalty > 0) {
    educationalScore = Math.max(0, educationalScore - hypePenalty);
    reasons.push(`Penalized for clickbait/get-rich marketing copy (-${hypePenalty} pts)`);
  }

  educationalScore = Math.min(35, Math.max(0, educationalScore));

  // 2. Freshness & Activity (Max 25). Unknown is deliberately neutral-low:
  // search result titles can be 5, 10, or 15 years old and must not earn a
  // maximum freshness score without an observed upload timestamp.
  let freshnessScore = 8;
  const band = channel.activity_band || 'UNKNOWN';
  if (band === 'VERY_ACTIVE') {
    freshnessScore = 25;
    reasons.push('Very active creator: latest observed upload is within 30 days');
  } else if (band === 'ACTIVE') {
    freshnessScore = 22;
    reasons.push('Active creator: latest observed upload is within 90 days');
  } else if (band === 'OCCASIONAL') {
    freshnessScore = 14;
    reasons.push('Occasionally active creator: latest observed upload is within one year');
  } else if (band === 'DORMANT') {
    freshnessScore = 2;
    reasons.push('Dormant creator: latest observed upload is older than one year');
  } else if (channel.latest_upload_at && Number.isFinite(Date.parse(channel.latest_upload_at))) {
    const ageDays = Math.max(0, (Date.now() - Date.parse(channel.latest_upload_at)) / 86_400_000);
    freshnessScore = ageDays <= 30 ? 25 : ageDays <= 90 ? 22 : ageDays <= 365 ? 14 : 2;
    reasons.push(`Freshness derived from latest observed upload (${Math.round(ageDays)} days ago)`);
  } else {
    reasons.push('Creator activity has not yet been verified; no freshness bonus awarded from search titles alone');
  }

  // 3. Community Presence (Max 25)
  let communityScore = 10;
  if (channel.discord_status === 'ACTIVE') {
    communityScore = 25;
    reasons.push('Verified active Discord/Telegram community with high member activity');
  } else if (channel.discord_status === 'ACTIVE_LOW_VOLUME') {
    communityScore = 20;
    reasons.push('Verified active community with moderate engagement');
  } else if (channel.discord_invite) {
    communityScore = 15;
    reasons.push('Community invite link detected and pending verification');
  } else {
    reasons.push('No verified trading community link found yet');
  }

  // 4. Low Fluff / Formatting Score (Max 15)
  let lowFluffScore = 12;
  if (channel.country_status === 'CONFIRMED') {
    lowFluffScore += 3;
    reasons.push('High country provenance match with native market alignment');
  }

  const totalScore = Math.min(100, Math.round(educationalScore + freshnessScore + communityScore + lowFluffScore));

  return {
    score: totalScore,
    breakdown: {
      educational_authenticity: Math.round(educationalScore),
      freshness_activity: Math.round(freshnessScore),
      community_presence: Math.round(communityScore),
      low_fluff_score: Math.round(lowFluffScore),
      reasons
    }
  };
}

// ==========================================
// 2. SELF-LEARNING VOCABULARY EXTRACTION LOOP
// ==========================================

/**
 * Extracts recurring trading terminology, instruments, and content styles
 * from high-quality creators and feeds them back into the knowledge base.
 */
export interface RuleInstrumentHit {
  instrument: string;
  located: LiteralSpanMatch;
  /** Solicitation signals in the matched source text (evidence-only). */
  sourceSpamSignals: string[];
}

/**
 * Boundary-aware rule matching over the single canonical instrument list.
 * Each known instrument is located with findLiteralSpan (word-boundary aware
 * for Latin scripts), so word fragments such as 'ES' inside 'heroes' never
 * become instrument evidence. Exported for unit testing.
 */
export function findRuleInstrumentHits(
  channelName: string,
  videoTitles: string[],
  description: string,
  videoIds?: Array<string | null>,
  origins?: ExtractionSourceOrigins,
  playlists?: Array<{ id?: string; name: string; description?: string }>,
): RuleInstrumentHit[] {
  const sources = buildLiteralSources(channelName, videoTitles, description, videoIds, origins, playlists);
  const hits: RuleInstrumentHit[] = [];
  for (const instrument of KNOWN_INSTRUMENT_TERMS) {
    const located = findLiteralSpan(instrument, sources);
    if (!located) continue;
    const matchedSource = sources.find(
      source => source.kind === located.sourceKind && source.index === located.sourceIndex
    );
    hits.push({ instrument, located, sourceSpamSignals: matchedSource ? detectSpamSignals(matchedSource.text) : [] });
  }
  return hits;
}

/**
 * Align YouTube video IDs to video titles. Positional when the videos array
 * lines up exactly with the titles; title-matched fallback otherwise; null
 * where no video is known. Exported for unit testing.
 */
export function alignVideoIdsToTitles(
  titles: string[],
  videos?: Array<{ id?: string; title: string }>,
  matchedVideo?: { id?: string | null; title?: string | null }
): Array<string | null> {
  // Production fallback: when no hydrated video records exist but the matched
  // retrieval document carries the provider-native video ID, it forms a
  // single-video pool — never inferred or fabricated, only preserved through
  // title equality. Mismatched titles honestly yield null.
  const pool =
    videos && videos.length > 0
      ? videos
      : matchedVideo?.id && matchedVideo?.title
        ? [{ id: matchedVideo.id, title: matchedVideo.title }]
        : undefined;
  if (pool && pool.length === titles.length && pool.every((video, index) => video.title === titles[index])) {
    return pool.map(video => video.id ?? null);
  }
  // Title-match fallback consumes each video once: duplicate titles take the
  // next unmatched same-title video in encounter order, and positions with no
  // remaining match get null. Ambiguous duplicates therefore degrade to null
  // provenance instead of repeating one video's ID across positions.
  const used = new Set<number>();
  return titles.map(title => {
    const hit = (pool ?? []).findIndex((video, index) => !used.has(index) && video.title === title);
    if (hit < 0) return null;
    used.add(hit);
    return pool?.[hit]?.id ?? null;
  });
}

/**
 * Whether Gemini extraction has any text worth analyzing. The channel name
 * always counts: post-approval enrichment passes no metadata titles or
 * descriptions, but valid literal terminology in the channel name alone must
 * still reach native admission (with CHANNEL_NAME provenance). Exported for
 * unit testing.
 */
export function hasNativeExtractionText(channelName: string, titles: string[], description: string): boolean {
  return channelName.trim() !== '' || titles.length > 0 || description.length > 20;
}

/**
 * Parse Gemini vocabulary output. Returns undefined when no JSON object is
 * present; THROWS on malformed JSON (provider-side garbage — the caller
 * treats that as a provider failure with warn-and-skip, distinct from
 * persistence failures in admission, which propagate for retry).
 */
export function parseNativeVocabularyResponse(resText: string): { terminology?: unknown; instruments?: unknown; phrases?: unknown; formats?: unknown; queries?: unknown } | undefined {
  const jsonMatch = (resText || '').match(/\{[\s\S]*\}/);
  if (!jsonMatch) return undefined;
  return JSON.parse(jsonMatch[0]);
}

export interface ExtractionSourceOrigins {
  /** False when videoTitles are not YouTube metadata (fallbacks/prose). */
  videoTitlesAreMetadata?: boolean;
  /** False when description is not YouTube metadata (inspection prose). */
  descriptionIsMetadata?: boolean;
}

/**
 * Build literal-traceability sources with honest provenance kinds.
 * Non-metadata inputs (search-query fallback titles, inspection prose,
 * channel-name duplicates) are excluded from provenance evidence rather than
 * mislabeled as VIDEO_TITLE/DESCRIPTION. Exported for unit testing.
 */
/**
 * Playlists complement video evidence; they never become a playlist-only
 * extraction source. Exported so the pipeline rule is directly testable.
 */
export function selectComplementaryPlaylists<T extends { name: string; description?: string }>(
  videoTitles: string[],
  playlists?: T[],
): T[] {
  return videoTitles.length > 0 ? (playlists || []) : [];
}

export function buildLiteralSources(
  channelName: string,
  videoTitles: string[],
  description: string,
  videoIds?: Array<string | null>,
  origins?: ExtractionSourceOrigins,
  playlists?: Array<{ id?: string; name: string; description?: string }>,
): LiteralSourceText[] {
  return [
    { kind: 'CHANNEL_NAME', index: 0, text: channelName },
    ...(origins?.videoTitlesAreMetadata === false
      ? []
      : videoTitles.map((value, index) => ({ kind: 'VIDEO_TITLE' as const, index, text: value, videoId: videoIds?.[index] ?? null }))),
    ...(origins?.descriptionIsMetadata === false
      ? []
      : [{ kind: 'DESCRIPTION' as const, index: 0, text: description }]),
    ...(playlists || []).flatMap((playlist, index) => [
      { kind: 'PLAYLIST_TITLE' as const, index, text: playlist.name },
      ...(playlist.description ? [{ kind: 'PLAYLIST_DESCRIPTION' as const, index, text: playlist.description }] : []),
    ]),
  ];
}

export interface NativeAdmissionDeps {
  saveTerm: (country: string, term: string, category: 'terminology' | 'instrument' | 'phrase' | 'format', channelId?: string) => Promise<unknown>;
  observeTerm: (args: Parameters<typeof observeTerminologyDetailed>[0]) => Promise<TerminologyObservationResult | null>;
  log?: (message: string) => void;
  /**
   * Idempotent vocabulary repair (row + link + counters as one unit).
   * Defaults to defaultReconcileExtractedTerm.
   */
  reconcileTerm?: (country: string, term: string, category: 'terminology' | 'instrument' | 'phrase' | 'format', channelId?: string) => Promise<ReconcileOutcome>;
}

/**
 * Repair insert mirroring saveExtractedTerm's row shape, but ON CONFLICT DO
 * NOTHING instead of incrementing occurrences. Observation and
 * extracted-vocabulary persistence intentionally share no transaction (separate
 * lanes); when a save fails after its observation committed, a later replay
 * hits ON CONFLICT (observationInserted=false) and this repair recreates the
 * missing vocabulary row without double-counting — concurrent repairs are
 * naturally idempotent.
 */
export interface ReconcileOutcome {
  rowInserted: boolean;
  linkInserted: boolean;
}

/**
 * Idempotent vocabulary repair: reconciles the vocabulary row, its
 * channel source link, and the derived validation_count/trust_tier as one
 * unit. Row existence alone proves nothing (a save can fail after the row
 * upsert but before linkage/counters), so every repair re-resolves the row
 * id (normalized term equivalence — earliest spelling wins, no case-variant
 * duplicates), links the channel (ON CONFLICT DO NOTHING), and recomputes
 * the derived counters from the links. All inside one transaction under an
 * advisory lock on the normalized term identity, so concurrent repairs for
 * any spelling or channel collapse to one row with every valid link and
 * uninflated counts. Repaired rows start at occurrences 0: only genuine new
 * observations increment (via saveTerm), so a repair racing an in-flight
 * save can never inflate frequency — the saver always brings it to exactly 1.
 */
export async function defaultReconcileExtractedTerm(country: string, term: string, category: 'terminology' | 'instrument' | 'phrase' | 'format', sourceChannelId?: string, clientOverride?: { query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }): Promise<ReconcileOutcome> {
  // Keep the migration invariant durable: repairing an existing row must not
  // recompute a nuisance surface back to trust tier 2 from retained sources.
  if (isNuisanceVocabularySurface(term)) return { rowInserted: false, linkInserted: false };
  const { normalizeTerm: normalizeTermForReconcile } = await import('./terminologyIntelligence');
  const db = clientOverride ?? await getDb();
  const clean = term.trim();
  if (!clean) return { rowInserted: false, linkInserted: false };
  const normalized = normalizeTermForReconcile(clean);
  // Same write-boundary identity as saveExtractedTerm and the observation
  // layer: country aliases collapse to canonical so rows, locks, links, and
  // occurrence reconciliation never split by spelling.
  const countryCanon = canonicalCountry(country);
  const poolLike = 'connect' in (db as object) && typeof (db as { connect?: unknown }).connect === 'function' ? (db as unknown as import('pg').Pool) : null;
  const client = poolLike ? await poolLike.connect() : null;
  const runner = (client ?? db) as unknown as { query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }> };
  try {
    if (client) await runner.query('BEGIN');
    await runner.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`extracted-vocab:${countryCanon}:${normalized}`]);
    // Country-wide scan with in-code normalized comparison: SQL lower()
    // cannot express NFKC/whitespace canonicalization, so a lower() prefilter
    // would miss equivalent rows ('order  flow' vs 'order flow') and split
    // links across duplicate rows. Per-country vocabularies are small; repair
    // is rare, so the scan cost is bounded and correctness comes first.
    const existing = await runner.query(
      `SELECT id, term FROM extracted_trading_vocabulary WHERE country=$1 ORDER BY id ASC`,
      [countryCanon]
    );
    let rowId: number | null = null;
    let rowInserted = false;
    for (const row of existing.rows || []) {
      if (normalizeTermForReconcile(String(row.term)) === normalized) {
        rowId = Number(row.id);
        break;
      }
    }
    if (rowId === null) {
      const inserted = await runner.query(
        `INSERT INTO extracted_trading_vocabulary(country,term,category,source_channel_id,occurrences,first_extracted,last_extracted,trust_tier,validation_count) VALUES($1,$2,$3,$4,0,now(),now(),3,0) ON CONFLICT(country,term) DO NOTHING RETURNING id`,
        [countryCanon, clean, category, sourceChannelId || null]
      );
      if (inserted.rows?.[0]?.id !== undefined && inserted.rows?.[0]?.id !== null) {
        rowId = Number(inserted.rows[0].id);
        rowInserted = true;
      } else {
        const reread = await runner.query(
          `SELECT id, term FROM extracted_trading_vocabulary WHERE country=$1 ORDER BY id ASC`,
          [countryCanon]
        );
        for (const row of reread.rows || []) {
          if (normalizeTermForReconcile(String(row.term)) === normalized) {
            rowId = Number(row.id);
            break;
          }
        }
      }
    }
    let linkInserted = false;
    if (rowId !== null && sourceChannelId) {
      const linked = await runner.query(
        `INSERT INTO extracted_vocabulary_sources(term_id,channel_id) SELECT $1,$2 WHERE EXISTS(SELECT 1 FROM channels WHERE channel_id=$2 AND trading_status='TRADING_CONFIRMED') ON CONFLICT DO NOTHING RETURNING term_id`,
        [rowId, sourceChannelId]
      );
      linkInserted = (linked.rows?.length ?? 0) > 0;
      await runner.query(
        `UPDATE extracted_trading_vocabulary v SET validation_count=s.confirmed_sources,trust_tier=CASE WHEN s.confirmed_sources>=2 THEN 2 ELSE 3 END FROM (SELECT COUNT(DISTINCT evs.channel_id)::int confirmed_sources FROM extracted_vocabulary_sources evs JOIN channels c ON c.channel_id=evs.channel_id AND c.trading_status='TRADING_CONFIRMED' WHERE evs.term_id=$1) s WHERE v.id=$1`,
        [rowId]
      );
      // Frequency is derived from committed observations, never incremented
      // here: a repaired row converges to exactly the persisted evidence
      // count no matter how many repairs race or retry.
      await runner.query(
        `UPDATE extracted_trading_vocabulary v SET occurrences=s.n FROM (SELECT COUNT(*)::int n FROM terminology_observations o JOIN canonical_trading_terms t ON t.id=o.canonical_term_id WHERE t.country=$2 AND t.normalized_term=$3) s WHERE v.id=$1 AND EXISTS(SELECT 1 FROM canonical_trading_terms t WHERE t.country=$2 AND t.normalized_term=$3)`,
        [rowId, countryCanon, normalized]
      );
    }
    if (client) await runner.query('COMMIT');
    return { rowInserted, linkInserted };
  } catch (error) {
    if (client) await runner.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (client) client.release();
  }
}

export interface NativeAdmissionReport {
  admitted: number;
  /** Already-recorded observations reused idempotently (no new writes). */
  duplicates: number;
  rejected: Record<NativeAdmissionRejectReason, number>;
}

const EMPTY_ADMISSION_REJECTIONS = (): Record<NativeAdmissionRejectReason, number> => ({
  'non-string': 0,
  'too-short': 0,
  'non-literal': 0,
  spam: 0,
  'novelty-unknown': 0,
  'observation-failed': 0,
});

export interface ExtractionVideoSource {
  videoTitles: string[];
  videos?: Array<{ id?: string; title: string; language?: string }>;
  matchedDocument?: { type?: string; providerNativeId?: string; title?: string };
  description?: string;
  playlists?: Array<{ id?: string; name: string; description?: string }>;
  detectedLanguages?: Array<{ language: string; confidence?: number }>;
}

/**
 * Retry repair for preserved/confirmed channels: replays vocabulary extraction
 * so a save that failed after its observation committed cannot strand missing
 * rows behind early-return paths. Honors the normal extraction bars (confirmed
 * trading status, quality threshold, no manual-search training) exactly like
 * the main path. Idempotent; returns true when the replay completed without
 * error. While the terminology kill switch is active extraction is a no-op,
 * so `true` then means "no error", not "work performed" (production callers
 * currently ignore the value; tests assert it).
 */
export async function replayVocabularyForRetry(
  channel: ChannelRecord,
  candidate: ExtractionVideoSource,
  source: DiscoverySource,
  isRetry: boolean,
  deps?: { extractVocabulary?: typeof extractVocabularyFromCreator }
): Promise<boolean> {
  if (!isRetry) return false;
  if (source === 'manual_search') return false;
  if (channel.trading_status !== 'TRADING_CONFIRMED') return false;
  // Gate-1 halt-before-learning: rejected countries never train vocabulary,
  // including on the retry path.
  if (channel.country_status === 'REJECTED') return false;
  if (channel.quality_score == null || channel.quality_score < 55) return false;
  const extract = deps?.extractVocabulary ?? extractVocabularyFromCreator;
  await extract(
    channel,
    candidate.videoTitles,
    candidate.description ?? '',
    false,
    selectExplicitTerminologyLanguageContext(candidate),
    resolveExtractionVideoIds(candidate),
    undefined,
    undefined,
    undefined,
    candidate.playlists
  );
  return true;
}

/**
 * Production ingestion handoff: align YouTube video IDs to titles. When no
 * hydrated video records exist, the matched retrieval document's
 * provider-native ID is preserved through title equality (never inferred).
 * Exported so the handoff composition itself is unit-testable.
 */
export function resolveExtractionVideoIds(candidate: ExtractionVideoSource): Array<string | null> {
  return alignVideoIdsToTitles(
    candidate.videoTitles,
    candidate.videos,
    candidate.matchedDocument?.type === 'VIDEO'
      ? { id: candidate.matchedDocument.providerNativeId, title: candidate.matchedDocument.title }
      : undefined
  );
}

export interface NoveltyBaselineDeps {
  getVocabularies?: () => Promise<CountryVocabulary[]>;
  getExtracted?: (country: string) => Promise<ExtractedTermRecord[]>;
}

/**
 * Loads the novelty baseline for one extraction. Lookup INFRASTRUCTURE
 * failures throw (caller retries via the job system); a successful lookup
 * with no country row resolves to an unknown baseline that rejects
 * candidates without throwing. Fail-closed classification and retryable
 * infrastructure errors are therefore distinct outcomes, never conflated.
 */
export async function loadNoveltyBaseline(
  country: string,
  deps?: NoveltyBaselineDeps
): Promise<NoveltyBaseline> {
  const getVocabularies = deps?.getVocabularies ?? getCountryVocabularies;
  const getExtracted = deps?.getExtracted ?? getExtractedVocabulary;
  let vocab: CountryVocabulary | undefined;
  let vocabOk = true;
  const failures: Array<{ lookup: string; error: unknown }> = [];
  try {
    const all = await getVocabularies();
    vocab = all.find(entry => entry.country.toLowerCase() === country.toLowerCase());
  } catch (error) {
    vocabOk = false;
    failures.push({ lookup: 'curated-vocabulary', error });
  }
  let existingTerms: string[] = [];
  let existingOk = true;
  try {
    existingTerms = (await getExtracted(country)).map(row => row.term);
  } catch (error) {
    existingOk = false;
    failures.push({ lookup: 'extracted-vocabulary', error });
  }
  if (!vocabOk || !existingOk) {
    // Preserve the original failure causes and retryable codes so
    // isRetryableInfrastructureFailure classifies this as infrastructure
    // (retry-policy path) rather than an ordinary failure that burns
    // max_attempts, and logs identify which lookup failed and why.
    // Retryability comes from ANY failure, judged by the same classifier the
    // job system uses: a later ETIMEDOUT must not hide behind an earlier
    // non-retryable error (or vice versa) — when any lookup failed
    // transiently, the job should use the retry policy rather than burning
    // max_attempts or silently dropping candidates.
    const retryableFirst = failures.find(failure => isRetryableInfrastructureFailure(failure.error));
    const primary = ((retryableFirst ?? failures[0])?.error ?? {}) as Record<string, unknown>;
    const thrown = new Error(
      `[Vocabulary Extraction] novelty baseline lookups failed for country ${country} ` +
      `(${failures.map(failure => `${failure.lookup}: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`).join('; ')})`
    ) as Error & Record<string, unknown>;
    thrown.cause = (retryableFirst ?? failures[0])?.error;
    if (typeof primary.name === 'string' && primary.name) thrown.name = primary.name;
    for (const key of ['code', 'status', 'statusCode', 'retryable', 'errorClass', 'retryAt', 'retryAfterMs']) {
      if (thrown[key] === undefined && primary[key] !== undefined) thrown[key] = primary[key];
    }
    thrown.providerReasons = [
      ...new Set(
        failures.flatMap(failure =>
          Array.isArray((failure.error as Record<string, unknown> | null)?.providerReasons)
            ? ((failure.error as Record<string, unknown>).providerReasons as unknown[])
            : []
        ).map(String)
      ),
    ];
    throw thrown;
  }
  return buildNoveltyBaseline({ country, vocab, vocabOk, existingTerms, existingOk });
}

/**
 * Removes AI candidates already admitted by the rule path in the same
 * extraction run (normalized comparison). Rule and AI observations carry
 * different observation types, so without this filter one source mention
 * would persist twice and inflate evidence and occurrences.
 */
export function excludeRuleAdmittedInstruments(values: unknown[] | undefined, ruleObserved: Set<string>): unknown[] | undefined {
  if (!values) return undefined;
  return values.filter(raw => typeof raw !== 'string' || !ruleObserved.has(normalizeTerm(raw)));
}

/**
 * Ingestion-to-extraction handoff for vocabulary learning: resolves aligned
 * video IDs and invokes extraction with them. The extraction dependency is
 * injectable so tests can spy on exactly what the production path forwards.
 */
export async function invokeChannelVocabularyExtraction(
  channel: ChannelRecord,
  candidate: ExtractionVideoSource & { description?: string; detectedLanguages?: Array<{ language: string; confidence?: number }> },
  languageContext: ExplicitTerminologyLanguageContext | undefined,
  deps?: { extractVocabulary?: typeof extractVocabularyFromCreator },
  options?: {
    promotionEligible?: boolean;
    persistLegacyTerm?: boolean;
    queryRunId?: string;
    queryPageNumber?: number;
  }
): Promise<Array<string | null>> {
  const extractionVideoIds = resolveExtractionVideoIds(candidate);
  const extract = deps?.extractVocabulary ?? extractVocabularyFromCreator;
  await extract(
    channel,
    candidate.videoTitles,
    candidate.description ?? '',
    false,
    languageContext,
    extractionVideoIds,
    undefined,
    undefined,
    options,
    candidate.playlists
  );
  return extractionVideoIds;
}

/**
 * Admit parsed AI candidates into the native-v1 evidence ledger.
 * Classification is pure (classifyNativeCandidate); persistence is
 * observe-first — the extracted-term row is written only after a valid
 * terminology observation exists, so failed, invalid, or over-length
 * candidates never poison novelty retries. Dependencies are injectable for
 * unit testing; production defaults persist to the database.
 *
 * Emits one warn-level summary line when candidates were dropped or the
 * novelty baseline is unknown (counts by reason only, never source content),
 * so model drift and admission rate are observable.
 */
/**
 * Single success/failure boundary for AI-extracted vocabulary: at least one
 * candidate must survive the real admission checks the persistence path
 * applies — rule-exclusion, then literal/length/spam/novelty classification
 * via classifyNativeCandidate. This deliberately reuses the admission
 * classifier instead of a weaker duplicate validator, so the gate can never
 * accept what admission would reject (suppressing fallback for nothing) nor
 * reject what admission would accept. Novelty uses the provided baseline;
 * baseline-unavailable fails closed here exactly as in admission.
 */
export interface VocabularyAdmissibilityContext {
  sources: LiteralSourceText[];
  baseline: NoveltyBaseline;
  language?: string;
  country?: string;
  /** False when the creator may supply observations but not discovery terms. */
  queryCandidatesEligible?: boolean;
  ruleObserved: Set<string>;
}

export function isAdmissibleParsed(
  parsed: { terminology?: unknown; instruments?: unknown; phrases?: unknown; formats?: unknown; queries?: unknown } | undefined,
  ctx: VocabularyAdmissibilityContext
): boolean {
  if (!parsed) return false;
  const vocabularyBuckets = [parsed.terminology, parsed.instruments, parsed.phrases, parsed.formats];
  const vocabularyAdmissible = vocabularyBuckets.some(
    bucket =>
      Array.isArray(bucket) &&
      bucket.some(raw => {
        if (typeof raw !== 'string') return false;
        if (ctx.ruleObserved.has(normalizeTerm(raw))) return false;
        // Mirrors observeTerminologyDetailed's upper length bound, which the
        // classifier does not enforce: overlong candidates are rejected
        // downstream without throwing, so accepting them here would suppress
        // fallback for nothing.
        if (normalizeTerm(raw).length > 80) return false;
        const verdict = classifyNativeCandidate(raw, ctx.sources, ctx.baseline, { language: ctx.language });
        return verdict.admit === true;
      })
  );
  if (vocabularyAdmissible) return true;
  if (ctx.queryCandidatesEligible === false) return false;
  // The queries bucket has its own shape/intent/grounding rules. A literal but
  // unusable query (for example "live") must not suppress provider fallback.
  // An admissible query-only response is still useful: the caller persists it
  // through the extracted-query ledger, even though it does not create
  // canonical terminology evidence.
  if (!ctx.country || !Array.isArray(parsed.queries)) return false;
  const sources = ctx.sources
    .filter(source => source.kind !== 'CHANNEL_NAME')
    .map(source => ({
      kind: source.kind as ExtractedQuerySource['kind'],
      index: source.index,
      text: source.text,
      videoId: source.videoId ?? null,
    }));
  if (!sources.length) return false;
  return assessLlmQueryCandidates({
    queries: parsed.queries,
    sources,
    country: ctx.country,
    language: ctx.language,
    maxCandidates: 10,
  }).length > 0;
}

export async function admitNativeCandidates(args: {
  channel: ChannelRecord;
  sources: LiteralSourceText[];
  parsed: { terminology?: unknown[]; instruments?: unknown[]; phrases?: unknown[]; formats?: unknown[]; queries?: unknown[] };
  baseline: NoveltyBaseline;
  language?: string;
  locale?: string;
  humanApproved: boolean;
  humanObservation: 'HUMAN_APPROVED_CHANNEL' | 'ENRICHMENT';
  /** Extraction provider recorded on observation evidence (default GEMINI preserves existing callers). */
  extractor?: string;
  /**
   * Native promotion eligibility from the caller. false always wins; a true
   * value still cannot override the current channel gates inside
   * observeTerminologyDetailed. undefined preserves legacy observation
   * behavior while the flag is computed from current channel state.
   */
  promotionEligible?: boolean;
  /** false skips legacy extracted-vocabulary writes (lower-quality creators). */
  persistLegacyTerm?: boolean;
  /** Autonomous run/page provenance for exact novel-term attribution. */
  queryRunId?: string;
  queryPageNumber?: number;
  deps?: NativeAdmissionDeps;
}): Promise<NativeAdmissionReport> {
  const saveTerm = args.deps?.saveTerm ?? ((country, term, category, channelId) => saveExtractedTerm(country, term, category, channelId));
  const observeTerm = args.deps?.observeTerm ?? ((observeArgs) => observeTerminologyDetailed(observeArgs));
  const reconcileTerm = args.deps?.reconcileTerm ?? defaultReconcileExtractedTerm;
  const log = args.deps?.log ?? ((message) => console.warn(message));
  const rejected = EMPTY_ADMISSION_REJECTIONS();
  let admitted = 0;
  let duplicates = 0;
  const admit = async (
    raw: unknown,
    category: 'terminology' | 'instrument' | 'phrase' | 'format',
    termType: 'TERMINOLOGY' | 'INSTRUMENT' | 'PHRASE' | 'FORMAT',
    observationType: 'HUMAN_APPROVED_CHANNEL' | 'ENRICHMENT',
    approved: boolean | undefined
  ): Promise<void> => {
    const verdict = classifyNativeCandidate(raw, args.sources, args.baseline, { language: args.language });
    if (verdict.admit === false) {
      rejected[verdict.reason] += 1;
      return;
    }
    const observation = await observeTerm({
      term: String(raw), country: args.channel.country, termType, observationType,
      channelId: args.channel.channel_id, videoId: verdict.located.videoId ?? undefined, humanApproved: approved,
      language: args.language, locale: args.locale,
      communityFingerprint: args.channel.discord_invite || undefined,
      promotionEligible: args.promotionEligible,
      queryRunId: args.queryRunId,
      queryPageNumber: args.queryPageNumber,
      evidence: {
        extractor: args.extractor ?? 'GEMINI', qualityVersion: 'native-v1', literal: true,
        sourceRef: { kind: verdict.located.sourceKind, index: verdict.located.sourceIndex, span: verdict.located.span, videoId: verdict.located.videoId ?? null, sourceHash: verdict.located.sourceHash },
        novel: verdict.novelty.novel, knownAs: verdict.novelty.knownAs,
        generic: verdict.flags.generic, spamConfirmed: false, spamSignals: verdict.spamSignals, sourceSpamSignals: verdict.sourceSpamSignals,
        translationRisk: verdict.flags.translationRisk,
      },
    });
    if (observation == null) {
      rejected['observation-failed'] += 1;
      return;
    }
    // Legacy-vocabulary bypass guard: lower-quality, nuisance-shaped or
    // otherwise ineligible observations never increment extracted_vocabulary,
    // so the planner cannot serve them through learnedVocabulary without the
    // v2 basis. Canonical observation evidence is still retained above.
    if (args.persistLegacyTerm === false || isNuisanceVocabularySurface(String(raw))) {
      if (observation.observationInserted) admitted += 1;
      else duplicates += 1;
      return;
    }
    // Occurrence counts advance only on newly persisted evidence. A replayed
    // (already-recorded) observation is reconciled as a unit — row, channel
    // link, and derived counters — because row existence alone never proves a
    // past save completed. Thrown errors propagate (never swallowed).
    if (!observation.observationInserted) {
      const repair = await reconcileTerm(args.channel.country, String(raw), category, args.channel.channel_id);
      if (repair.rowInserted || repair.linkInserted) admitted += 1;
      else duplicates += 1;
      return;
    }
    await saveTerm(args.channel.country, String(raw), category, args.channel.channel_id);
    admitted += 1;
  };
  if (args.parsed.terminology) {
    for (const t of args.parsed.terminology) await admit(t, 'terminology', 'TERMINOLOGY', args.humanObservation, args.humanApproved);
  }
  if (args.parsed.instruments) {
    for (const i of args.parsed.instruments) await admit(i, 'instrument', 'INSTRUMENT', args.humanObservation, args.humanApproved);
  }
  if (args.parsed.phrases) {
    for (const pp of args.parsed.phrases) await admit(pp, 'phrase', 'PHRASE', 'ENRICHMENT', undefined);
  }
  if (args.parsed.formats) {
    for (const f of args.parsed.formats) await admit(f, 'format', 'FORMAT', 'ENRICHMENT', undefined);
  }
  const dropped = (Object.values(rejected) as number[]).reduce((sum, count) => sum + count, 0);
  if (dropped > 0 || !args.baseline.ok) {
    log(
      `[Vocabulary Extraction] channel ${args.channel.channel_id} native admission: admitted=${admitted} duplicates=${duplicates} ` +
      `rejected=${JSON.stringify(rejected)} noveltyBaseline=${args.baseline.ok ? 'ok' : `unknown:${args.baseline.failed.join(',')}`}`
    );
  }
  return { admitted, duplicates, rejected };
}

export async function extractVocabularyFromCreator(
  channel: ChannelRecord,
  videoTitles: string[] = [],
  description: string = '',
  humanApproved = false,
  languageContext?: ExplicitTerminologyLanguageContext,
  videoIds?: Array<string | null>,
  origins?: ExtractionSourceOrigins,
  deps?: { isKillSwitchActive?: () => Promise<boolean> },
  options?: {
    promotionEligible?: boolean;
    persistLegacyTerm?: boolean;
    /** Autonomous run/page provenance for exact novel-term attribution. */
    queryRunId?: string;
    queryPageNumber?: number;
  },
  playlists?: Array<{ id?: string; name: string; description?: string }>,
): Promise<ExtractedTermRecord[]> {
  const extracted: ExtractedTermRecord[] = [];

  // Extraction-path kill switch: while active this function is a hard no-op.
  // No rule evidence, no provider calls (Groq or Gemini), no writes — the
  // emergency stop must stop new terminology evidence, not just the AI leg.
  // The check runs before any database work so a stop cannot depend on the
  // rest of the pipeline being healthy.
  const killSwitchActive = await (deps?.isKillSwitchActive ?? isTerminologyKillSwitchActive)();
  if (killSwitchActive) {
    console.warn(
      `[Vocabulary Extraction] Skipped for channel ${channel.channel_id}: terminology kill switch is active (app_settings.${TERMINOLOGY_KILL_SWITCH_KEY}='true').`
    );
    return [];
  }

  const geminiRoutes = configuredGeminiRoutes();

  if (!channel.country || channel.country === 'Unknown' || channel.trading_status !== 'TRADING_CONFIRMED') return [];

  // Non-metadata inputs are invisible to every extraction path, including rule
  // evidence and the playlist complement.
  const effTitles = origins?.videoTitlesAreMetadata === false ? [] : videoTitles;
  const effDesc = origins?.descriptionIsMetadata === false ? '' : description;
  const effectivePlaylists = selectComplementaryPlaylists(effTitles, playlists);

  // 1. Rule-based extraction of instruments over the single canonical list
  // (KNOWN_INSTRUMENT_TERMS — shared with novelty classification, never
  // duplicated). Boundary-aware literal matching: 'ES' inside 'heroes' or
  // 'trades' is a word fragment, never instrument evidence.
  // Within-run dedupe: instruments validly observed here suppress their AI
  // twins below (different observation types would otherwise record the same
  // source mention twice and inflate evidence and occurrences).
  const ruleObserved = new Set<string>();
  for (const hit of findRuleInstrumentHits(channel.channel_name, effTitles, effDesc, videoIds, origins, effectivePlaylists)) {
    // Persistence ordering mirrors the AI path: terminology evidence first,
    // extracted-term row only after a valid observation exists.
    const observationType = (hit.located.sourceKind === 'PLAYLIST_TITLE' || hit.located.sourceKind === 'PLAYLIST_DESCRIPTION')
      ? 'ENRICHMENT'
      : humanApproved ? 'HUMAN_APPROVED_CHANNEL' : hit.located.sourceKind;
    const ruleObservation = await observeTerminologyDetailed({ term: hit.instrument, country: channel.country, termType: 'INSTRUMENT', observationType, channelId: channel.channel_id, videoId: hit.located.videoId ?? undefined, humanApproved, language: languageContext?.language, locale: languageContext?.locale, communityFingerprint: channel.discord_invite || undefined, promotionEligible: false, evidence: { extractor: 'KNOWN_INSTRUMENT_V1', sourceType: hit.located.sourceKind, qualityVersion: 'native-v1', literal: true, sourceRef: { kind: hit.located.sourceKind, index: hit.located.sourceIndex, span: hit.located.span, videoId: hit.located.videoId ?? null, sourceHash: hit.located.sourceHash }, novel: false, knownAs: `instrument:${hit.instrument}`, generic: true, spamConfirmed: false, spamSignals: [] as string[], sourceSpamSignals: hit.sourceSpamSignals, translationRisk: null } });
    if (ruleObservation == null) continue;
    ruleObserved.add(normalizeTerm(hit.instrument));
    // Legacy-vocabulary bypass guard: lower-quality creators still contribute
    // canonical observations, but never an extracted_vocabulary row the
    // planner could serve without the v2 evidence gate.
    if (options?.persistLegacyTerm === false) continue;
    if (ruleObservation.observationInserted) {
      await saveExtractedTerm(channel.country, hit.instrument, 'instrument', channel.channel_id);
    } else {
      await defaultReconcileExtractedTerm(channel.country, hit.instrument, 'instrument', channel.channel_id);
    }
  }

  // 2. Deep Gemini Extraction if API Key is configured
  // Non-metadata inputs are already excluded above from every source path.
  // Below-quality creators may contribute observations, but their text must
  // not become discovery queries. The same flag also keeps query-only provider
  // responses from suppressing Gemini fallback for an unusable bucket.
  const extractedQueryDiscoveryEnabled = await loadExtractedQueryDiscoveryEnabled();
  const queryCandidatesEligible = extractedQueryDiscoveryEnabled
    && options?.promotionEligible !== false
    && options?.persistLegacyTerm !== false;
  // Literal sources are built before any provider attempt. Playlist titles and
  // descriptions are first-class context candidates, never separate shadow
  // inputs: they pass the same literal-span, quality and standalone gates.
  const literalSources = buildLiteralSources(channel.channel_name, effTitles, effDesc, videoIds, origins, effectivePlaylists);
  const extractedSources: ExtractedQuerySource[] = literalSources
    .filter(source => source.kind !== 'CHANNEL_NAME')
    .map(source => ({ kind: source.kind as ExtractedQuerySource['kind'], index: source.index, text: source.text, videoId: source.videoId ?? null }));
  // Accepted and rejected deterministic candidates share one ledger write so
  // the LCB can explain what the extractor discarded before any provider spend.
  const rejectedQueryCandidates = new Map<string, ExtractedQueryCandidate>();
  const collectRejection = (candidate: ExtractedQueryCandidate) => {
    if (!rejectedQueryCandidates.has(candidate.candidateKey)) {
      rejectedQueryCandidates.set(candidate.candidateKey, candidate);
    }
  };
  const persistCandidates = async (accepted: ExtractedQueryCandidate[]) => {
    if (!accepted.length && !rejectedQueryCandidates.size) return;
    await persistExtractedQueryCandidates([
      ...accepted.map(candidate => ({ ...candidate, sourceChannelId: channel.channel_id })),
      ...[...rejectedQueryCandidates.values()].map(candidate => ({ ...candidate, sourceChannelId: channel.channel_id })),
    ]);
    rejectedQueryCandidates.clear();
  };
  const deterministicQueryCandidates = queryCandidatesEligible
    ? deriveDeterministicQueryCandidates({
        sources: extractedSources,
        country: channel.country,
        language: languageContext?.language,
        maxCandidates: 30,
        onRejected: collectRejection,
      })
    : [];
  if (queryCandidatesEligible) await persistCandidates(deterministicQueryCandidates);
  // Groq runs on its own key configuration: only the Gemini fallback is
  // gated on the Gemini client.
  if (hasNativeExtractionText(channel.channel_name, effTitles, effDesc)) {
    // Provider failures (quota/busy/malformed model output) warn and skip AI
    // extraction. Persistence failures from admission below are NOT caught
    // here: they propagate to the caller for retry instead of being
    // misreported as Gemini errors or silently swallowed.
    let parsed: { terminology?: unknown; instruments?: unknown; phrases?: unknown; formats?: unknown; queries?: unknown } | undefined;
    let parsedSource: 'GROQ' | 'GEMINI' = 'GEMINI';
    const queryPromptSection = extractedQueryDiscoveryEnabled
      ? '- "queries": clean native-language discovery queries. Use 2-6 words. Split composite titles into useful independent candidates. Remove promotional suffixes, CTAs, clickbait, dates, episode labels, hashtags, emoji, metadata and incomplete fragments. Preserve the original language; do not translate. Only include phrases with genuine trading intent.'
      : '';
    const queryJsonField = extractedQueryDiscoveryEnabled
      ? ',\n  "queries": ["native search phrase"]'
      : '';
    const prompt = `Analyze this YouTube trading channel and recent video titles for country "${channel.country}".
Channel Name: "${channel.channel_name}"
Description: "${effDesc}"
Recent Titles:
${effTitles.map(t => `- ${t}`).join('\n')}
Playlist Titles:
${effectivePlaylists.map(p => `- ${p.name}`).join('\n')}
Playlist Descriptions:
${effectivePlaylists.filter(p => p.description).map(p => `- ${p.description}`).join('\n')}

Identify localized trading vocabulary used by traders in ${channel.country}. Each bucket has a strict trading meaning:
- "terminology": native market, method, execution or platform language used by traders (for example "analyse technique", "order flow", "scalping").
- "instruments": tradeable instruments, exchanges or contracts (for example "NQ Futures", "XAUUSD", "DAX").
- "phrases": multiword phrases with a genuine market/trading meaning (for example "live trading", "trade review", "risk management").
- "formats": trading-specific content formats only (for example "live trading", "trade review"), never generic packaging.
${queryPromptSection}
Quote every term EXACTLY as it appears in the texts above: do not paraphrase, translate, or invent terms.
Exclude calls to action (subscribe, like, comment, notification), channel boilerplate, episode/part/volume labels, emoji-only or symbol-only surfaces, hashtags, URLs, handles, and generic words such as "free", "video", "channel", "interview", "live" or "session" without a trading qualifier. Do not return "Subscribe and Like button", "Free Interviews", "Épisode 6", "🔴" or "#trading".
Return ONLY a valid JSON object with format:
{
  "terminology": ["term1", "term2"],
  "instruments": ["inst1"],
  "phrases": ["phrase1"],
  "formats": ["format1"]${queryJsonField}
}`;

    // Literal sources were built before any provider attempt; the novelty
    // baseline loads here so the success/failure boundary below can apply the
    // real admission checks. Pure/sync sources; baseline infra failures throw
    // here (fail fast, no provider spend) and the job retries.
    const baseline = await loadNoveltyBaseline(channel.country);
    const isAdmissible = (
      p: { terminology?: unknown; instruments?: unknown; phrases?: unknown; formats?: unknown; queries?: unknown } | undefined
    ): boolean =>
      isAdmissibleParsed(p, {
        sources: literalSources,
        baseline,
        language: languageContext?.language,
        country: channel.country,
        queryCandidatesEligible,
        ruleObserved,
      });
    // Daily AI extraction budget: one logical call per channel/metadata/day,
    // shared by the Groq primary and Gemini fallback. Rule evidence is already
    // persisted, so a skipped or exhausted budget degrades to rule-only
    // extraction instead of failing the job. Baseline load happens first so a
    // database outage never burns a call slot.
    let aiRun: { requestId: string; leaseToken: string; promptChars: number; attempts: number; responseChars: number } | null = null;
    // Last provider that actually received a request, for failure attribution.
    let attemptedProvider: 'GROQ' | 'GEMINI' | null = null;
    // Interrupted call replay: the parsed response is durable, so admission
    // runs again without another provider call or a second budget charge.
    let replayRun: { requestId: string; leaseToken: string; payload: Record<string, unknown>; provider: string | null; attempts: number } | null = null;
    // Every AI call is budgeted, including the legacy quality-gated path when
    // the CDL flags are off. The ledger is the only authorized provider-spend
    // path, so no caller can bypass the daily cap by disabling the new native
    // extraction gates. A skipped/exhausted budget still leaves rule evidence.
    const metadataHash = computeNativeVocabularyMetadataHash([
      channel.channel_name,
      effDesc,
      ...effTitles,
      ...effectivePlaylists.flatMap(playlist => [playlist.name, playlist.description || '']),
      languageContext?.language,
      languageContext?.locale,
    ]);
    const budgetDay = getYouTubeQuotaDay();
    const requestId = computeNativeVocabularyRequestId({ channelId: channel.channel_id, metadataHash, budgetDay });
    let reservation: Awaited<ReturnType<typeof reserveNativeVocabularyAiRun>> | null = null;
    try {
      reservation = await reserveNativeVocabularyAiRun({
        requestId,
        channelId: channel.channel_id,
        country: channel.country,
        metadataHash,
        budgetDay,
      });
    } catch (error) {
      // The rule evidence above is already durable. A ledger outage must not
      // abort creator ingestion: proceed rule-only with no provider call, so
      // no unbudgeted AI spend can occur. The job's next attempt retries the
      // ledger once it is available again.
      console.warn(
        `[Vocabulary Extraction] AI budget ledger unavailable for channel ${channel.channel_id}; rule-only extraction retained.`,
        error instanceof Error ? error.stack || error.message : error,
      );
    }
    if (reservation?.admitted) {
      if (!reservation.leaseToken) throw new Error('AI_RESERVATION_LEASE_TOKEN_MISSING');
      aiRun = { requestId, leaseToken: reservation.leaseToken, promptChars: prompt.length, attempts: 0, responseChars: 0 };
    } else if (reservation?.reason === 'REPLAY_RESPONSE' && reservation.replayPayload) {
      if (!reservation.leaseToken) throw new Error('AI_RESERVATION_LEASE_TOKEN_MISSING');
      replayRun = {
        requestId,
        leaseToken: reservation.leaseToken,
        payload: reservation.replayPayload,
        provider: reservation.provider || null,
        attempts: Math.max(1, reservation.attempts || 1),
      };
      parsed = replayRun.payload;
      parsedSource = replayRun.provider === 'GROQ' ? 'GROQ' : 'GEMINI';
      console.warn(
        `[Vocabulary Extraction] Replaying stored AI response for channel ${channel.channel_id}; no provider call is repeated.`
      );
    } else if (reservation) {
      console.warn(
        `[Vocabulary Extraction] AI budget skipped for channel ${channel.channel_id}: ${reservation.reason}. Rule-based evidence retained.`
      );
    }
    const finishAiRun = async (status: 'SUCCEEDED' | 'FAILED', provider: 'GROQ' | 'GEMINI' | null) => {
      if (!aiRun) return;
      if (aiRun.attempts === 0) {
        // Admitted but no provider request was made (no configured provider,
        // all routes deferred before a fetch, etc.). Release the unused slot
        // instead of charging prompt-based cost and consuming a daily call.
        await releaseNativeVocabularyAiRun({ requestId: aiRun.requestId, leaseToken: aiRun.leaseToken });
        return;
      }
      await completeNativeVocabularyAiRun({
        requestId: aiRun.requestId,
        leaseToken: aiRun.leaseToken,
        status,
        provider,
        attempts: aiRun.attempts,
        actualCostMicrounits: estimateNativeVocabularyActualCostMicrounits({
          attempts: Math.max(1, aiRun.attempts),
          promptChars: aiRun.promptChars,
          responseChars: aiRun.responseChars,
        }),
      });
    };
    const finishReplayRun = async (status: 'SUCCEEDED' | 'FAILED', provider: 'GROQ' | 'GEMINI' | null) => {
      if (!replayRun) return;
      await completeNativeVocabularyAiRun({
        requestId: replayRun.requestId,
        leaseToken: replayRun.leaseToken,
        status,
        provider,
        attempts: replayRun.attempts,
        actualCostMicrounits: estimateNativeVocabularyActualCostMicrounits({
          attempts: replayRun.attempts,
          promptChars: prompt.length,
          responseChars: JSON.stringify(replayRun.payload).length,
        }),
      });
    };
    // Groq primary: same prompt, same parser, same admission below. Any
    // Groq failure (no keys, deferral, 429, error) falls through to the
    // unchanged Gemini path; total failure keeps warn-and-skip.
    if (!replayRun && aiRun) {
      try {
        const { runGroqTextCompletion } = await import('./evidenceEngine/providers/GroqSemanticProvider');
        const groqText = await runGroqTextCompletion(
          { prompt },
          {
            // Actual requests, not logical calls: failover can hit several
            // routes and each attempt must be costed.
            onRequestAttempt: () => {
              attemptedProvider = 'GROQ';
              if (aiRun) aiRun.attempts += 1;
            },
            // Cost the raw output of every attempt, including content that
            // fails validation or is retried on another route.
            onResponseText: text => {
              if (aiRun) aiRun.responseChars += text.length;
            },
            validateContent: text => {
              let candidate: ReturnType<typeof parseNativeVocabularyResponse>;
              try {
                candidate = parseNativeVocabularyResponse(text);
              } catch {
                return false;
              }
              return isAdmissible(candidate);
            },
          }
        );
        // responseChars is accumulated by onResponseText so rejected and
        // retried provider responses are charged too. The returned text must
        // not be added again or successful calls would be double-counted.
        // Admissibility gate: provider output with no admissible candidate is
        // not a result — the Gemini fallback stays available instead of being
        // suppressed. Rule exclusion runs INSIDE the gate (not after it), so
        // instruments the rule pass already admitted cannot suppress fallback
        // on their own.
        const groqParsed = groqText ? parseNativeVocabularyResponse(groqText) : undefined;
        if (isAdmissible(groqParsed)) {
          parsed = groqParsed;
          parsedSource = 'GROQ';
        }
      } catch (e: any) {
        console.warn(`[Vocabulary Extraction] Groq attempt skipped for channel ${channel.channel_id}; trying Gemini fallback.`);
      }
      if (!parsed && geminiRoutes.length > 0) {
        try {
          const orgIds = [...new Set(geminiRoutes.map(route => geminiRouteOrg(route)))];
          // callGeminiSafe only retries transient non-quota 503s; re-resolve
          // blocked/cooling orgs on each attempt so a fresh lockout is honored.
          const response = await callGeminiSafe(async () => {
            const [coolingOrgs, blockedOrgs] = await Promise.all([
              orgIds.length > 1
                ? resolveCoolingGeminiOrgs(orgIds, orgId => getGeminiOrgSemanticCooldownExpiry(orgId))
                : Promise.resolve(new Set<string>()),
              resolveBlockedGeminiOrgs(geminiRoutes, 'vocabulary-extraction'),
            ]);
            return runGeminiRouteFailover(geminiRoutes, async route => {
              attemptedProvider = 'GEMINI';
              if (aiRun) aiRun.attempts += 1;
              const orgId = geminiRouteOrg(route);
              const isProbeEligible = blockedOrgs.get(orgId)?.probeEligible === true;
              try {
                return await withGeminiProbeLease(orgId, 'vocabulary-extraction', isProbeEligible, probe =>
                  executeProviderCall({
                    context: {
                      provider: 'gemini',
                      operation: 'vocabulary-extraction',
                      requestMetadata: {
                        geminiRoute: route.id,
                        geminiOrg: orgId,
                        ...(probe ? { capacityProbeOperation: probe.operation, capacityProbeLease: probe.leaseUntil } : {}),
                      },
                    },
                    timeoutMs: Number(process.env.GEMINI_PROVIDER_TIMEOUT_MS || '45000'),
                    enabled: process.env.PROVIDER_DEADLINES_ENABLED === 'true',
                    emit: appendProviderCallEvent,
                    call: (signal) => getGeminiClientForRoute(route).models.generateContent({
                      model: 'gemini-3.6-flash',
                      contents: prompt,
                      config: { abortSignal: signal },
                    }),
                  }),
                );
              } catch (error) {
                attachGeminiRouteErrorSidecar(error, route);
                if (aiRun && (error as { providerCapacityExhausted?: unknown })?.providerCapacityExhausted === true) {
                  aiRun.attempts = Math.max(0, aiRun.attempts - 1);
                }
                throw error;
              }
            }, {
              isOrgCooling: orgId => coolingOrgs.has(orgId),
              isOrgBlocked: orgId => {
                const block = blockedOrgs.get(orgId);
                return Boolean(block && !block.probeEligible);
              },
              blockedOrgInfo: orgId => {
                const block = blockedOrgs.get(orgId);
                return block ? { retryAt: block.resumeAt, reasonCode: block.reasonCode } : undefined;
              },
              rotationKey: channel.channel_id,
              maxAttempts: geminiRoutes.length,
            }).catch(async error => {
              await persistAllRoutesUnauthorized(error, geminiRoutes.filter(route => blockedOrgs.get(geminiRouteOrg(route))?.probeEligible !== false));
              throw error;
            });
          });

          const resText = response.text || '';
          if (aiRun) {
            aiRun.responseChars += resText.length;
          }
          const geminiParsed = parseNativeVocabularyResponse(resText);
          // Apply the same admissibility boundary as Groq. A query-only
          // response must not be recorded as a successful extraction while
          // extracted-query discovery is paused.
          if (isAdmissible(geminiParsed)) parsed = geminiParsed;
        } catch (e: any) {
          const msg = e?.message || String(e);
          const isQuota = msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota');
          const is503 = msg.includes('503') || msg.includes('high demand');
          if (isQuota) {
            console.warn(`[Vocabulary Extraction] Gemini API quota limit reached (429) for channel ${channel.channel_id}. Falling back to heuristic vocabulary extraction.`);
          } else if (is503) {
            console.warn(`[Vocabulary Extraction] Gemini API temporarily busy (503) for channel ${channel.channel_id}. Heuristic extraction retained.`);
          } else {
            console.warn(`[Vocabulary Extraction] Notice for channel ${channel.channel_id}:`, msg.length > 150 ? msg.slice(0, 150) + '...' : msg);
          }
        }
      }
      // A provider failure is terminal for this logical call. Success is only
      // recorded after admission persists the parsed terms; the payload is
      // stored first so a persistence retry replays instead of re-calling.
      if (!parsed) {
        await finishAiRun('FAILED', attemptedProvider);
      }
    }
    if (parsed) {
        // Literal, traceable admission (native-v1 pipeline) via the shared
        // admitNativeCandidates helper: classification (literal → spam →
        // fail-closed novelty), observe-first persistence, rejection stats.
        // Sources and baseline were built above for the admissibility gate
        // and are reused. Fail closed: a missing country row marks the
        // baseline unknown and every candidate is rejected as novelty-unknown
        // — a transient read error must never make a known term look novel.
        // Lookup infrastructure failures throw (via loadNoveltyBaseline) so
        // the job retries instead of silently discarding candidates.
        const humanObservation = humanApproved ? 'HUMAN_APPROVED_CHANNEL' as const : 'ENRICHMENT' as const;
        // Within-run dedupe against rule-admitted instruments (see above).
        const deduped = (values: unknown[] | undefined) => excludeRuleAdmittedInstruments(values, ruleObserved);
        // The reservation token fences this worker. If the lease was reclaimed
        // or another replay worker took ownership, do not persist this stale
        // worker's admission: the current owner will replay the durable
        // response. Rule evidence already persisted above is untouched.
        const reservationOwner = aiRun
          ? { requestId: aiRun.requestId, leaseToken: aiRun.leaseToken, attempts: aiRun.attempts }
          : replayRun
            ? { requestId: replayRun.requestId, leaseToken: replayRun.leaseToken, attempts: replayRun.attempts }
            : null;
        if (reservationOwner) {
          const ownsReservation = await recordNativeVocabularyAiResponse({
            requestId: reservationOwner.requestId,
            leaseToken: reservationOwner.leaseToken,
            responsePayload: parsed as Record<string, unknown>,
            attempts: reservationOwner.attempts,
            // Persist provenance with the response. A crash before completion
            // must replay the same provider instead of defaulting to Gemini.
            provider: parsedSource,
          });
          if (!ownsReservation) {
            console.warn(
              `[Vocabulary Extraction] AI reservation ownership lost for channel ${channel.channel_id}; skipping stale admission.`
            );
            return getExtractedVocabulary(channel.country);
          }
        }
        const llmQueryCandidates = queryCandidatesEligible
          ? assessLlmQueryCandidates({
              queries: Array.isArray(parsed.queries) ? parsed.queries : [],
              sources: extractedSources,
              country: channel.country,
              language: languageContext?.language,
              maxCandidates: 30,
              onRejected: collectRejection,
            })
          : [];
        if (queryCandidatesEligible) await persistCandidates(llmQueryCandidates);
        await admitNativeCandidates({
          channel,
          sources: literalSources,
          parsed: {
            terminology: deduped(Array.isArray(parsed.terminology) ? parsed.terminology : undefined),
            instruments: deduped(Array.isArray(parsed.instruments) ? parsed.instruments : undefined),
            phrases: deduped(Array.isArray(parsed.phrases) ? parsed.phrases : undefined),
            formats: deduped(Array.isArray(parsed.formats) ? parsed.formats : undefined),
            queries: deduped(Array.isArray(parsed.queries) ? parsed.queries : undefined),
          },
          baseline,
          language: languageContext?.language,
          locale: languageContext?.locale,
          humanApproved,
          humanObservation,
          extractor: parsedSource,
          promotionEligible: options?.promotionEligible,
          persistLegacyTerm: options?.persistLegacyTerm,
          queryRunId: options?.queryRunId,
          queryPageNumber: options?.queryPageNumber,
        });
        if (aiRun) await finishAiRun('SUCCEEDED', parsedSource);
        if (replayRun) await finishReplayRun('SUCCEEDED', parsedSource);
    }
  }

  // Enrich country vocabulary in memory/database with top extracted terms
  const newlyExtracted = await getExtractedVocabulary(channel.country);
  return newlyExtracted;
}

// ==========================================
// 3. HIERARCHICAL, COST-AWARE UCB QUERY SELECTOR
// ==========================================

export interface QuerySelectionResult {
  queryRecord: QueryRecord;
  selectionStrategy:
    | 'UCB_EXPLOITATION'
    | 'UCB_PORTFOLIO'
    | 'COLD_START_GENERATION'
    | 'NEIGHBORHOOD_TARGETED'
    | 'LIFECYCLE_NEVER_RUN'
    | 'LIFECYCLE_EXPLORING'
    | 'LIFECYCLE_REPROBE'
    | 'LIFECYCLE_MATURE_PRODUCTIVE';
  /** Lifecycle tier that produced this selection (lifecycle v2). */
  lifecycleTier?: LifecycleTier;
  /** Dormant reprobe: schedule DATE-only with this publishedAfter window. */
  reprobe?: { publishedAfter: string };
  reason: string;
  /** Scheduling must allocate a registry-backed quota-free provider. */
  quotaFreeRequired?: boolean;
  selector?: SelectorDecision;
  admission?: {
    hash: string;
    tier: string;
    compositionFamily: string;
    reasonCodes: string[];
  };
}

function primaryKey(value: string | undefined | null): string {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');
}

const emptyArmCounts = (): DecayedArmCounts => ({ confirmed: 0, quality: 0, quotaUnits: 0, runs: 0 });

/**
 * Selects the next query with the Q4 hierarchical, cost-aware UCB policy.
 *
 * Hard gates (lifecycle, cooldown, same-tick, admission) run before scoring.
 * The old UCB1 formula, the `Math.random()` exploration branch, the
 * least-executed-first ordering and the unscored generated fallback are
 * retired. A generated candidate is re-admitted and scored before execution;
 * if the pool is still empty the selector returns null with an explicit
 * NO_ELIGIBLE_QUERY decision.
 */
export async function selectNextQueryForCountry(
  country: string,
  options: {
    targetNeighborhoodDimensions?: DiscoveryNeighborhoodDimensions;
    /**
     * Persistent-scope promotion basis (see planDiverseQueries). Set when the
     * country was explicitly selected by the operator, so an anchor-less
     * supported country can bootstrap instead of staying dormant forever.
     */
    scopePromotionBasis?: 'PERSISTENT_SCOPE_SELECTION' | 'DIRECT_TARGET';
  } = {}
): Promise<{
  queryRecord: QueryRecord;
  selectionStrategy: QuerySelectionResult['selectionStrategy'];
  selector?: SelectorDecision;
  admission?: QuerySelectionResult['admission'];
  reason: string;
  quotaFreeRequired?: boolean;
  lifecycleTier?: LifecycleTier;
  reprobe?: { publishedAfter: string };
} | null> {
  const now = new Date();
  const nowIso = now.toISOString();
  const cooldownMinutes = Math.max(1, Number(await getAppSetting('query_intelligence_query_cooldown_minutes', process.env.QUERY_INTELLIGENCE_COOLDOWN_MINUTES || '360')) || 360);
  const maxPrimaryUses = Math.max(1, Number(await getAppSetting('query_intelligence_primary_term_max_uses', process.env.QUERY_INTELLIGENCE_PRIMARY_TERM_MAX_USES || '2')) || 2);
  // The retired UCB1 formula's explorationRatio is replaced by the bounded
  // portfolio ratio. Keeping the name visible documents the policy migration
  // for audit consumers while no random exploration remains in serving.
  const lifecycleEnabled = (await getAppSetting('query_lifecycle_v2_enabled', 'false')) === 'true';
  const rawProductiveSetting = String(await getAppSetting('query_lifecycle_productive_fresh_per_run', String(PRODUCTIVE_FRESH_PER_RUN_DEFAULT)) ?? '').trim();
  const rawProductiveFreshPerRun = rawProductiveSetting === '' ? NaN : Number(rawProductiveSetting);
  // Finite check, not ||: a configured 0 disables the cutoff (every covered
  // query tiers MATURE_PRODUCTIVE) and must not fall through to the default.
  const productiveFreshPerRun = Number.isFinite(rawProductiveFreshPerRun) ? Math.max(0, rawProductiveFreshPerRun) : PRODUCTIVE_FRESH_PER_RUN_DEFAULT;
  const configuredPortfolioRatio = boundedPortfolioRatio(await getAppSetting('query_intelligence_portfolio_ratio', process.env.QUERY_INTELLIGENCE_PORTFOLIO_RATIO || '0.15'));
  const portfolioRatio = portfolioBudget(1, configuredPortfolioRatio).ratio;
  const familyCap = Math.min(1, Math.max(0.1, Number(await getAppSetting('query_intelligence_family_share_cap', process.env.QUERY_INTELLIGENCE_FAMILY_SHARE_CAP || '0.45')) || 0.45));
  const sourceCap = Math.min(1, Math.max(0.1, Number(await getAppSetting('query_intelligence_source_share_cap', process.env.QUERY_INTELLIGENCE_SOURCE_SHARE_CAP || '0.60')) || 0.60));

  const extractedQueryDiscoveryEnabled = await loadExtractedQueryDiscoveryEnabled();
  const loadQueries = async (): Promise<QueryRecord[]> =>
    filterPausedExtractedQueryRows(await getQueriesByCountry(country), extractedQueryDiscoveryEnabled);
  const loadPool = async (queries: QueryRecord[]): Promise<SelectorPool> =>
    buildSelectorPool(country, queries, { now, cooldownMinutes, maxPrimaryUses, nowIso, portfolioRatio, familyCap, sourceCap, scopePromotionBasis: options.scopePromotionBasis, targetNeighborhoodDimensions: options.targetNeighborhoodDimensions, lifecycleEnabled });

  const replenishmentSettingKey = `query_intelligence_native_replenishment:${country}`;
  const lastReplenishmentAttempt = await getAppSetting(replenishmentSettingKey, '');
  let allQueries = await loadQueries();
  let pool = allQueries.length > 0 ? await loadPool(allQueries) : null;
  if (pool && shouldGenerateNativeQueries({
    active: pool.permanentlyEligibleCount,
    lastAttemptAt: lastReplenishmentAttempt,
    now,
  })) {
    // Record the attempt before generation so a failure or an empty result
    // also enters the cooldown instead of retrying on every selection.
    await setAppSetting(replenishmentSettingKey, nowIso).catch(() => undefined);
    try {
      const generated = await generateCandidateQueriesForCountry(country, 4, 'EXPLORATION', { scopePromotionBasis: options.scopePromotionBasis });
      if (generated.length > 0) {
        allQueries = await loadQueries();
        pool = await loadPool(allQueries);
      }
    } catch (error) {
      // Replenishment is optional; the already loaded inventory remains
      // usable and the persisted attempt suppresses an immediate retry.
      console.warn('[query-intelligence] native replenishment failed', {
        country,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (allQueries.length === 0) {
    const generated = await generateCandidateQueriesForCountry(country, 4, 'COLD_START', { scopePromotionBasis: options.scopePromotionBasis });
    const selected = generated[0];
    if (!selected) return null;
    // Generated rows are reloaded and re-admitted through the same pool; the
    // first generated candidate only proves that generation produced output.
    const pool = await loadPool(await loadQueries());
    if (!pool.decision.queryId) return null;
    const admitted = pool.queriesById.get(pool.decision.queryId);
    if (!admitted) return null;
    return buildSelectionResult(admitted, pool, 'COLD_START_GENERATION', `Cold start query initialization for ${country}: ${pool.decision.reason}`, pool.decision);
  }

  if (!pool) pool = await loadPool(allQueries);
  // An empty pool means every row is cooling down, saturated by a share cap,
  // or stale after admission revalidation. Never execute an unscored legacy
  // fallback: generate through the governed planner, then re-admit and score.
  if (pool.candidates.length === 0 || pool.decision.strategy === 'NO_ELIGIBLE_QUERY') {
    const generated = await generateCandidateQueriesForCountry(country, 4, 'EXPLORATION', { scopePromotionBasis: options.scopePromotionBasis });
    if (generated.length > 0) {
      allQueries = await loadQueries();
      pool = await loadPool(allQueries);
    }
  }

  // Frontier-targeted picks must preserve lifecycle reprobe semantics: an
  // expired-DORMANT coverage-complete row tiers REPROBE and must dispatch
  // as a labeled, windowed reprobe — never as an unwindowed targeted run
  // the evaluator would ignore.
  const buildTargetedResult = (
    record: QueryRecord,
    selPool: SelectorPool,
    candidate: SelectorCandidate | undefined,
    decision: SelectorDecision,
    baseReason: string,
  ) => {
    if (lifecycleEnabled) {
      const tier = tierForRecord(record, candidate, selPool.armCoverage.get(record.id) || [], productiveFreshPerRun, Date.now()).tier;
      if (tier === 'REPROBE') {
        const stripped = { ...decision, reasonCodes: decision.reasonCodes.filter(rc => rc !== 'QUOTA_FREE_EXPLORATION') };
        return buildSelectionResult(record, selPool, 'LIFECYCLE_REPROBE', `Lifecycle tier REPROBE for ${country} (frontier-targeted)`, stripped, { tier: 'REPROBE', reprobe: { publishedAfter: reprobePublishedAfterFor(record, Date.now()) } });
      }
    }
    return buildSelectionResult(record, selPool, 'NEIGHBORHOOD_TARGETED', baseReason, decision);
  };

  if (options.targetNeighborhoodDimensions) {
    const target = options.targetNeighborhoodDimensions;
    const targetKey = createNeighborhoodKey(target);
    const matches = pool.candidates.filter(candidate => {
      const query = pool.queriesById.get(candidate.queryId);
      if (!query) return false;
      const dimensions: DiscoveryNeighborhoodDimensions = {
        country: target.country || country,
        language: target.language,
        queryIntent: query.intent || target.queryIntent,
        primaryTermFamily: query.primary_term || query.query,
        retrievalLane: target.retrievalLane,
        searchOrdering: target.searchOrdering,
        instrumentOrTheme: target.instrumentOrTheme,
        sourceFamily: target.sourceFamily,
      };
      return createNeighborhoodKey(dimensions) === targetKey;
    });
    let targetedFailureCodes: string[] | null = null;
    if (matches.length > 0) {
      const targeted = selectHierarchicalUcb(matches, pool.context);
      const selected = targeted.queryId ? pool.queriesById.get(targeted.queryId) : null;
      if (selected) {
        const targetedCandidate = targeted.queryId ? matches.find(m => m.queryId === targeted.queryId) : undefined;
        return buildTargetedResult(selected, pool, targetedCandidate, targeted, `Frontier neighborhood canonical selection for target key "${targetKey}": ${targeted.reason}`);
      }
      targetedFailureCodes = targeted.reasonCodes;
      // Matches can exist while every candidate is cooling down, admission-
      // blocked or otherwise unselectable. Do not fall through to a generic
      // legacy query; try the governed generated/planned target fallback below.
    }
    // Generating another immature candidate cannot help if the targeted
    // subset is already fail-closed on exhausted portfolio capacity with no
    // free provider. Skip targeted generation, but do not return: a mature
    // candidate outside the targeted subset may still be selectable.
    if (!shouldSkipTargetedGeneration(targetedFailureCodes)) {
      try {
        const generated = await generateCandidateQueriesForCountry(country, 1, 'EXPLORATION', { scopePromotionBasis: options.scopePromotionBasis });
        const matchingGenerated = generated.find(query => {
          const dimensions: DiscoveryNeighborhoodDimensions = {
            country: target.country || country,
            language: target.language,
            queryIntent: query.intent || target.queryIntent,
            primaryTermFamily: query.primary_term || query.query,
            retrievalLane: target.retrievalLane,
            searchOrdering: target.searchOrdering,
            instrumentOrTheme: target.instrumentOrTheme,
            sourceFamily: target.sourceFamily,
          };
          return createNeighborhoodKey(dimensions) === targetKey;
        });
        if (matchingGenerated) {
          const refreshed = await loadPool(await loadQueries());
          const candidate = refreshed.candidates.find(item => item.queryId === matchingGenerated.id);
          if (candidate) {
            const decision = selectHierarchicalUcb([candidate], refreshed.context);
            if (decision.queryId) {
              return buildTargetedResult(matchingGenerated, refreshed, candidate, decision, `Generated candidate matching targeted frontier neighborhood key "${targetKey}": ${matchingGenerated.query}.`);
            }
          }
        }
        const plannedTarget = planFrontierTargetedQuery({ country, target });
        if (plannedTarget) {
          const existingPlanned = allQueries.find(query => normalizeQuery(query.query) === normalizeQuery(plannedTarget.query));
          if (existingPlanned) {
            // Never resurrect a rejected/proven row or rewrite an existing
            // candidate's metadata merely to satisfy a targeted fallback.
            return null;
          }
          const selected = await upsertQueryRecord({
            query: plannedTarget.query,
            country,
            collection: 'EXPERIMENTAL',
            intent: plannedTarget.intent,
            knowledgeTiers: plannedTarget.knowledgeTiers,
            generationMode: plannedTarget.generationMode,
            generationReason: plannedTarget.generationReason,
            discoveryObjective: plannedTarget.discoveryObjective,
            primaryTerm: plannedTarget.primaryTerm,
            generationMetadata: plannedTarget.metadata,
          });
          const refreshed = await loadPool(await loadQueries());
          const candidate = refreshed.candidates.find(item => item.queryId === selected.id);
          if (candidate) {
            const decision = selectHierarchicalUcb([candidate], refreshed.context);
            if (decision.queryId) {
              return buildTargetedResult(selected, refreshed, candidate, decision, `Constructed governed fallback for targeted frontier neighborhood key "${targetKey}".`);
            }
          }
        }
      } catch (error) {
        // Generation/planning failures must not suppress otherwise usable generic
        // candidates; fall through to the normal selector below.
        console.warn('[query-intelligence] targeted fallback failed', {
          country, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  if (pool.candidates.length === 0) return null;
  if (lifecycleEnabled) {
    const tiered = pickLifecycleCandidate(pool, productiveFreshPerRun);
    if (tiered) {
      const tierRecord = pool.queriesById.get(tiered.candidate.queryId);
      if (tierRecord) {
        const strategyByTier = LIFECYCLE_STRATEGY_BY_TIER;
        // Lifecycle picks never inherit QUOTA_FREE_REQUIRED from the legacy
        // UCB decision: reprobes must stay official DATE+window, and mature
        // productive picks schedule through normal lane routing. The legacy
        // selector's quota-free exploration proof does not transfer.
        // The decision must also be attributed to the tier-selected query,
        // not the global UCB winner: score the tier candidate alone; if it
        // is capped out of a single-candidate decision, carry an explicitly
        // scoreless decision (index null → no ucb_score stamped).
        const singleDecision = selectHierarchicalUcb([tiered.candidate], pool.context);
        const lifecycleDecision: SelectorDecision = singleDecision.queryId === tiered.candidate.queryId
          ? { ...singleDecision, reasonCodes: singleDecision.reasonCodes.filter(rc => rc !== 'QUOTA_FREE_EXPLORATION') }
          : {
            ...pool.decision,
            query: tiered.candidate.query,
            queryId: tiered.candidate.queryId,
            index: null,
            posterior: null,
            reasonCodes: pool.decision.reasonCodes.filter(rc => rc !== 'QUOTA_FREE_EXPLORATION'),
          };
        return buildSelectionResult(
          tierRecord,
          pool,
          strategyByTier[tiered.tier],
          `Lifecycle tier ${tiered.tier} for ${country}`,
          lifecycleDecision,
          { tier: tiered.tier, reprobe: tiered.reprobe },
        );
      }
    }
  }
  // Generic fallthrough must never select preserved frontier-only rows: they
  // were whitelisted into the pool only for exact frontier-target matches
  // above, and an untargeted pick would fail deterministically in dbCore.
  const genericCandidates = pool.candidates.filter(candidate => {
    const record = pool.queriesById.get(candidate.queryId);
    if (!record) return true;
    if (preservedRowBlocksNormalScheduling(record.generation_metadata)) return false;
    // REPROBE-state rows are awaiting sweep outcome evaluation; the generic
    // fallthrough must not dispatch them as normal runs either (same guard
    // as pickLifecycleCandidate). Gated on lifecycleEnabled: with v2 off the
    // legacy selector owns them (the evaluator is not running to clear them).
    if (lifecycleEnabled && record.lifecycle_state === 'REPROBE') return false;
    return true;
  });
  if (genericCandidates.length === 0) return null;
  const decision = selectHierarchicalUcb(genericCandidates, pool.context);
  if (!decision.queryId) return null;
  const selected = pool.queriesById.get(decision.queryId);
  if (!selected) return null;
  // Preserve lifecycle attribution on fallthrough picks: MATURE_WEAK keeps
  // its UCB strategy label (tagged only), while any other tier reaching
  // fallthrough (e.g. tier pick cap-relaxed differently than UCB) returns
  // as a properly labeled lifecycle selection — including the REPROBE-tier
  // DATE window and strategy label dispatch-time REPROBE marking keys on.
  // QUOTA_FREE_EXPLORATION is stripped for lifecycle-labeled results, as on
  // the tiered path (reprobes must stay official DATE+window).
  let fallthroughStrategy: QuerySelectionResult['selectionStrategy'] = decision.strategy === 'UCB_PORTFOLIO' ? 'UCB_PORTFOLIO' : 'UCB_EXPLOITATION';
  let fallthroughReason = decision.reason;
  let fallthroughDecision = decision;
  let weakLifecycle: { tier: LifecycleTier; reprobe?: { publishedAfter: string } } | undefined;
  if (lifecycleEnabled) {
    const selCandidate = pool.candidates.find(c => c.queryId === selected.id);
    const selTier = tierForRecord(selected, selCandidate, pool.armCoverage.get(selected.id) || [], productiveFreshPerRun, Date.now()).tier;
    if (selTier === 'MATURE_WEAK') {
      weakLifecycle = { tier: 'MATURE_WEAK' };
    } else {
      fallthroughStrategy = LIFECYCLE_STRATEGY_BY_TIER[selTier];
      fallthroughReason = `Lifecycle tier ${selTier} for ${country} (fallthrough)`;
      fallthroughDecision = {
        ...decision,
        reasonCodes: decision.reasonCodes.filter(rc => rc !== 'QUOTA_FREE_EXPLORATION'),
      };
      weakLifecycle = {
        tier: selTier,
        reprobe: selTier === 'REPROBE' ? { publishedAfter: reprobePublishedAfterFor(selected, Date.now()) } : undefined,
      };
    }
  }
  return buildSelectionResult(
    selected,
    pool,
    fallthroughStrategy,
    fallthroughReason,
    fallthroughDecision,
    weakLifecycle,
  );
}

interface SelectorPool {
  candidates: SelectorCandidate[];
  queriesById: Map<number, QueryRecord>;
  admissions: Map<number, QueryRecordAdmission>;
  context: SelectorContext;
  decision: SelectorDecision;
  /** Rows that pass admission + execution authority, regardless of cooldown. */
  permanentlyEligibleCount: number;
  /** Per-query arm evidence (lifecycle v2 coverage), keyed by query id. */
  armCoverage: Map<number, ArmEvidence[]>;
}

const LIFECYCLE_STRATEGY_BY_TIER = {
  NEVER_RUN: 'LIFECYCLE_NEVER_RUN',
  EXPLORING: 'LIFECYCLE_EXPLORING',
  REPROBE: 'LIFECYCLE_REPROBE',
  MATURE_PRODUCTIVE: 'LIFECYCLE_MATURE_PRODUCTIVE',
  MATURE_WEAK: 'UCB_PORTFOLIO',
} as const;

/** DATE-window start for a reprobe dispatch (shared by tier pick + fallthrough). */
function reprobePublishedAfterFor(record: QueryRecord, now: number, fallbackDays = 14): string {
  const base = record.last_executed || record.state_changed_at || new Date(now - fallbackDays * 86_400_000).toISOString();
  const baseMs = Date.parse(base);
  return new Date((Number.isFinite(baseMs) ? baseMs : now - fallbackDays * 86_400_000) - 2 * 86_400_000).toISOString();
}

/** Shape-aware planned arms for a record (shared by tier pick + fallthrough tagging). */
function plannedArmsForRecord(record: QueryRecord): Array<{ lane: string; ordering: string }> {
  return discoveryArmPlan(
    classifyQueryShape(record.query, record.primary_term || '', record.intent || ''),
    record.query,
  ).map(a => ({ lane: a.lane, ordering: a.ordering }));
}

/**
 * Fresh yield per run for tier classification. Primary signal is the
 * candidate's decayed selector counts (recent yield — old successes must
 * not keep a query MATURE_PRODUCTIVE after yield collapses); lifetime arm
 * sums are the fallback when the candidate carries no executed runs.
 */
function freshPerRunFor(candidate: SelectorCandidate | undefined, arms: ArmEvidence[]): number {
  if (candidate && candidate.counts.runs > 0) return candidate.counts.confirmed / candidate.counts.runs;
  const armRuns = arms.reduce((sum, a) => sum + a.runs, 0);
  const armFresh = arms.reduce((sum, a) => sum + (a.freshConfirmed || 0), 0);
  return armRuns > 0 ? armFresh / armRuns : 0;
}

/** Single tier-classification path shared by tier picks and MATURE_WEAK fallthrough tagging. */
function tierForRecord(
  record: QueryRecord,
  candidate: SelectorCandidate | undefined,
  arms: ArmEvidence[],
  productiveFreshPerRun: number,
  now: number,
): { tier: LifecycleTier; plannedArms: Array<{ lane: string; ordering: string }> } {
  const plannedArms = plannedArmsForRecord(record);
  const tier = classifyLifecycleTier({
    state: record.lifecycle_state,
    timesExecuted: Number(record.times_executed || 0),
    arms,
    decayedFreshPerRun: freshPerRunFor(candidate, arms),
    productiveFreshPerRun,
    dormancyExpired: record.next_eligible_at ? Date.parse(record.next_eligible_at) <= now : false,
    reprobeCount: Number(record.reprobe_count || 0),
    plannedArms,
  });
  return { tier, plannedArms };
}

/** Test seam: pure pool-in/pick-out (no DB) for tier/cap-relaxation tests. */
export function pickLifecycleCandidate(
  pool: SelectorPool,
  productiveFreshPerRun: number,
): { candidate: SelectorCandidate; tier: LifecycleTier; reprobe?: { publishedAfter: string } } | null {
  const now = Date.now();
  interface Enriched { candidate: SelectorCandidate; tier: LifecycleTier; deficit: number; record: QueryRecord }
  // Diversity share caps apply to lifecycle picks with the same semantics
  // as selectHierarchicalUcb: raw caps floored at 1/n (so a homogeneous
  // pool whose share exceeds the raw cap stays selectable), relaxed
  // entirely when the floored caps would empty the pool. A capped
  // family/source must not jump the queue via tier priority, but caps are
  // a diversity preference, never a permanent halt.
  const familyCount = new Set(pool.candidates.map(c => c.compositionFamily)).size;
  const sourceCount = new Set(pool.candidates.map(c => c.admission?.source || 'UNKNOWN')).size;
  const flooredFamilyCap = familyCount > 0 ? Math.max(pool.context.familyCap, 1 / familyCount) : pool.context.familyCap;
  const flooredSourceCap = sourceCount > 0 ? Math.max(pool.context.sourceCap, 1 / sourceCount) : pool.context.sourceCap;
  const baseEntries: Array<{ candidate: SelectorCandidate; record: QueryRecord; arms: ArmEvidence[] }> = [];
  for (const candidate of pool.candidates) {
    const record = pool.queriesById.get(candidate.queryId);
    if (!record) continue;
    // Preserved frontier-only rows may sit in the pool only via the exact
    // frontier-target whitelist; generic tier picks must never select them.
    if (preservedRowBlocksNormalScheduling(record.generation_metadata)) continue;
    // A query with a reprobe already in flight (or awaiting outcome
    // evaluation) must not be re-dispatched as a normal run.
    if (record.lifecycle_state === 'REPROBE') continue;
    baseEntries.push({ candidate, record, arms: pool.armCoverage.get(candidate.queryId) || [] });
  }
  const buildEnriched = (familyCapValue: number, sourceCapValue: number): Enriched[] => {
    const cappedContext = { ...pool.context, familyCap: familyCapValue, sourceCap: sourceCapValue };
    const out: Enriched[] = [];
    for (const { candidate, record, arms } of baseEntries) {
      if (capReason(candidate, cappedContext)) continue;
      const { tier, plannedArms } = tierForRecord(record, candidate, arms, productiveFreshPerRun, now);
      out.push({ candidate, tier, deficit: coverageDeficit(arms, ARM_MIN_RUNS, ARM_MIN_RESULTS, plannedArms), record });
    }
    return out;
  };
  // Staged relaxation mirroring selectHierarchicalUcb: floored caps, then
  // family-only, then source-only, then both — so an empty floored pool
  // does not bypass the diversity limit that one-sided relaxation preserves.
  let enriched = buildEnriched(flooredFamilyCap, flooredSourceCap);
  if (enriched.length === 0 && baseEntries.length > 0) enriched = buildEnriched(Number.POSITIVE_INFINITY, flooredSourceCap);
  if (enriched.length === 0 && baseEntries.length > 0) enriched = buildEnriched(flooredFamilyCap, Number.POSITIVE_INFINITY);
  if (enriched.length === 0 && baseEntries.length > 0) enriched = buildEnriched(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
  const neverRun = enriched.filter(e => e.tier === 'NEVER_RUN')
    .sort((a, b) => (Number(a.record.times_executed || 0) - Number(b.record.times_executed || 0)) || (a.candidate.queryId - b.candidate.queryId))[0];
  if (neverRun) return { candidate: neverRun.candidate, tier: 'NEVER_RUN' };
  // Long-overdue reprobes (expired >7d ago) jump ahead of generic exploring
  // so dormancy expiry cannot starve behind the exploration tier forever.
  const reprobeTier = enriched.filter(e => e.tier === 'REPROBE')
    .sort((a, b) => String(a.record.next_eligible_at || '').localeCompare(String(b.record.next_eligible_at || '')));
  const overdueReprobe = reprobeTier.find(e => e.record.next_eligible_at
    && now - Date.parse(e.record.next_eligible_at) > 7 * 86_400_000);
  if (overdueReprobe) {
    return { candidate: overdueReprobe.candidate, tier: 'REPROBE', reprobe: { publishedAfter: reprobePublishedAfterFor(overdueReprobe.record, now, 16) } };
  }
  // Deficit-first finishes exploration; the least-recently-executed
  // tiebreak rotates equal-deficit queries instead of a fixed queryId order.
  const exploring = enriched.filter(e => e.tier === 'EXPLORING')
    .sort((a, b) => (b.deficit - a.deficit)
      || ((Date.parse(a.record.last_executed || a.record.state_changed_at || '') || 0) - (Date.parse(b.record.last_executed || b.record.state_changed_at || '') || 0))
      || (b.candidate.counts.confirmed - a.candidate.counts.confirmed) || (a.candidate.queryId - b.candidate.queryId))[0];
  if (exploring) return { candidate: exploring.candidate, tier: 'EXPLORING' };
  const reprobe = reprobeTier[0];
  if (reprobe) {
    return { candidate: reprobe.candidate, tier: 'REPROBE', reprobe: { publishedAfter: reprobePublishedAfterFor(reprobe.record, now) } };
  }
  const productive = enriched.filter(e => e.tier === 'MATURE_PRODUCTIVE')
    .sort((a, b) => (b.candidate.counts.confirmed - a.candidate.counts.confirmed) || (a.candidate.queryId - b.candidate.queryId))[0];
  if (productive) return { candidate: productive.candidate, tier: 'MATURE_PRODUCTIVE' };
  return null;
}

function buildSelectorCandidate(
  record: QueryRecord,
  admissionInfo: QueryRecordAdmission | undefined,
  admission: QueryRecordAdmission['admission'] | undefined,
  counts: DecayedArmCounts,
): SelectorCandidate {
  const profile = getCountryMarketProfile(record.country);
  return {
    queryId: record.id,
    query: record.query,
    collection: record.collection,
    country: admission?.country || record.country,
    language: admission?.language || profile.languages[0] || 'en',
    market: admission?.market || profile.primaryMarket,
    compositionFamily: admission?.compositionFamily || 'family:UNKNOWN',
    tier: admission?.tier || 'SPECULATIVE',
    primaryTerm: record.primary_term || record.query,
    counts,
    timesExecuted: Number(record.times_executed || 0),
    admission,
    nextEligibleAt: (record as QueryRecord & { next_eligible_at?: string | null }).next_eligible_at,
    reservedUntil: (record as QueryRecord & { reserved_until?: string | null }).reserved_until,
  };
}

async function buildSelectorPool(
  country: string,
  queries: QueryRecord[],
  options: {
    now: Date;
    cooldownMinutes: number;
    maxPrimaryUses: number;
    nowIso: string;
    portfolioRatio: number;
    familyCap: number;
    sourceCap: number;
    scopePromotionBasis?: 'PERSISTENT_SCOPE_SELECTION' | 'DIRECT_TARGET';
    targetNeighborhoodDimensions?: DiscoveryNeighborhoodDimensions;
    lifecycleEnabled?: boolean;
  },
): Promise<SelectorPool> {
  const recentCutoff = options.now.getTime() - options.cooldownMinutes * 60_000;
  const primaryUsage = new Map<string, number>();
  for (const query of queries) {
    if (!query.primary_term || !query.last_executed) continue;
    if (Date.parse(query.last_executed) <= recentCutoff) continue;
    const key = primaryKey(query.primary_term);
    primaryUsage.set(key, (primaryUsage.get(key) || 0) + 1);
  }

  // The decayed sums are aggregated in SQL (one row per query, not per run):
  // selection is on the scheduler hot path and must not scale with 180 days of
  // run history. Zero-quota and provider-failed runs are excluded in the same
  // aggregate, matching the serving/dashboard reward definition.
  const [qualityCounts, spendRows, failureStates, inFlightPrimary, activeRunQueryIds] = await Promise.all([
    getQueryQualityDecayedCounts(country, undefined, DECAY_HALF_LIFE_DAYS),
    getQueryQuotaSpendRows(country),
    getQueryFailureStates(country),
    getInFlightPrimaryTermUsage(country, new Date(recentCutoff).toISOString()),
    getActiveQueryRunQueryIds(country),
  ]);
  const activeRunQueryIdSet = new Set(activeRunQueryIds);
  // A selection that has been scheduled but has not executed yet does not have
  // a `last_executed` timestamp. Count those in-flight uses too, otherwise a
  // primary term can be selected repeatedly before any run completes.
  for (const row of inFlightPrimary) {
    const key = primaryKey(row.primaryTerm);
    primaryUsage.set(key, (primaryUsage.get(key) || 0) + row.uses);
  }
  const countsById = new Map<number, DecayedArmCounts>(
    qualityCounts.map(row => [row.queryId, row.counts]),
  );
  for (const query of queries) {
    if (!countsById.has(query.id)) countsById.set(query.id, emptyArmCounts());
  }
  const prior = empiricalPrior([...countsById.values()], 0.05, 2);

  // Share accounting covers every query in the country's accounting window,
  // not only the survivors of cooldown/intent rotation. Otherwise a cooling
  // query's spend disappears and a sibling from the same family/source can
  // exceed the cap. Pending/reserved runs are included at their reserved
  // weight so committed quota cannot be bypassed before completion.
  const spendById = new Map<number, number>();
  for (const row of spendRows) {
    spendById.set(row.queryId, (spendById.get(row.queryId) || 0) + row.quotaUnits * decayWeight(row.ageDays, DECAY_HALF_LIFE_DAYS));
  }
  const failureByQuery = new Map(failureStates.map(state => [state.queryId, state]));
  // A persisted row can be a losing duplicate of an older row. Keep the
  // deterministic oldest row as the group's winner and omit higher-id
  // duplicates from its history; otherwise mutually duplicate rows suppress
  // each other and neither can ever be selected. Losing rows still see the
  // winner and remain rejected.
  const historyEntries = queries.map(query => {
    const aliasOf = query.generation_metadata?.aliasOf;
    return {
      id: query.id,
      query: query.query,
      country: query.country,
      ...(typeof aliasOf === 'string' ? { aliasOf } : {}),
    };
  });
  const historyEntryById = new Map(historyEntries.map(entry => [entry.id, entry]));
  const historyFor = (query: QueryRecord) => {
    const entry = historyEntryById.get(query.id) || { id: query.id, query: query.query, country: query.country };
    return selectionHistoryFor(entry, historyEntries);
  };

  const admissions = new Map<number, QueryRecordAdmission>();
  let permanentlyEligibleCount = 0;
  let eligible: QueryRecord[] = [];
  const terminologyQueryIds = queries
    .filter(query => query.generation_metadata && query.generation_metadata.terminologyId != null)
    .map(query => query.id);
  const terminologyStatuses = terminologyQueryIds.length
    ? await getQueryTerminologyCurrentStatuses(terminologyQueryIds)
    : new Map();
  const digestedById = new Map<number, QueryRecord>();
  const noveltyCooldownCutoff = options.now.getTime();
  for (const query of queries) {
    const admissionInfo = revalidateQueryRecordAdmission(query, { now: options.nowIso, history: historyFor(query) });
    admissions.set(query.id, admissionInfo);
    if (query.novelty_cooldown_until && Date.parse(query.novelty_cooldown_until) > noveltyCooldownCutoff) continue;
    // Preserved frontier-only lineage rows cannot schedule through the
    // normal selector (their lineage key is not materialized); selecting
    // them only burns scheduling attempts on a deterministic mismatch.
    // Exception: a frontier-targeted selection whose target key exactly
    // matches the stored key CAN execute them (frontier exact-key path),
    // so whitelist that one case instead of excluding the row everywhere.
    if (preservedRowBlocksNormalScheduling(query.generation_metadata)) {
      const frontierExactMatch = preservedRowFrontierExactMatch({
        generationMetadata: query.generation_metadata,
        query: query.query,
        primaryTerm: query.primary_term,
        intent: query.intent,
        country: query.country,
        target: (options as any).targetNeighborhoodDimensions as DiscoveryNeighborhoodDimensions | undefined,
      });
      if (!frontierExactMatch) continue;
    }
    if (query.lifecycle_state === 'RETIRED_EXHAUSTED') continue;
    // In-flight reprobes (state REPROBE) must not enter any pool path —
    // targeted frontier matching included; legit reprobe dispatch starts
    // from DORMANT via the tiered/fallthrough labeled paths.
    if (options.lifecycleEnabled && query.lifecycle_state === 'REPROBE') continue;
    if (!admissionInfo.eligible) continue;
    if (admissionInfo.admission.tier === 'SPECULATIVE') continue;
    // The execution authority is the last gate before quota spend. Applying it
    // here as well keeps the selector from repeatedly choosing a stale/legacy
    // row that the scheduler would immediately quarantine, which would starve
    // otherwise eligible queries. Scope-promoted rows are checked against the
    // same promotion basis the scheduler will use.
    const authority = evaluateAutonomousQueryAuthority(query, {
      scopePromotionActive: options.scopePromotionBasis != null,
    });
    if (!authority.eligible) continue;
    permanentlyEligibleCount += 1;
    if (query.generation_metadata && query.generation_metadata.terminologyId != null) {
      const status = terminologyStatuses.get(query.id);
      const disposition = resolveSavedTerminologyDisposition(status, true);
      if (disposition === 'DIGEST') {
        // The query itself is currently valid; only its attribution is stale.
        // Preserve the discovery surface, strip the dead terminology linkage,
        // and persist the decision so completion accounting reloads the same
        // digested metadata instead of re-crediting the demoted term.
        const digestedMetadata = digestQueryTerminologyMetadata(
          query.generation_metadata,
          status,
          options.nowIso,
        );
        const expectedTermId = String(query.generation_metadata.terminologyId);
        await persistQueryTerminologyDigest(query.id, expectedTermId, digestedMetadata).catch(error => {
          console.warn('[query-intelligence] failed to persist terminology digest', {
            queryId: query.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        digestedById.set(query.id, {
          ...query,
          generation_metadata: digestedMetadata,
        });
      }
    }
    const failure = failureByQuery.get(query.id);
    const selectable = isQuerySelectable({
      record: query,
      now: options.nowIso,
      cooldownMinutes: options.cooldownMinutes,
      admission: admissionInfo.admission,
      primaryTermUses: primaryUsage.get(primaryKey(query.primary_term)) || 0,
      maxPrimaryUses: options.maxPrimaryUses,
      consecutiveFailures: failure?.consecutiveFailures,
      backoffUntil: failure?.backoffUntil,
      activeRunCount: activeRunQueryIdSet.has(query.id) ? 1 : 0,
    });
    if (!selectable.selectable) continue;
    eligible.push(digestedById.get(query.id) || query);
  }

  // Preserve the deterministic intent rotation as a diversity filter, never
  // as a score bonus.
  eligible = rotateAwayFromMostRecentIntent(eligible, queries);

  const familyQuota = new Map<string, number>();
  const sourceQuota = new Map<string, number>();
  const hierarchyCandidates: SelectorCandidate[] = [];
  const candidates: SelectorCandidate[] = [];
  let totalQuota = 0;
  for (const query of queries) {
    const admissionInfo = admissions.get(query.id);
    const counts = countsById.get(query.id) || emptyArmCounts();
    const spend = spendById.get(query.id) ?? counts.quotaUnits;
    totalQuota += spend;
    const admission = admissionInfo?.admission;
    const family = admission?.compositionFamily
      || (typeof query.generation_metadata?.compositionFamily === 'string' ? query.generation_metadata.compositionFamily : 'family:UNKNOWN');
    familyQuota.set(family, (familyQuota.get(family) || 0) + spend);
    const source = admission?.source || 'UNKNOWN';
    sourceQuota.set(source, (sourceQuota.get(source) || 0) + spend);
    // Hierarchy history covers every query in the accounting window, not only
    // the executable survivors. A cooling-down or share-capped sibling still
    // informs its family/country/market/language prior for the next surface.
    hierarchyCandidates.push(buildSelectorCandidate(query, admissionInfo, admission, counts));
  }
  for (const query of eligible) {
    const admissionInfo = admissions.get(query.id);
    const counts = countsById.get(query.id) || emptyArmCounts();
    const candidate = buildSelectorCandidate(query, admissionInfo, admissionInfo?.admission, counts);
    candidates.push(candidate);
  }
  // Shares are measured against the larger of observed spend and one day of
  // quota. Comparing only against query history would make a homogeneous pool
  // 100% of its own family/source and cap every candidate forever, even when
  // the family has spent a tiny fraction of the day.
  const [budget, quotaFreeProviderAvailable] = await Promise.all([
    getQueryPortfolioBudgetState(),
    // Provider-registry capability, read from the same ACTIVE rows the
    // scheduler allocates from. It only opens the selector's quota-free
    // exploration branch; the scheduler still enforces the official portfolio
    // floor per run.
    isQuotaFreeProviderAvailable(),
  ]);
  const shareBase = Math.max(1, totalQuota, budget.dailyQuotaUnits);
  const share = (rows: Map<string, number>, key: string): number => (rows.get(key) || 0) / shareBase;
  const familyShare = Object.fromEntries([...familyQuota.keys()].map(key => [key, share(familyQuota, key)]));
  const sourceShare = Object.fromEntries([...sourceQuota.keys()].map(key => [key, share(sourceQuota, key)]));
  const hierarchy = buildHierarchy(hierarchyCandidates);
  const coverageCells = [...new Set(candidates.map(coverageCellFor))];
  const coveredCells = [...new Set(candidates.filter(candidate => candidate.counts.runs > 0).map(coverageCellFor))];
  const context: SelectorContext = {
    country,
    now: options.nowIso,
    c: SELECTOR_C,
    maxIndex: MAX_SELECTION_INDEX,
    minSample: MIN_SELECTION_SAMPLE,
    portfolioRatio: options.portfolioRatio,
    totalDailyQuotaUnits: budget.dailyQuotaUnits,
    portfolioUnitsUsed: budget.portfolioUnitsUsed,
    quotaFreeProviderAvailable,
    familyShare,
    familyCap: options.familyCap,
    queryCap: 1,
    // Selection is invoked per country. The 16-country scheduler owns global
    // country rotation, so a per-call country share would always be 1.0 and
    // would block every candidate.
    countryShare: {},
    countryCap: 1,
    sourceShare,
    sourceCap: options.sourceCap,
    prior,
    halfLifeDays: DECAY_HALF_LIFE_DAYS,
    hierarchy,
    coverageCells,
    coveredCells,
  };
  const queriesById = new Map(queries.map(query => [query.id, digestedById.get(query.id) || query]));
  const armCoverage = new Map<number, ArmEvidence[]>();
  if (options.lifecycleEnabled && queries.length) {
    const armRows = await getDb().then(db => db.query(
      `SELECT query_id, retrieval_lane, search_ordering, completed_runs, results_explored, fresh_confirmed
         FROM query_discovery_arms WHERE query_id = ANY($1::int[])`,
      [queries.map(q => q.id)],
    )).catch(error => {
      console.warn('[Lifecycle] arm-coverage load failed; candidates degrade to EXPLORING tier:', error instanceof Error ? error.message : String(error));
      return { rows: [] as any[] };
    });
    for (const row of armRows.rows || []) {
      const qid = Number((row as any).query_id);
      const list = armCoverage.get(qid) || [];
      list.push({
        lane: String((row as any).retrieval_lane),
        ordering: String((row as any).search_ordering),
        runs: Number((row as any).completed_runs || 0),
        results: Number((row as any).results_explored || 0),
        freshConfirmed: Number((row as any).fresh_confirmed || 0),
      });
      armCoverage.set(qid, list);
    }
  }
  return {
    candidates,
    queriesById,
    admissions,
    context,
    permanentlyEligibleCount,
    armCoverage,
    decision: selectHierarchicalUcb(candidates, context),
  };
}

function buildSelectionResult(
  selected: QueryRecord,
  pool: SelectorPool,
  strategy: QuerySelectionResult['selectionStrategy'],
  reason: string,
  decision?: SelectorDecision,
  lifecycle?: { tier: LifecycleTier; reprobe?: { publishedAfter: string } },
): QuerySelectionResult | null {
  const admissionInfo = pool.admissions.get(selected.id);
  // An explicitly scoreless decision (index null, e.g. capped lifecycle
  // picks) must not inherit the pool winner's score.
  const ucb = decision ? decision.index : pool.decision.index;
  if (ucb != null) selected = { ...selected, ucb_score: Number(ucb.toFixed(4)) };
  if (!selected) return null;
  // Execution revalidates the persisted admission without this selector's
  // country history. Return the history-adjusted admission so the scheduled
  // run does not quarantine a winner the selector just proved eligible.
  if (admissionInfo) {
    selected = {
      ...selected,
      generation_metadata: withQueryAdmission(selected.generation_metadata, admissionInfo.admission),
    };
  }
  const selector = decision ?? pool.decision;
  // The portfolio budget read matches persisted selection_reason by this
  // marker. Targeted/fallback shapes keep their own strategy label but still
  // spend reserved portfolio units when the selector chose a portfolio arm;
  // preserve the marker so the daily cap accounts for that spend.
  // Lifecycle tiers deliberately do NOT carry the legacy 'Bounded portfolio: '
  // marker: that marker feeds the 15% portfolio-floor cap in scheduling, which
  // would reject lifecycle exploration picks wholesale once spent (and block
  // reprobes, which must never be portfolio-capped). Lifecycle scheduling is
  // governed by the daily quota tracker + tier priority, not the legacy floor.
  const portfolioMarker = !lifecycle && selector.strategy === 'UCB_PORTFOLIO' && strategy !== 'UCB_PORTFOLIO'
    ? 'Bounded portfolio: '
    : '';
  return { queryRecord: selected,
    selectionStrategy: strategy,
    lifecycleTier: lifecycle?.tier,
    reprobe: lifecycle?.reprobe,
    reason: `${portfolioMarker}${reason}`,
    quotaFreeRequired: selector.reasonCodes.includes('QUOTA_FREE_EXPLORATION'),
    selector,
    admission: admissionInfo ? {
      hash: admissionInfo.admission.candidateHash,
      tier: admissionInfo.admission.tier,
      compositionFamily: admissionInfo.admission.compositionFamily,
      reasonCodes: admissionInfo.reasonCodes,
    } : undefined,
  };
}

// ==========================================
// 4. CANDIDATE QUERY GENERATOR
// ==========================================

/**
 * Whether an accepted ledger row can be offered to the planner. Ineligible
 * rows are rotated without consuming the bounded extracted-query offer.
 */
export function isOfferableExtractedCandidate(
  candidate: {
    candidateText: string;
    language: string;
    sourceTitle?: string | null;
    sourceKind?: string | null;
    duplicateSources?: Array<{ title?: string | null }>;
  },
  country: string,
): boolean {
  if (isForbiddenProseQuery(candidate.candidateText)) return false;
  const admission = assessExtractedQueryAdmission({
    candidateText: candidate.candidateText,
    sourceTitle: candidate.sourceTitle || '',
    sourceTitles: (candidate.duplicateSources || []).map(source => source?.title || null),
    sourceKind: candidate.sourceKind || '',
  });
  if (!admission.eligible) return false;
  return isExtractedStandaloneQuery({
    term: candidate.candidateText,
    country,
    language: candidate.language,
  });
}

/** Generates auditable, compact candidates led by retrieval atoms and proven terminology. */
export async function generateCandidateQueriesForCountry(
  country: string,
  count = 3,
  mode: 'EXPLORATION' | 'EXPLOITATION' | 'COLD_START' = 'EXPLORATION',
  options: { scopePromotionBasis?: 'PERSISTENT_SCOPE_SELECTION' | 'DIRECT_TARGET' } = {}
): Promise<QueryRecord[]> {
  await assertCountryAllowed(country, 'query_generation');
  const extractedQueryDiscoveryEnabled = await loadExtractedQueryDiscoveryEnabled();
  if (extractedQueryDiscoveryEnabled) {
    await reconcileExtractedQueryCandidates(country).catch(error => {
      console.warn('[Extracted Query] reconciliation failed', error instanceof Error ? error.message : String(error));
    });
  }
  const [vocabs, extractedTerms, existingQueries, provenTerminology, organicCandidates, standaloneExtractedCandidates] = await Promise.all([
    getCountryVocabularies(),
    getExtractedVocabulary(country),
    getQueriesByCountry(country),
    getPlannerTerminology(country),
    getPublishedOrganicQueryCandidates(country),
    extractedQueryDiscoveryEnabled
      ? getStandaloneExtractedQueryCandidates(country)
      : Promise.resolve([])
  ]);
  // Reconcile ledger rows against existing query text before planning. A
  // transient link failure then self-heals instead of stranding outcomes, and
  // blocked text never occupies the extracted serving window. Rows offered to
  // the planner rotate on a short cooldown even if a gate rejects them.
  const existingQueryLinks = new Map(
    existingQueries
      .filter(query => query.collection !== 'REJECTED')
      .map(query => [normalizeQuery(query.query), query.id] as const),
  );
  const linkCandidate = async (candidateId: number, queryId: number): Promise<void> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await linkExtractedQueryCandidate(candidateId, queryId);
        return;
      } catch (error) {
        if (attempt === 1) {
          // Reconciliation on the next generation will retry the link.
          console.warn('[Extracted Query] failed to link candidate', {
            candidateId, queryId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  };
  const eligibleExtractedCandidates = [];
  const ineligibleExtractedCandidates = [];
  for (const candidate of standaloneExtractedCandidates) {
    const existingId = existingQueryLinks.get(normalizeQuery(candidate.candidateText));
    if (existingId) {
      await linkCandidate(candidate.id, existingId);
      continue;
    }
    const eligible = isOfferableExtractedCandidate(candidate, country);
    (eligible ? eligibleExtractedCandidates : ineligibleExtractedCandidates).push(candidate);
  }
  // Ineligible rows rotate out without consuming the 40% offer. Otherwise a
  // run of permanently invalid high-confidence rows would starve fresh
  // candidates one cooldown cycle at a time.
  if (ineligibleExtractedCandidates.length) {
    await markExtractedQueryCandidatesAttempted(ineligibleExtractedCandidates.map(candidate => candidate.id)).catch(error => {
      console.warn('[Extracted Query] failed to rotate ineligible candidates', error instanceof Error ? error.message : String(error));
    });
  }
  // Offer only the bounded eligible slice. Attempts are recorded after
  // planning, so a candidate discarded solely by the actual-batch cap stays
  // available for the next batch instead of waiting out a cooldown.
  const extractedOffer = eligibleExtractedCandidates.slice(0, Math.max(0, Math.floor(count * 0.4)));
  const countryVocab = vocabs.find(v => v.country.toLowerCase() === country.toLowerCase());
  // Free signals are candidate vocabulary only. Read stored signals when the
  // flag is on; on a cold country, refresh once (provider failure falls back
  // to terminology + seeds and never fails the cycle).
  const cdlEnabled = await getAppSetting('country_discovery_loop_enabled', 'true') === 'true';
  const freeSignalsEnabled = cdlEnabled
    && await getAppSetting('free_query_signals_enabled', 'true') === 'true';
  let freeSignalCandidates: FreeSignalQueryCandidate[] = [];
  if (freeSignalsEnabled) {
    let signals = await getStoredFreeQuerySignals(country, { freshOnly: true }).catch(() => []);
    if (!signals.length) {
      await refreshFreeQuerySignalsForCountry(country, { timeoutMs: 2500 }).catch(() => undefined);
      signals = await getStoredFreeQuerySignals(country, { freshOnly: true }).catch(() => []);
    }
    freeSignalCandidates = freeSignalToQueryCandidates(signals);
  }
  // Optional paid demand remains default-off and is only read when the paid
  // adapter is explicitly enabled. Failure falls back to free signals/seeds.
  const demandSignalsEnabled = await getAppSetting('query_demand_signals_enabled', 'false') === 'true';
  const demandSignalCandidates: DemandSignalQueryCandidate[] = demandSignalsEnabled
    ? (await getQueryDemandSignals(country, true).catch(() => [])).map(signal => ({
        surface: signal.surface,
        language: signal.language,
        demandScore: signal.demandScore,
        sourceIds: [signal.providerSignalId || `${signal.provider}:${signal.normalizedSurface}`],
      }))
    : [];
  const capDeferredExtractedIds = new Set<number>();
  const planned = planDiverseQueries({
    country,
    count,
    countryVocabulary: countryVocab,
    learnedVocabulary: extractedTerms,
    existingQueries,
    provenTerminology,
    organicCandidates,
    freeSignalCandidates,
    demandSignalCandidates,
    standaloneExtractedCandidates: extractedOffer.map(candidate => ({
      id: candidate.id,
      candidateText: candidate.candidateText,
      language: candidate.language,
      intent: candidate.intent,
      confidence: candidate.confidence,
      sourceTitle: candidate.sourceTitle,
    })),
    mode,
    scopePromotionBasis: options.scopePromotionBasis,
    onExtractedCapDeferred: ids => ids.forEach(id => capDeferredExtractedIds.add(id)),
  });
  const plannedExtractedCandidateIds = new Set(planned
    .map(item => Number((item.metadata as any)?.extractedCandidateId || 0))
    .filter(id => Number.isSafeInteger(id) && id > 0));
  const offeredExtractedIds = new Set(extractedOffer.map(candidate => candidate.id));
  // Rotate planner-blocked or failed offers, but leave cap-deferred candidates
  // available for the next batch.
  const rotateExtractedIds = [...offeredExtractedIds]
    .filter(id => !plannedExtractedCandidateIds.has(id) && !capDeferredExtractedIds.has(id));
  if (capDeferredExtractedIds.size) {
    await markExtractedQueryCandidatesCapDeferred([...capDeferredExtractedIds]).catch(error => {
      console.warn('[Extracted Query] failed to record cap deferral', error instanceof Error ? error.message : String(error));
    });
  }
  const attemptedExtractedIds = [...new Set([...plannedExtractedCandidateIds, ...rotateExtractedIds])];
  if (attemptedExtractedIds.length) {
    await markExtractedQueryCandidatesAttempted(attemptedExtractedIds).catch(error => {
      console.warn('[Extracted Query] failed to record planner attempt', error instanceof Error ? error.message : String(error));
    });
  }
  const newQueries: QueryRecord[] = [];
  // One country history read for the batch. Without this every planned
  // candidate rescans every same-country row to rebuild duplicate history.
  const history = existingQueries.map(query => {
    const aliasOf = query.generation_metadata?.aliasOf;
    return {
      query: query.query,
      country: query.country,
      ...(typeof aliasOf === 'string' ? { aliasOf } : {}),
    };
  });
  for (const candidate of planned) {
    const record = await upsertQueryRecord({
      query: candidate.query,
      country,
      collection: 'EXPERIMENTAL',
      intent: candidate.intent,
      knowledgeTiers: candidate.knowledgeTiers,
      generationMode: candidate.generationMode,
      generationReason: candidate.generationReason,
      discoveryObjective: candidate.discoveryObjective,
      primaryTerm: candidate.primaryTerm,
      generationMetadata: candidate.metadata
    }, { history });
    const extractedCandidateId = Number((candidate.metadata as any)?.extractedCandidateId || 0);
    if (Number.isSafeInteger(extractedCandidateId) && extractedCandidateId > 0) {
      await linkCandidate(extractedCandidateId, record.id);
    }
    const aliasOf = candidate.metadata?.aliasOf;
    history.push({
      query: record.query,
      country: record.country,
      ...(typeof aliasOf === 'string' ? { aliasOf } : {}),
    });
    newQueries.push(record);
  }
  return newQueries;
}

/** Typed rejection outcomes for the immutable Phase 8 -> Query Intelligence boundary. */
export type QueryIntelligenceAuthorizationCode =
  | 'COUNTRY_EXCLUDED'
  | 'PROPOSAL_FAMILY_UNSUPPORTED'
  | 'TARGET_NEIGHBORHOOD_MISMATCH'
  | 'NATIVE_TERM_MISSING'
  | 'EVIDENCE_CHECKSUM_MISSING'
  | 'QUERY_SPECIFICITY_REJECTED'
  | 'RETRIEVAL_ANCHOR_UNAVAILABLE'
  | 'CONSTRUCTED_QUERY_MISSING_NATIVE_TERM'
  | 'QUERY_ADMISSION_REJECTED'
  | 'QUERY_HOLD_ACTIVE'
  | 'EXISTING_QUERY_PROTECTED'
  | 'SCOPE_PROMOTION_STALE'
  | 'EXISTING_QUERY_LINEAGE_UNRUNNABLE';

export type QueryIntelligenceAuthorizationOutcome =
  | { status: 'AUTHORIZED'; code: 'AUTHORIZED'; queryRecord: QueryRecord }
  | { status: 'REJECTED'; code: QueryIntelligenceAuthorizationCode; queryRecord: null }
  | { status: 'DEFERRED'; code: 'EXISTING_QUERY_LINEAGE_UNRUNNABLE'; queryRecord: null }
  | { status: 'SYSTEM_ERROR'; code: 'AUTHORIZATION_SYSTEM_ERROR'; errorClass: string; queryRecord: null };

type CountryNativeAuthorizationInput = {
  country: string;
  decisionId: string;
  proposalId: string;
  targetNeighborhoodDimensions: DiscoveryNeighborhoodDimensions;
  proposalEvidenceSnapshot: Record<string, any>;
  scopePromotionBasis?: 'PERSISTENT_SCOPE_SELECTION' | 'DIRECT_TARGET';
  /** True when an admitted generated proposal is being made a normal library candidate. */
  materialized?: boolean;
  /** Materialization must never overwrite an existing library row. */
  preserveExistingLibraryRow?: boolean;
};

export type QueryIntelligenceAuthorizationInputResult =
  | { status: 'VALID'; nativeTerm: string; evidence: Record<string, any>; targetKey: string }
  | { status: 'REJECTED'; code: Exclude<QueryIntelligenceAuthorizationCode, 'COUNTRY_EXCLUDED' | 'RETRIEVAL_ANCHOR_UNAVAILABLE' | 'CONSTRUCTED_QUERY_MISSING_NATIVE_TERM'> };

/** Pure, database-free classification of the immutable proposal/evidence input. */
export function classifyCountryNativeAuthorizationInput(args: CountryNativeAuthorizationInput): QueryIntelligenceAuthorizationInputResult {
  const snapshot = args.proposalEvidenceSnapshot;
  if (!['COUNTRY_NATIVE', 'EXTERNAL_OSINT', 'CREATOR_DERIVED'].includes(snapshot?.proposalFamily)) {
    return { status: 'REJECTED', code: 'PROPOSAL_FAMILY_UNSUPPORTED' };
  }
  const targetKey = createNeighborhoodKey(args.targetNeighborhoodDimensions);
  if (snapshot.targetNeighborhoodKey !== targetKey ||
      createNeighborhoodKey(snapshot.targetDimensions as DiscoveryNeighborhoodDimensions) !== snapshot.targetNeighborhoodKey) {
    return { status: 'REJECTED', code: 'TARGET_NEIGHBORHOOD_MISMATCH' };
  }
  const evidence = snapshot.supportingEvidence || {};
  const nativeTerm = typeof evidence.nativeTerm === 'string' ? evidence.nativeTerm.trim()
    : typeof evidence.canonicalConcept === 'string' ? evidence.canonicalConcept.trim() : '';
  if (!nativeTerm) return { status: 'REJECTED', code: 'NATIVE_TERM_MISSING' };
  if (!evidence.evidenceChecksum) return { status: 'REJECTED', code: 'EVIDENCE_CHECKSUM_MISSING' };
  const normalizedNativeTerm = nativeTerm.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const nativeTokenCount = normalizedNativeTerm.split(/\s+/).length;
  const generatedProvenance = evidence.generationProvenance && typeof evidence.generationProvenance === 'object'
    ? evidence.generationProvenance as Record<string, unknown>
    : null;
  const generatedNative = String(evidence.sourceProvenanceFamily || '').toUpperCase() === 'LLM_NATIVE_QUERY'
    || String(evidence.sourceProvenanceFamily || '').toUpperCase() === 'YOUTUBE_AUTOCOMPLETE'
    || generatedProvenance?.source === 'LLM'
    || generatedProvenance?.source === 'AUTOCOMPLETE';
  // Reviewed native phrases are the only bounded exception to the three-token
  // specificity cap; arbitrary long proposals still fail closed. Generated
  // native surfaces are a second bounded exception, but only after the same
  // searchability and language checks used by the planner.
  if (nativeTokenCount > 3) {
    const declaredLanguage = normalizeLanguageCode(String(evidence.language || evidence.locale || ''));
    const supportedLanguages = countrySearchLanguageCandidates(args.country);
    if (generatedNative && nativeTokenCount <= 6) {
      const gate = isSearchableTradingTerm({
        term: normalizedNativeTerm,
        termType: 'PHRASE',
        country: args.country,
        language: declaredLanguage || supportedLanguages[0],
        maxTokens: 6,
        requireTradingSemantics: false,
      });
      if (!gate.eligible || (declaredLanguage && !supportedLanguages.includes(declaredLanguage))) {
        return { status: 'REJECTED', code: 'QUERY_SPECIFICITY_REJECTED' };
      }
      return { status: 'VALID', nativeTerm, evidence, targetKey };
    }
    const phraseLanguages = reviewedNativePhraseLanguages(normalizedNativeTerm);
    if (!phraseLanguages.length) {
      return { status: 'REJECTED', code: 'QUERY_SPECIFICITY_REJECTED' };
    }
    // The phrase's language must be compatible with the target country, and
    // with any explicit language evidence. This stops an Italian phrase from
    // being authorized as a Japanese native query.
    const languageCompatible = declaredLanguage
      ? supportedLanguages.includes(declaredLanguage) && phraseLanguages.includes(declaredLanguage)
      : phraseLanguages.some(language => supportedLanguages.includes(language));
    if (!languageCompatible) {
      return { status: 'REJECTED', code: 'QUERY_SPECIFICITY_REJECTED' };
    }
  }
  return { status: 'VALID', nativeTerm, evidence, targetKey };
}

/**
 * Last-responsible-moment check for persistent country promotion. Reads the
 * settings with row locks inside the same transaction as the library write, so
 * clearing the operator selection cannot race the authorization upsert.
 */
async function persistentSelectionStillActive(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  country: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT setting_key, setting_value FROM app_settings
      WHERE setting_key IN ('query_intelligence_discovery_scope','query_intelligence_selected_countries')
      FOR SHARE`,
  );
  const values = new Map(res.rows.map(row => [String(row.setting_key), String(row.setting_value)]));
  if (String(values.get('query_intelligence_discovery_scope') || 'GLOBAL').toUpperCase() !== 'SELECTED_COUNTRIES') {
    return false;
  }
  try {
    const selected = JSON.parse(values.get('query_intelligence_selected_countries') || '[]');
    if (!Array.isArray(selected) || selected.some(value => typeof value !== 'string')) return false;
    const target = country.normalize('NFKC').trim().toLocaleLowerCase('en');
    return selected.some(value => value.normalize('NFKC').trim().toLocaleLowerCase('en') === target);
  } catch {
    return false;
  }
}

/** Governed Query Intelligence boundary for immutable Phase 8 concept allocations. */
export async function authorizeCountryNativeAllocationQuery(args: CountryNativeAuthorizationInput): Promise<QueryIntelligenceAuthorizationOutcome> {
  try {
    const country = canonicalCountry(args.country);
    try {
      await assertCountryAllowed(country, 'query_generation');
    } catch (error: any) {
      if (error?.code === 'COUNTRY_EXCLUDED') {
        return { status: 'REJECTED', code: 'COUNTRY_EXCLUDED', queryRecord: null };
      }
      return { status: 'SYSTEM_ERROR', code: 'AUTHORIZATION_SYSTEM_ERROR', errorClass: 'COUNTRY_SCOPE_VALIDATION_FAILURE', queryRecord: null };
    }

    const inputResult = classifyCountryNativeAuthorizationInput(args);
    if (inputResult.status === 'REJECTED') return { status: 'REJECTED', code: inputResult.code, queryRecord: null };
    const { nativeTerm, evidence, targetKey } = inputResult;

    const vocabs = await getCountryVocabularies();
    const countryVocabulary = vocabs.find(v => v.country.toLowerCase() === country.toLowerCase());
    const planned = planCountryNativeProposalQuery({
      country,
      nativeTerm,
      countryVocabulary,
      targetIntent: args.targetNeighborhoodDimensions.queryIntent,
      language: typeof evidence.language === 'string' ? evidence.language : null,
      locale: typeof evidence.locale === 'string' ? evidence.locale : null,
      dominantLocale: typeof evidence.dominantLocale === 'string'
        ? evidence.dominantLocale
        : typeof evidence.dominant_locale === 'string' ? evidence.dominant_locale : null,
      allocationLineage: {
        decisionId: args.decisionId,
        proposalId: args.proposalId,
        targetNeighborhoodKey: targetKey,
        targetNeighborhoodDimensions: args.targetNeighborhoodDimensions,
        evidenceChecksum: evidence.evidenceChecksum,
        canonicalTermId: evidence.canonicalTermId ?? null,
        evidenceRevision: evidence.evidenceRevision ?? null,
        generationProvenance: evidence.generationProvenance ?? null,
        sourceProvenanceFamily: evidence.sourceProvenanceFamily ?? null,
        materialized: args.materialized === true,
        laneAgnostic: args.materialized === true
      },
      generationSource: String(evidence.sourceProvenanceFamily || '').toUpperCase() === 'YOUTUBE_AUTOCOMPLETE'
        || evidence.generationProvenance?.source === 'AUTOCOMPLETE'
        ? 'YOUTUBE_AUTOCOMPLETE'
        : String(evidence.sourceProvenanceFamily || '').toUpperCase() === 'LLM_NATIVE_QUERY'
          || evidence.generationProvenance?.source === 'LLM'
          ? 'LLM_NATIVE_QUERY'
          : null,
      generationProvenance: evidence.generationProvenance ?? null,
      scopePromotionBasis: args.scopePromotionBasis
    });
    if (!planned) return { status: 'REJECTED', code: 'RETRIEVAL_ANCHOR_UNAVAILABLE', queryRecord: null };
    if (!planned.query.normalize('NFKC').toLocaleLowerCase('en').includes(nativeTerm.normalize('NFKC').toLocaleLowerCase('en'))) {
      return { status: 'REJECTED', code: 'CONSTRUCTED_QUERY_MISSING_NATIVE_TERM', queryRecord: null };
    }

    const pool = await getDb();
    const client = await pool.connect();
    let queryRecord: QueryRecord & {
      preservedExistingRow?: boolean;
      storedGenerationMetadata?: Record<string, unknown>;
    };
    try {
      await client.query('BEGIN');
      if (args.scopePromotionBasis === 'PERSISTENT_SCOPE_SELECTION'
        && !await persistentSelectionStillActive(client, country)) {
        await client.query('ROLLBACK');
        return { status: 'REJECTED', code: 'SCOPE_PROMOTION_STALE', queryRecord: null };
      }
      queryRecord = await upsertQueryRecord({
        query: planned.query,
        country,
        collection: 'EXPERIMENTAL',
        intent: planned.intent,
        knowledgeTiers: planned.knowledgeTiers,
        generationMode: planned.generationMode,
        generationReason: planned.generationReason,
        discoveryObjective: planned.discoveryObjective,
        primaryTerm: planned.primaryTerm,
        generationMetadata: planned.metadata
      }, { preserveExistingRow: args.preserveExistingLibraryRow === true, db: client });
      const collisionAction = preservedCollisionAction({
        preservedExistingRow: queryRecord.preservedExistingRow === true,
        collection: queryRecord.collection,
        storedGenerationMetadata: queryRecord.storedGenerationMetadata,
      });
      if (collisionAction === 'PROTECTED') {
        // Terminal protected rows stay terminal; do not let an unrunnable
        // lineage deferral keep a proposal pending forever.
        await client.query('ROLLBACK');
        return { status: 'REJECTED', code: 'EXISTING_QUERY_PROTECTED', queryRecord: null };
      }
      if (collisionAction === 'DEFER') {
        // The preserved row still carries frontier-only lineage, which the
        // normal scheduler rejects. Defer instead of marking a proposal TRIED
        // on metadata that was never persisted to that row.
        await client.query('ROLLBACK');
        return { status: 'DEFERRED', code: 'EXISTING_QUERY_LINEAGE_UNRUNNABLE', queryRecord: null };
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    // Persistence is not authorization. A native/LLM/autocomplete surface that
    // admission marked duplicate, speculative or otherwise ineligible must not
    // reach the scheduler merely because the proposal row was materialized.
    const generationMetadata = parseGenerationMetadata(queryRecord.generation_metadata);
    const admission = generationMetadata.queryAdmission as
      { eligible?: boolean } | undefined;
    // A hold is a terminal quarantine. The upsert preserves the old
    // queryAdmission metadata, so `eligible` can remain true after a hold makes
    // the row REJECTED; the row state must also veto authorization.
    const holdActive = queryRecord.collection === 'REJECTED' || generationMetadata.queryHold != null;
    if (holdActive) {
      return { status: 'REJECTED', code: 'QUERY_HOLD_ACTIVE', queryRecord: null };
    }
    if (admission?.eligible !== true) {
      return { status: 'REJECTED', code: 'QUERY_ADMISSION_REJECTED', queryRecord: null };
    }
    const provenance = parseQueryGenerationProvenance(generationMetadata.generationProvenance);
    if (provenance) {
      await rememberQueryCandidates([{
        country: queryRecord.country,
        language: provenance.language,
        source: provenance.source,
        mode: provenance.mode,
        query: queryRecord.query,
        status: 'ADMITTED',
        batchKey: provenance.batchId,
        metadata: { intent: queryRecord.intent },
      }]).catch(() => 0);
    }
    return { status: 'AUTHORIZED', code: 'AUTHORIZED', queryRecord };
  } catch (error: any) {
    return {
      status: 'SYSTEM_ERROR',
      code: 'AUTHORIZATION_SYSTEM_ERROR',
      errorClass: typeof error?.code === 'string' ? error.code : error?.name === 'Error' ? 'UNCLASSIFIED_ERROR' : 'AUTHORIZATION_FAILURE',
      queryRecord: null
    };
  }
}

/** Backward-compatible nullable adapter for non-diagnostic callers. */
export async function constructCountryNativeAllocationQuery(args: {
  country: string;
  decisionId: string;
  proposalId: string;
  targetNeighborhoodDimensions: DiscoveryNeighborhoodDimensions;
  proposalEvidenceSnapshot: Record<string, any>;
  scopePromotionBasis?: 'PERSISTENT_SCOPE_SELECTION' | 'DIRECT_TARGET';
}): Promise<QueryRecord | null> {
  const outcome = await authorizeCountryNativeAllocationQuery(args);
  return outcome.status === 'AUTHORIZED' ? outcome.queryRecord : null;
}

// ==========================================
// 5. PERFORMANCE EVALUATOR & PROMOTION/DEMOTION
// ==========================================

/**
 * Evaluates the performance of a search query run and promotes/demotes collections
 */
export async function evaluateQueryPerformance(
  queryRecord: QueryRecord,
  metrics: QueryFunnelMetrics,
  attribution: {
    retrievalLane?: string;
    searchOrdering?: string;
    quotaConsumed?: number;
    queryRunId?: string;
    persist?: boolean;
    /** Provider degradation for this run; excluded from promotion evidence. */
    providerRequestsFailed?: number;
    providerRunOutcome?: string | null;
  } = {}
): Promise<{ performanceScore: number; newCollection: QueryCollection; summary: string }> {
  const performanceScore = metrics.performanceScore;
  const creatorDiscoveryScore = metrics.creatorDiscoveryScore ?? performanceScore;
  // Q4c promotion guard: PROVEN is a lower-confidence-bound decision over
  // result-level, globally-new confirmed creators per quota, not a high
  // blended performance score. The current run is not yet committed when the
  // queue evaluates it, so completed prior runs are read from sighting truth
  // and the in-flight metrics are added as the newest observation.
  let promotionGuard: QueryPromotionGuard | undefined;
  // The threshold is a production-calibrated control, not a code constant.
  // Defaults preserve the existing policy until an operator reviews the
  // accounted run distribution and sets an explicit value.
  const provenPolicy = resolveProvenPolicy(
    await getAppSetting('query_proven_lcb_threshold', ''),
    await getAppSetting('query_proven_min_completed_runs', ''),
  );
  const collectionChangeEligible = isCollectionChangeEligible(attribution);
  if (creatorDiscoveryScore >= 60 && collectionChangeEligible) {
    // One aggregated read per country (a row per query id, not per run). The
    // query's own prior is kept separate from every other arm so the promotion
    // confidence bound is shrunk toward a genuinely peer-derived rate instead
    // of counting the query's own yield twice.
    const decayedByQuery = await getQueryQualityDecayedCounts(queryRecord.country, undefined, DECAY_HALF_LIFE_DAYS);
    const ownPrior = decayedByQuery.find(row => row.queryId === queryRecord.id)?.counts || emptyArmCounts();
    const peerArms = decayedByQuery
      .filter(row => row.queryId !== queryRecord.id)
      .map(row => row.counts);
    const peerTotal = peerArms.reduce((total, arm) => ({
      confirmed: total.confirmed + arm.confirmed,
      quality: total.quality + arm.quality,
      quotaUnits: total.quotaUnits + arm.quotaUnits,
      runs: total.runs + arm.runs,
    }), emptyArmCounts());
    // Use the run's own sighting truth: confirmed/quality are intersections
    // of persisted, globally-new, non-rejected, confirmed channels. The
    // aggregate counters can independently contain known confirmed traders
    // and new uncertain channels; min() would invent overlap that never
    // existed and could promote a zero-new-confirmation run.
    const currentReward = attribution.queryRunId
      ? await getQueryRunReward(attribution.queryRunId)
      : { confirmed: 0, quality: 0 };
    const currentRun = {
      ...currentReward,
      quotaUnits: Math.max(0, attribution.quotaConsumed || 0) / 100,
      ageDays: 0,
    };
    // Zero-quota and provider-degraded runs never reach this block
    // (collectionChangeEligible is false), so every sample here paid quota and
    // completed without a degraded outcome. Sighting-level truth still
    // requires the run id: without it the funnel counters are not
    // country-qualified, so the run cannot prove a promotion.
    const includeCurrentRun = Boolean(attribution.queryRunId) && isRewardEligibleQuota(currentRun.quotaUnits);
    const counts = includeCurrentRun
      ? {
          confirmed: ownPrior.confirmed + currentRun.confirmed,
          quality: ownPrior.quality + currentRun.quality,
          quotaUnits: ownPrior.quotaUnits + currentRun.quotaUnits,
          runs: ownPrior.runs + 1,
        }
      : ownPrior;
    const prior = empiricalPrior(peerArms, 0.05, 2);
    // computePosterior subtracts the arm's own counts from the supplied total
    // stratum, so include this arm to leave only peers in the hierarchy.
    const totalStratum = {
      confirmed: peerTotal.confirmed + counts.confirmed,
      quality: peerTotal.quality + counts.quality,
      quotaUnits: peerTotal.quotaUnits + counts.quotaUnits,
      runs: peerTotal.runs + counts.runs,
    };
    const posterior = computePosterior(counts, prior, { total: totalStratum }, SELECTOR_C, MAX_SELECTION_INDEX);
    promotionGuard = {
      completedRuns: counts.runs,
      lcb: promotionQualityScore(posterior),
      newConfirmedCreators: counts.confirmed,
      duplicateRatio: (metrics.evaluatedRawResults ?? metrics.rawResults) > 0
        ? metrics.duplicateResults / (metrics.evaluatedRawResults ?? metrics.rawResults)
        : 0,
      invalidQueryRate: 0,
      threshold: provenPolicy.threshold,
      minRuns: provenPolicy.minRuns,
    };
  }
  const newCollection = selectQueryCollection(
    queryRecord.collection,
    queryRecord.times_executed,
    metrics,
    promotionGuard,
    { collectionChangeEligible },
  );

  if (isSeverelyContaminatedQuery(metrics)) {
    const vocabs = await getCountryVocabularies();
    const countryVocab = vocabs.find(v => v.country.toLowerCase() === queryRecord.country.toLowerCase());
    const reformulated = reformulatePollutedQuery({
      pollutedQuery: queryRecord.query,
      country: queryRecord.country,
      intent: queryRecord.intent,
      countryVocabulary: countryVocab
    });
    if (reformulated) {
      await upsertQueryRecord({
        query: reformulated.query,
        country: queryRecord.country,
        collection: 'EXPERIMENTAL',
        intent: reformulated.intent,
        knowledgeTiers: reformulated.knowledgeTiers,
        generationMode: reformulated.generationMode,
        generationReason: reformulated.generationReason,
        discoveryObjective: reformulated.discoveryObjective,
        primaryTerm: reformulated.primaryTerm,
        generationMetadata: reformulated.metadata
      }).catch(error => console.warn(`[QueryIntelligence] Reformulation failed for ${queryRecord.query}:`, error));
    }
  }

  if (attribution.persist !== false) {
    await updateQueryExecutionStats(queryRecord.id, {
      totalChannelsFound: metrics.distinctResults,
      uniqueChannelsFound: metrics.newChannels,
      qualityChannelsFound: metrics.qualityChannels,
      communityChannelsFound: metrics.communitiesDiscovered,
      avgQualityScore: metrics.averageQualityScore,
      performanceScore,
      newCollection
    });
    await attributeTerminologyPerformance(
      queryRecord,
      metrics,
      attribution.quotaConsumed || 0,
      attribution.retrievalLane,
      attribution.searchOrdering
    );
  }

  return {
    performanceScore,
    newCollection,
    summary: `Executed with score ${performanceScore}/100 (${metrics.newChannels} new, ${metrics.knownChannels} known, ${metrics.countryRejected} wrong-country, ${metrics.nonTrading} non-trading, ${metrics.uncertain} uncertain, ${metrics.tradingConfirmed} confirmed). Collection: ${newCollection}.`
  };
}
