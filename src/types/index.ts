export type CountryStatus = 'CONFIRMED' | 'LIKELY' | 'UNCERTAIN' | 'REJECTED';
export type CountryMetadataStatus = 'AVAILABLE_DECLARED' | 'AVAILABLE_NOT_DECLARED' | 'UNAVAILABLE' | 'NOT_REQUESTED';
export type PublicAboutStatus = 'NOT_ATTEMPTED' | 'ATTEMPTED_SUCCEEDED' | 'ATTEMPTED_FAILED' | 'ATTEMPTED_EMPTY';
export type ChannelActivityBand = 'VERY_ACTIVE' | 'ACTIVE' | 'OCCASIONAL' | 'DORMANT' | 'UNKNOWN';
export interface DashboardOperationalSummary {
  storedChannels: number;
  activeDiscords: number;
  pendingScans: number;
  deferredScans: number;
  pendingReviews: number;
  legacyUnclassifiedChannels: number;
  scope: { storedChannels: 'ALL_STORED_CHANNELS'; operationalMetrics: 'ALL_STORED_CHANNELS'; pendingReviews: 'DURABLE_REVIEW_QUEUE' };
  deployment: { environment: string; service: string; instance: string };
}

export type DiscordStatus = 'PENDING' | 'NOT_FOUND' | 'ACTIVE' | 'ACTIVE_LOW_VOLUME' | 'NON_TRADING' | 'DEAD' | 'UNCERTAIN';
export type DiscordDiscoveryStatus = 'NOT_DISCOVERED' | 'DISCOVERED_VALIDATION_FAILED' | 'VALIDATED';
export type DiscordResolutionStatus='NOT_ATTEMPTED'|'RESOLVED'|'UNRESOLVED';
export type DiscordLivenessStatus='NOT_CHECKED'|'ACTIVE'|'INVALID_OBSERVED'|'DEAD'|'UNCERTAIN';
export type DiscordRelevanceStatus='NOT_CHECKED'|'TRADING_RELEVANT'|'NON_TRADING'|'UNCERTAIN';
export type DiscordValidationStatus='NOT_STARTED'|'RETRY_PENDING'|'SUCCEEDED'|'FAILED_OPERATIONAL'|'COMPLETED';
/** Platform community surfaces (paid/private membership products) observed by
 * inspection. Evidence that a community exists even when no Discord invite can
 * be verified; never a substitute for a verified Discord invite. */
export type CommunityPlatform = 'WHOP' | 'SKOOL' | 'CIRCLE' | 'PATREON' | 'OTHER';
/** Access character of an observed community surface. UNKNOWN means a platform
 * community URL was observed but the static evidence neither proved paid nor
 * public access; it is still community evidence, not "no community". */
export type CommunityIntentKind = 'PUBLIC' | 'PAID' | 'PRIVATE' | 'UNKNOWN';
export type CommunityDiscoveryStatus = 'NONE' | 'COMMUNITY_INDICATED_NO_INVITE' | 'PAID_COMMUNITY_INDICATED';
export interface CommunityIntentEvidence {
  communityPlatform: CommunityPlatform;
  communityUrl: string;
  intent: CommunityIntentKind;
  paidSignals: string[];
  privateSignals: string[];
  observedAt: string;
  sourcePageUrl: string;
  extractionConfidence: 'EXPLICIT' | 'INFERRED';
}

export type ScanStatus = 'PENDING' | 'LOCKED' | 'CLASSIFICATION_PENDING' | 'ENRICHMENT_PENDING' | 'ENRICHING' | 'PROVIDER_DEFERRED' | 'INTAKE_DEFERRED' | 'NEEDS_REVIEW' | 'COMPLETED' | 'FAILED' | 'FAILED_PERMANENT' | 'SKIPPED_NON_TRADING' | 'SKIPPED_EXCLUDED' | 'SKIPPED_LOW_AUDIENCE';

export type DiscoverySource = 'manual_search' | 'automated_query' | 'recheck';

/**
 * Durable provenance for the official YouTube Data API quota fence.
 * PROBE is sticky and spends only from the independent probe allocation;
 * NORMAL uses the ordinary budget.
 */
export type QuotaOrigin = 'NORMAL' | 'PROBE';

export type TradingStatus = 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN' | 'NEEDS_REVIEW' | 'HUMAN_REJECTED';

export type ReviewState = 'NOT_REQUIRED' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
export interface ReviewQueueItem {
  channelId: string; channelName: string; youtubeUrl: string; country: string;
  state: ReviewState; reviewVersion: number; evidenceSnapshot: Record<string, unknown>;
  pendingSince?: string; decidedAt?: string; tradingStatus: TradingStatus;
  scanStatus: ScanStatus; qualityScore?: number; discordStatus: DiscordStatus;
  history?: Array<{id:string;decision:'APPROVE'|'REJECT'|'FORCE_RESCAN';previous_status:ReviewState;resulting_status:ReviewState;reviewer:string;decided_at:string;reason:string;notes?:string;review_version:number;evidence_snapshot:Record<string,unknown>}>;
}

export type TradingCategory =
  | 'Futures'
  | 'Forex'
  | 'Options'
  | 'Crypto'
  | 'Stocks'
  | 'Order Flow'
  | 'ICT / Smart Money'
  | 'Market Structure'
  | 'Swing Trading'
  | 'Scalping'
  | 'Investing'
  | 'Macro'
  | 'Prop Firm'
  | 'General Finance'
  | 'General Trading';

export interface TradingClassificationResult {
  status: TradingStatus;
  confidenceScore: number;
  category: TradingCategory | string;
  breakdown: TradingRelevanceBreakdown;
}

export interface RawChannelInput {
  channel_id?: string;
  channel_name: string;
  description: string;
  video_titles?: string[];
  video_descriptions?: string[];
  country?: string;
  external_links?: string[];
  location_tag?: string;
  discord_invite?: string | null;
}

export interface TradingRelevanceBreakdown {
  stage_a_score: number;
  consistency_ratio: number;
  ai_reviewed: boolean;
  /** True when a semantic provider was actually attempted, including abstention/failure. */
  semantic_attempted?: boolean;
  fast_heuristic_status?: 'FAST_ACCEPT' | 'FAST_REJECT' | 'UNCERTAIN';
  classification_method?: 'FAST_HEURISTIC_ACCEPT' | 'FAST_HEURISTIC_REJECT' | 'AI_SEMANTIC_CLASSIFIER' | 'SEMANTIC_ABSTAINED' | 'SEMANTIC_NO_MATCH' | 'DETERMINISTIC_EVIDENCE' | 'SEMANTIC_ADMISSION' | 'QWEN_DIRECT' | 'CLASSIFIER_V12_DIRECT' | 'CLASSIFIER_V13_DIRECT' | 'GLM_CASCADE_DIRECT' | 'GLM_BATCH_PENDING' | 'HUMAN_REVIEW_ADMISSION' | 'UNIFIED_DECISION_2' | 'UNIFIED_GLYPH_CLUSTER' | 'HEURISTIC_ONLY' | 'DEGRADED_HEURISTIC';
  /** C3 display basis: never present a neutral prior as a measured score. */
  confidence_basis?: 'CALIBRATED' | 'NEUTRAL_PRIOR' | 'HEURISTIC' | 'NONE';
  /** Unified Lane admission audit. Decision labels never create a decision. */
  admission_decision?: 'ADMIT' | 'REJECT' | 'UNCERTAIN';
  admission_source?: string;
  admission_model?: string;
  admission_probability?: number;
  admission_evidence_checksum?: string;
  admission_evaluated_at?: string;
  admission_supporting_evidence?: string[];
  /** Audit for a later classification-time re-evaluation on changed evidence. */
  classification_decision?: 'ADMIT' | 'REJECT' | 'UNCERTAIN';
  classification_source?: string;
  classification_model?: string;
  classification_probability?: number;
  classification_evidence_checksum?: string;
  classification_evaluated_at?: string;
  /** Creator-evidence fingerprint used for checksum-change-only rechecks. */
  evidence_checksum?: string;
  /**
   * Discovery-visible fingerprint (channel name + bio) captured when a machine
   * NON_TRADING row was rejected. Only a change to this fingerprint earns an
   * autonomous recheck; the full checksum also covers evidence rediscovery
   * cannot reproduce.
   */
  rediscovery_evidence_checksum?: string;
  ai_prompt_payload?: string;
  ai_raw_response?: string;
  ai_model?: string;
  /** Semantic taxonomy category for downstream relevance/category routing. */
  content_category?: 'ACTIVE_TRADING' | 'TRADING_EDUCATION' | 'INVESTING_EDUCATION' | 'FINANCIAL_NEWS' | 'PERSONAL_FINANCE' | 'TRADING_PLATFORM_OR_FIRM' | 'BANK_OR_NON_TRADING_INSTITUTION' | 'MARKET_INSTITUTION' | 'HYPE' | 'UNRELATED' | 'AMBIGUOUS';
  content_category_confidence?: number;
  /** Integrated deterministic-first routing metadata. */
  classification_route?: string;
  deterministic_fast_track?: boolean;
  semantic_used?: boolean;
  human_review_candidate?: boolean;
  routing_fallback_reason?: string | null;
  routing_policy_version?: string;
  reasoning: string[];
}

export interface InspectionStep {
  step: 'COUNTRY_VALIDATION' | 'BIO' | 'EXTERNAL_LINKS' | 'PINNED_COMMENT' | 'VIDEO_DESCRIPTIONS' | 'DISCORD_SURFACES' | 'SOCIAL_BIO' | 'CUSTOM_DOMAINS';
  title: string;
  status: 'FOUND' | 'NOT_FOUND' | 'SKIPPED' | 'PARTIAL' | 'ERROR' | 'REJECTED';
  details?: string;
  detectedInvite?: string;
  detectedInvites?: string[];
  inviteLocation?: string;
  timestamp: string;
  /**
   * Structured candidate-country set for aggregated-content-language
   * rejections, persisted alongside the rendered details. Lets recovery
   * reconcile against the live exclusion list without depending on evidence
   * prose formatting. Optional: older rows predate it and fall back to the
   * hardened text parse. JSONB passthrough — no migration.
   */
  candidateCountries?: string[];
}

export type QueryCollection = 'PROVEN' | 'EXPERIMENTAL' | 'REJECTED';

export type QueryIntent =
  | 'beginner'
  | 'strategy'
  | 'news'
  | 'education'
  | 'indicators'
  | 'psychology'
  | 'futures'
  | 'forex'
  | 'crypto'
  | 'stocks'
  | 'options'
  | 'market_analysis'
  | 'premarket_prep'
  | 'live_trading'
  | 'educational'
  | 'weekly_reviews'
  | 'trading_journals'
  | 'session_analysis'
  | 'strategy_breakdowns'
  | 'prop_firm';

export interface QualityScoreBreakdown {
  educational_authenticity: number;
  freshness_activity: number;
  community_presence: number;
  low_fluff_score: number;
  reasons: string[];
}

export interface ChannelRecord {
  channel_id: string;
  channel_name: string;
  youtube_url: string;
  country: string | null;
  country_status: CountryStatus;
  /**
   * Catalog scope validity, kept strictly separate from factual
   * country/country_status: supported-market membership for filtering,
   * never a second country verdict. IN_SCOPE (supported incl. dormant),
   * OUT_OF_SCOPE (attributed outside the supported universe),
   * UNRESOLVED (no country attributed yet).
   */
  scope_eligibility?: 'IN_SCOPE' | 'OUT_OF_SCOPE' | 'UNRESOLVED' | null;
  confidence_score: number;
  discord_status: DiscordStatus;
  discord_invite?: string | null;
  /** Earliest successful validation of the selected invite, or null when no
   * trustworthy confirmation timestamp exists. Never derived from first_seen
   * or enrichment time. */
  discord_invite_first_validated_at?: string | null;
  /** Latest successful serving validation of the selected invite, computed
   * read-only from the append-only check-attempt ledger. Null when no serving
   * attempt is recorded; never derived from first_seen or enrichment time. */
  discord_invite_last_verified_at?: string | null;
  /** Read-only: the invite is retained as last-known-good while the current
   * revalidation is uncertain. It was previously verified, but is not a fresh
   * validation of current relevance. */
  discord_invite_revalidation_uncertain?: boolean;
  discord_discovery_status?: DiscordDiscoveryStatus;
  discord_candidate_locator?: string | null;
  discord_candidate_id?: string | null;
  discord_candidate_raw_locator?: string | null;
  discord_candidate_type?: string | null;
  discord_resolution_status?: DiscordResolutionStatus;
  discord_liveness_status?: DiscordLivenessStatus;
  discord_relevance_status?: DiscordRelevanceStatus;
  discord_validation_status?: DiscordValidationStatus;
  discord_candidates?: Array<{candidate_id:string;raw_locator:string;normalized_locator:string;display_locator?:string|null;locator_type:string;source_surface?:string;source_url?:string;source_observations?:Array<{sourceSurface?:string;sourceUrl?:string;rawLocator?:string}>;candidate_status:string;validation_status:string;liveness_status:string;relevance_status:string;retryable:boolean;attempt_count:number;first_validated_at?:string|null;last_checked?:string;failure_reason?:string;selected:boolean}>;
  /** Platform community intent observed by inspection: distinguishes "a
   * community exists (possibly paid/private) but no Discord invite was
   * verified" from "no community found". Never carries an invite. */
  community_discovery_status?: CommunityDiscoveryStatus;
  community_intents?: CommunityIntentEvidence[] | null;
  /** Non-null when an invite was found but its registry owner is another
   * channel. Owner id only; never the code, a candidate, or an assignment. */
  discord_duplicate_owner_channel_id?: string | null;
  /** Computed from the currently served invite's canonical registry owner.
   * Historical duplicate provenance does not make the served invite a
   * conflict when the selected code is owned by this same channel. */
  discord_selected_invite_conflict?: boolean;
  /** Read-only display name resolved from the owner row for the Discord cell. */
  discord_duplicate_owner_channel_name?: string | null;
  /** Read-only reporting classification; never persisted. */
  discovery_visibility?: 'VALIDATED' | 'DISCOVERED_VALIDATION_FAILED' | 'NOT_DISCOVERED' | 'LEGACY_UNCLASSIFIED';
  post_approval_job_status?: 'PENDING'|'PROCESSING'|'COMPLETED'|'FAILED';
  post_approval_job_error?: string;
  post_approval_job_attempts?: number;
  post_approval_job_max_attempts?: number;
  post_approval_job_run_after?: string | null;
  community_retry_job_status?: 'PENDING'|'PROCESSING'|'COMPLETED'|'FAILED';
  community_retry_job_attempts?: number;
  community_retry_job_max_attempts?: number;
  community_retry_job_run_after?: string | null;
  community_retry_job_error?: string;
  community_retry_job_execution_count?: number;
  community_retry_job_deferral_count?: number;
  /**
   * Attempt rows with affirmative evidence that acquisition actually ran:
   * COMPLETED rows, or FAILED rows whose error is neither a capacity
   * deferral nor a stale-worker recovery. A bare claim (PROCESSING),
   * deferral, or pre-dispatch stale failure is never counted here.
   */
  community_retry_job_executed_count?: number;
  community_retry_job_last_execution_at?: string | null;
  community_retry_job_last_execution_status?: string;
  community_retry_job_retry_reason?: 'NO_SURFACE' | 'BROWSER_RUNTIME_UNAVAILABLE' | 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE' | 'UPSTREAM_REQUIRED_ACQUISITION_FAILURE' | string;
  community_retry_job_retry_code?: string;
  community_retry_job_reconciliation_status?: 'NONE' | 'RECONCILIATION_REQUIRED';
  community_retry_job_reconciliation_code?: 'STALE_RETRY' | string;
  community_retry_job_reconciliation_reason?: string;
  scan_status: ScanStatus;
  scan_attempts: number;
  /** Semantic-admission provenance. Null only for legacy rows awaiting revalidation. */
  admitted_at?: string | null;
  admission_status?: 'ADMITTED' | 'ADMITTED_AMBIGUOUS' | 'LEGACY_ADMITTED' | 'LEGACY_HOLD' | null;
  admission_decision_id?: string | null;
  discovery_source: DiscoverySource;
  /** Sticky provenance marker for the official YouTube quota fence. */
  quota_origin?: QuotaOrigin;
  first_seen: string;
  last_checked?: string | null;
  inspection_trail?: InspectionStep[];
  subscriber_count?: string;
  channel_thumbnail_url?: string;
  quality_score?: number;
  quality_breakdown?: QualityScoreBreakdown;
  trading_status?: TradingStatus;
  trading_confidence_score?: number;
  trading_category?: TradingCategory | string;
  trading_relevance_breakdown?: TradingRelevanceBreakdown;
  country_metadata_status?: CountryMetadataStatus;
  country_metadata_checked_at?: string | null;
  public_about_status?: PublicAboutStatus;
  public_about_checked_at?: string | null;
  public_about_attempts?: number;
  latest_upload_at?: string | null;
  uploads_last_30_days?: number;
  uploads_last_90_days?: number;
  uploads_last_365_days?: number;
  activity_band?: ChannelActivityBand;
  activity_score?: number;
  activity_observed_at?: string | null;
}

export type QueryLifecycleState = 'NEVER_RUN' | 'EXPLORING' | 'MATURE_PRODUCTIVE' | 'MATURE_WEAK' | 'DORMANT' | 'REPROBE' | 'RETIRED_EXHAUSTED';

export interface QueryRecord {
  id: number;
  query: string;
  country: string;
  collection: QueryCollection;
  intent: QueryIntent;
  times_executed: number;
  last_executed?: string | null;
  total_channels_found: number;
  unique_channels_found: number;
  quality_channels_found: number;
  community_channels_found: number;
  avg_quality_score: number;
  performance_score: number;
  created_at: string;
  status: 'ACTIVE' | 'ARCHIVED';
  ucb_score?: number;
  knowledge_tiers?: Array<1 | 2 | 3>;
  generation_mode?: 'EXPLORATION' | 'EXPLOITATION' | 'COLD_START' | 'LEGACY';
  generation_reason?: string;
  discovery_objective?: string;
  primary_term?: string;
  generation_metadata?: Record<string, unknown>;
  novelty_cooldown_until?: string | null;
  novelty_state?: string | null;
  next_eligible_at?: string | null;
  reserved_until?: string | null;
  lifecycle_state?: QueryLifecycleState;
  state_changed_at?: string;
  reprobe_count?: number;
  last_reprobe_at?: string | null;
  dormancy_cycles?: number;
}

export interface QueryExecutionLog {
  id: number;
  query_id?: number;
  query: string;
  country: string;
  executed_at: string;
  channels_discovered: number;
  unique_new_channels: number;
  quality_creators_discovered: number;
  communities_discovered: number;
  cycle_quality_score: number;
  logs?: string[];
}

export interface ExtractedTermRecord {
  id: number;
  country: string;
  term: string;
  category: 'terminology' | 'instrument' | 'phrase' | 'format';
  source_channel_id?: string;
  occurrences: number;
  first_extracted: string;
  last_extracted: string;
  trust_tier?: 2 | 3;
  validation_count?: number;
}

export interface CanonicalTradingTerm {
  id: number;
  canonical_term: string;
  normalized_term: string;
  aliases: Array<{ alias: string; type: string; language: string; script: string }>;
  country: string;
  language: string;
  script: string;
  term_type: 'TERMINOLOGY' | 'INSTRUMENT' | 'PHRASE' | 'FORMAT' | 'BRAND';
  trust_tier: 1 | 2 | 3 | 4;
  search_eligible: boolean;
  classification_eligible: boolean;
  country_evidence_eligible: boolean;
  lifecycle_status: 'CANDIDATE' | 'OBSERVED' | 'MULTI_CREATOR_VALIDATED' | 'SEARCH_TRIAL' | 'PROVEN_SEARCH_TERM' | 'DEMOTED';
  distinct_creator_count: number;
  executions: number;
  new_creators: number;
  decayed_yield_score: number;
  retrieval_lanes: Record<string, number>;
  lifecycle_history: Array<{ type: string; from?: string; to: string; reason: string; at: string }>;
  created_at: string;
  first_observed_at?: string;
  last_observed_at?: string;
}

export interface CountryVocabulary {
  country: string;
  languages: string[];
  native_trading_terminology: string[];
  popular_instruments: string[];
  local_market_phrases: string[];
  common_content_format_names: string[];
}

export interface ExcludedCountry {
  country_name: string;
  reason: string;
}

export interface CommunityRetryAdmissionDiagnostics {
  duePending: number;
  dueBrowserBlocked: number;
  dueReconciliationBlocked: number;
  dueClaimable: number;
  processing: number;
  staleProcessing: number;
  oldestDueAt: string | null;
  oldestProcessingAt: string | null;
}

export interface QueueStatus {
  searchJobs: { depth: number; isPaused: boolean };
  channelProcessing: { depth: number; isPaused: boolean };
  discordValidation: { depth: number; isPaused: boolean };
  communityRetry: CommunityRetryAdmissionDiagnostics;
  pendingWork: Array<{ id: string; type: string; waitingReason: string; retryAt: string | null; priority: number; ageMs: number; lastProviderError: string | null }>;
  /**
   * Phase 3 classification visibility. Optional for backward compatibility
   * with older payloads/caches. It never exposes credentials or payload bodies.
   */
  classificationQueue?: {
    pending: number;
    processing: number;
    oldestPendingAt: string | null;
    /** Feature flag state; false still allows old queued jobs to drain. */
    enabled: boolean;
    /** Configured global cap on PENDING+PROCESSING classification jobs. */
    maxPending: number;
    bySource: Array<{ source: string; pending: number; processing: number; oldestPendingAt: string | null }>;
  };
  /**
   * Search-worker occupancy derived from the PROCESSING claim owners. It never
   * exposes credentials or payload bodies.
   */
  searchWorkers?: {
    /** Configured search-worker concurrency. */
    configured: number;
    /** Search workers currently holding a search job. */
    busy: number;
  };
}

export interface KeyQuotaUsage {
  keyIndex: number;
  maskedKey: string;
  unitsUsed: number;
  remaining: number;
  limit: number;
  isActive: boolean;
  status: 'Active' | 'Cooling Down' | 'Daily Quota Exhausted' | 'Unavailable';
  retryAt: string | null;
}

export interface QuotaInfo {
  unitsUsed: number;
  dailyLimit: number;
  lastReset: string;
  totalKeys?: number;
  keyUsage?: KeyQuotaUsage[];
}

export interface SearchJob {
  id: string;
  query: string;
  country: string;
  source: DiscoverySource;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  attempts: number;
  createdAt: string;
}

export interface BenchmarkSample {
  channel_id: string;
  channel_name: string;
  country: string;
  ground_truth_trading: 'TRADING_CONFIRMED' | 'NON_TRADING';
  ground_truth_discord: 'ACTIVE' | 'NOT_FOUND';
  ground_truth_category: string;
  sample_description: string;
  sample_video_titles: string[];
}

export interface RegressionRunMetrics {
  total_tested: number;
  classified_trading: number;
  classified_non_trading: number;
  true_positives: number;
  true_negatives: number;
  false_positives: number;
  false_negatives: number;
  precision: number;
  recall: number;
  f1_score: number;
  discord_target_total: number;
  discord_discovered: number;
  discord_discovery_rate: number;
  avg_processing_time_ms: number;
  api_quota_consumed: number;
  query_performance_index: number;
}

export interface RegressionRunRecord {
  id: number;
  run_timestamp: string;
  run_label: string;
  metrics: RegressionRunMetrics;
  sample_results: Array<{
    channel_id: string;
    channel_name: string;
    country: string;
    ground_truth_trading: 'TRADING_CONFIRMED' | 'NON_TRADING';
    predicted_trading: 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN' | 'NEEDS_REVIEW' | 'HUMAN_REJECTED';
    ground_truth_discord: 'ACTIVE' | 'NOT_FOUND';
    predicted_discord: string;
    is_correct_trading: boolean;
    is_correct_discord: boolean;
    processing_time_ms: number;
  }>;
}

export interface RegressionDiffReport {
  baseline_label: string;
  current_label: string;
  baseline_timestamp: string;
  current_timestamp: string;
  precision_delta: number;
  recall_delta: number;
  f1_delta: number;
  discord_rate_delta: number;
  latency_delta_ms: number;
  quota_delta: number;
  query_index_delta: number;
  has_regression_alert: boolean;
  regression_alerts: string[];
}
