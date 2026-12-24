import type { SemanticResultLabel } from './semanticResultShape';
import { TradingStatus, TradingCategory } from '../../src/types';
import type { ClaimPolarity } from './utils/claimPolarity';
import type { ContextualCompositionReport } from './contextualComposition';
import type { RecognitionAssessment } from './recognitionState';

export type NegativeEvidenceRole =
  | 'TERMINAL'
  | 'CONFIDENCE_PENALTY'
  | 'DISCLAIMER'
  | 'QUOTED'
  | 'UNKNOWN';

export type { ClaimPolarity };

export type EvidenceSourceType =
  | 'channel_metadata'
  | 'video_metadata'
  | 'external_links'
  | 'country_knowledge'
  | 'multilingual_context'
  | 'adaptive_catalog'
  | 'evidence_graph'
  | 'gemini_semantic'
  | 'groq_semantic'
  | 'gemini_free_semantic'
  | 'qwen_semantic'
  | 'gemini_decision2'
  | 'glyph_cluster'
  | 'classifier_v12'
  | 'classifier_v13'
  | 'glm_cascade'
  | 'glm_lane'
  | 'discord_metadata'
  /**
   * The durable admission decision itself. A confirmed admission is a
   * first-class trading result even when the original provider/citation
   * metadata was not carried into the classification payload. This source
   * records that provenance honestly instead of inferring a model provider.
   */
  | 'admission_decision';

export type EvidencePolarity = 'POSITIVE' | 'NEGATIVE';

/**
 * Governed semantic-classification providers. All share the production
 * prompt, parser, calibration, and terminal-reject gates, so every
 * semantic-source check must admit all of them — never one alone.
 */
export const SEMANTIC_CLASSIFICATION_SOURCES: readonly EvidenceSourceType[] = [
  'gemini_semantic',
  'groq_semantic',
  'gemini_free_semantic',
  'qwen_semantic',
];

export function isSemanticClassificationSource(
  source: unknown,
): source is 'gemini_semantic' | 'groq_semantic' | 'gemini_free_semantic' | 'qwen_semantic' {
  return (SEMANTIC_CLASSIFICATION_SOURCES as readonly string[]).includes(String(source));
}

export type EvidenceCategory =
  | 'INSTRUMENT'
  | 'PLATFORM_BROKER_PROPFIRM'
  | 'METHODOLOGY_CONCEPT'
  | 'TERMINOLOGY'
  | 'MULTI_VIDEO_CONSISTENCY'
  | 'EXTERNAL_RESOURCE'
  | 'NON_TRADING_ADJACENT'
  | 'HYPE_SPECULATION'
  | 'IRRELEVANT_DOMAIN'
  | 'SEMANTIC_ABSTENTION';

export type EvidenceReliability = 'VERY_HIGH' | 'HIGH' | 'MEDIUM' | 'LOWER';

export interface EvidenceProvenance {
  provider: EvidenceSourceType;
  type: string;
  matchedTerm: string;
  sourceRef: string;
  /** Machine-readable input fields that support this assertion. */
  fields?: EvidenceFieldRef[];
  /** Non-asserted occurrences that were intentionally suppressed. */
  suppressedMatches?: Array<{ term: string; polarity: ClaimPolarity; cue?: string }>;
  /** Versioned semantic-model details. Deterministic providers omit this. */
  semantic?: {
    modelVersion: string;
    promptVersion: string;
    featureVersion: string;
    calibrationVersion: string;
    /** Present only when a citation-repair retry produced the surviving result. */
    repairPromptVersion?: string;
    taxonomyLabel: string;
    rawConfidence: number;
    calibratedConfidence: number;
    detectedLanguages: Array<{ language: string; script: string; confidence: number; field: EvidenceFieldType }>;
    reasonCodes: string[];
  };
}

export type EvidenceFieldType =
  | 'channel_title' | 'channel_bio' | 'video_title' | 'video_description'
  | 'playlist_name' | 'playlist_description' | 'external_link_label'
  | 'external_link_domain' | 'country' | 'language' | 'transcript_excerpt'
  | 'visual_evidence' | 'discord_invite' | 'pinned_comment' | 'activity_metadata' | 'location' | 'search_match_context';

export interface EvidenceFieldRef {
  field: EvidenceFieldType;
  index?: number;
  sourceId?: string;
  sourceFamilyId?: string;
  sourceEntityId?: string;
  publishedAt?: string;
  contentType?: string;
}

export interface EvidenceItem {
  id: string;
  source: EvidenceSourceType;
  polarity: EvidencePolarity;
  category: EvidenceCategory;
  fact: string;
  rawMatches: string[];
  confidence: number; // 0 to 100
  reliability: EvidenceReliability;
  reliabilityMultiplier: number;
  rawWeight: number;
  finalWeight: number; // (polarity == 'POSITIVE' ? +1 : -1) * rawWeight * reliabilityMultiplier * (confidence / 100)
  provenance?: EvidenceProvenance;
  /** Role assigned by the negative-evidence policy. Diagnostic and decision input. */
  negativeRole?: NegativeEvidenceRole;
  /**
   * Strongest claim polarity observed for this item's matches. Negative items
   * usually carry ASSERTED; suppressed non-asserted occurrences are recorded in
   * `provenance.suppressedMatches` instead.
   */
  claimPolarity?: ClaimPolarity;
  timestamp: string;
}

export interface RawChannelInput {
  channel_id?: string;
  channel_name: string;
  description: string;
  /** Observability-only attribution copied into provider ledger rows. Never
   * evidence and never part of the prompt. */
  job_id?: string;
  run_id?: string;
  video_titles?: string[];
  video_descriptions?: string[];
  country?: string;
  external_links?: string[];
  location_tag?: string;
  discord_invite?: string | null;
  channel_entity_id?: string;
  channel_source_family_id?: string;
  videos?: Array<{ id?: string; title: string; description?: string; published_at?: string; content_type?: string; language?: string; script?: string; source_family_id?:string; source_entity_id?:string }>;
  playlists?: Array<{ id?: string; name: string; description?: string }>;
  external_link_details?: Array<{ label?: string; url: string; domain?: string; resolved_entity_type?: string; source_family_id?:string; source_entity_id?:string }>;
  detected_languages?: Array<{ language: string; confidence?: number; field?: EvidenceFieldType }>;
  transcript_excerpts?: Array<{ video_id?: string; text: string; language?: string }>;
  visual_evidence?: Array<{ source_ref: string; description: string; model_provenance: string }>;
  pinned_comment?: string;
  /** Audience metadata used only by the deterministic prefilter; not prompt evidence. */
  subscriber_count?: number;
  video_count?: number;
  /** Set only by enrichment hydration: the video sample is an authoritative
   * recent-channel sample, not retrieval-selected match content. */
  videoDescriptionsAuthoritative?: boolean;
  activity_metadata?: { latest_upload_at?: string; uploads_last_30_days?: number; uploads_last_90_days?: number; uploads_last_365_days?: number; activity_band?: string; activity_score?: number; observed_at?: string };
  enrichment_stage?: number;
  /** True only when the bio came from authoritative channel hydration, not a retrieval snippet. */
  channelBioAuthoritative?: boolean;
  /** Platform topicDetails metadata. Routing/context only; not creator-owned. */
  topic_details?: string[];
  /** Immutable provider input projection, populated by the engine. */
  evidence_corpus?: import('./canonicalEvidencePlane').CanonicalEvidenceDocument[];
  /** Retrieval provenance is persisted separately and never masquerades as channel About evidence. */
  search_match_context?: {type?:'VIDEO'|'CHANNEL'|'PLAYLIST'|'EXTERNAL'|'MANUAL'|'UNKNOWN';provider_native_id?:string;title?:string;description?:string;published_at?:string;locator?:string};
}

export interface LanguageKnowledge {
  languageCode: string;
  languageName: string;
  positiveTerms: string[];
  negativeTerms: string[];
  commonPhrases: string[];
}

export interface CountryKnowledgePack {
  countryName: string;
  primaryLanguage: string;
  /** All deterministic language packs supported for multilingual countries. */
  languageCodes?: string[];
  regionalExchanges: string[];
  localBrokers: string[];
  popularInstruments: string[];
  localPropFirms: string[];
  nativeTradingTerminology: string[];
  regionalNegativeTerms: string[];
}

export interface LayeredKnowledgeContext {
  globalInstruments: string[];
  globalPlatformsPropFirms: string[];
  globalAdvancedConcepts: string[];
  globalNegativeTerms: string[];
  languageKnowledge?: LanguageKnowledge;
  languageKnowledgePacks?: LanguageKnowledge[];
  countryKnowledge?: CountryKnowledgePack;
}

export interface ScoringEngineConfig {
  minVerifiedTradingScore: number;     // e.g. 68
  maxVerifiedNonTradingScore: number;  // e.g. 25
  minMultiVideoConsistency: number;    // e.g. 0.35
  minPositiveWeightTrading: number;    // e.g. 25
  maxPositiveWeightNonTrading: number; // e.g. 10
  reliabilityWeights: Record<EvidenceReliability, number>;
}

export interface VerificationEngineVersions {
  evidenceEngineVersion: string;
  decisionEngineVersion: string;
  scoringEngineVersion: string;
  knowledgePackVersion: string;
  geminiModelVersion: string;
}

export interface VerificationDecision {
  status: TradingStatus; // 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN'
  confidenceScore: number; // 0 to 100
  category: TradingCategory | string;
  multiVideoConsistencyRatio: number; // 0.0 to 1.0
  positiveEvidence: EvidenceItem[];
  negativeEvidence: EvidenceItem[];
  totalPositiveWeight: number;
  totalNegativeWeight: number;
  countryContextUsed: {
    country: string;
    language: string;
    matchedTerms: string[];
    matchedNegativeTerms: string[];
  };
  geminiSemanticSummary?: {
    isTrading: 'YES' | 'NO' | 'UNCERTAIN';
    taxonomyLabel?: SemanticResultLabel;
    calibratedConfidence?: number;
    concepts: string[];
    instruments: string[];
    reason: string;
    modelUsed?: string;
  };
  versions: VerificationEngineVersions;
  mathematicalJustification: string;
  evidenceCollection: EvidenceCollectionReport;
  /** Present on production v2 decisions; optional for replaying pre-v2 fixtures. */
  stagedClassification?: StagedClassificationReport;
  timestamp: string;
  decisionPolicy?: {
    version: string;
    tradingProbability: number;
    nonTradingProbability: number;
    coverageConfidence: number;
    reasonCodes: string[];
  };
  /** C3 honest reporting. All fields optional for replaying older fixtures. */
  classificationMethod?: 'DETERMINISTIC_EVIDENCE' | 'SEMANTIC_GEMINI' | 'SEMANTIC_GROQ' | 'SEMANTIC_GEMINI_FREE' | 'SEMANTIC_ADMISSION' | 'QWEN_DIRECT' | 'CLASSIFIER_V12_DIRECT' | 'CLASSIFIER_V13_DIRECT' | 'GLM_CASCADE_DIRECT' | 'GLM_BATCH_PENDING' | 'HUMAN_REVIEW_ADMISSION' | 'UNIFIED_DECISION_2' | 'UNIFIED_GLYPH_CLUSTER' | 'HEURISTIC_ONLY' | 'DEGRADED_HEURISTIC';
  /** Count of providers whose availability is `AVAILABLE`. Not a 0-1 ratio. */
  providerCoverage?: number;
  evidenceCount?: number;
  recognitionState?: 'DECISIVE_TRADING' | 'DECISIVE_NON_TRADING' | 'AMBIGUOUS_CONFLICT' | 'AMBIGUOUS_THIN' | 'QUERY_ONLY' | 'PROVIDER_DEGRADED' | 'INSUFFICIENT';
  semanticPolicy?: 'SKIP' | 'BOUNDED_WAIT' | 'ENRICH' | 'NONE';
  semanticSkippedReason?: string | null;
  /** Full C5 report for diagnostics/replay. Optional for older fixtures. */
  compositionReport?: ContextualCompositionReport;
  /** Full C6 assessment for diagnostics/replay. Optional for older fixtures. */
  recognitionAssessment?: RecognitionAssessment;
  /** Integrated deterministic-first operational route. */
  deterministicRouting?: {
    version: string;
    route: 'DETERMINISTIC_TRADING' | 'SEMANTIC_TRADING' | 'DETERMINISTIC_NON_TRADING' | 'SEMANTIC_NON_TRADING' | 'HUMAN_REVIEW' | 'ENRICH' | 'UNCERTAIN';
    fastTrack: boolean;
    semanticUsed: boolean;
    semanticAttempted: boolean;
    humanReview: boolean;
    enrich: boolean;
    confidence: number;
    evidenceSufficiency: EvidenceSufficiency;
    recognitionState: string | null;
    semanticPolicy: string | null;
    fallbackReason: string | null;
    reasonCodes: string[];
  };
  composition?: {
    focus: 'TRADING_DOMINANT' | 'ALTERNATIVE_DOMINANT' | 'MIXED' | 'INSUFFICIENT_COVERAGE' | 'QUERY_ONLY';
    observedFamilies: number;
    tradingFamilies: number;
    alternativeFamilies: number;
    tradingCoverage: number;
    alternativeCoverage: number;
    temporalCoverage: 'KNOWN' | 'UNKNOWN';
    nonTitleTierAFamilies: number;
    reasons: string[];
    informativeFamilies?: number;
    tradingCoreFamilies?: number;
    tradingAdjacentFamilies?: number;
    financeAdjacentFamilies?: number;
    unrelatedFamilies?: number;
    uninformativeFamilies?: number;
    duplicateFamiliesCollapsed?: number;
    unrelatedCoverage?: number;
  };
}

export type ProviderAvailability = 'AVAILABLE' | 'NOT_APPLICABLE' | 'UNAVAILABLE' | 'FAILED';
export type ProviderExecutionOutcome =
  | 'EXECUTED_WITH_EVIDENCE' | 'EXECUTED_NO_MATCH'
  | 'ABSTAINED_UNSUPPORTED_LANGUAGE' | 'ABSTAINED_LOW_CONFIDENCE'
  | 'NOT_APPLICABLE' | 'UNAVAILABLE_CONFIGURATION'
  | 'FAILED_TIMEOUT' | 'FAILED_PROVIDER' | 'SUPPRESSED_BY_POLICY';
export type EvidenceSufficiency = 'MISSING' | 'INSUFFICIENT' | 'SUFFICIENT';

export interface ProviderExecutionReport {
  provider: EvidenceSourceType;
  availability: ProviderAvailability;
  evidenceCount: number;
  outcome: ProviderExecutionOutcome;
  reasonCodes: string[];
  durationMs?: number;
  reason?: string;
  /**
   * Quota-organization that produced a FAILED report, when the provider error
   * carried one (groqOrg/geminiOrg sidecar). Lets retry scheduling align with
   * the failed account's cooldown instead of a pool-wide window. Absent for
   * non-failure reports and legacy callers.
   */
  orgId?: string;
  /**
   * A real upstream quota/credential failure opened the provider circuit for
   * this account. Carried through the report so an enrichment failure can park
   * the job until the provider's reset instead of consuming the generic
   * transient-retry budget.
   */
  providerCapacityExhausted?: boolean;
  /** Epoch milliseconds when the failed provider account may serve again. */
  retryAt?: number;
}

export interface EvidenceCollectionReport {
  sufficiency: EvidenceSufficiency;
  sparseMetadata: boolean;
  degraded: boolean;
  fieldsPresent: string[];
  reasonCodes: string[];
  providers: ProviderExecutionReport[];
  terminalNegativeSufficiency?: {
    status: 'SUFFICIENT' | 'INSUFFICIENT';
    creatorLevelCoverage: boolean;
    independentSourceFamilies: number;
    independentObservations: number;
    reasonCodes: string[];
  };
}

export type ClassificationStageName = 'AVAILABILITY' | 'CANDIDATE_DETECTION' | 'CORROBORATION' | 'CONTRADICTION' | 'LIFECYCLE';
export type StageDisposition = 'PASS' | 'ABSTAIN' | 'FAIL';
export type LifecycleAction = 'CONFIRM' | 'REJECT' | 'ENRICH' | 'REVIEW';

export interface ClassificationStageResult {
  stage: ClassificationStageName;
  disposition: StageDisposition;
  reasonCodes: string[];
  evidenceIds: string[];
  fields: EvidenceFieldRef[];
  metrics: Record<string, number | string | boolean>;
}

export interface StagedClassificationReport {
  pipelineVersion: string;
  stages: ClassificationStageResult[];
  lifecycleAction: LifecycleAction;
}

export interface EvidenceProvider {
  name: EvidenceSourceType;
  collectEvidence(input: RawChannelInput, knowledgeContext: LayeredKnowledgeContext, signal?: AbortSignal): Promise<EvidenceItem[]>;
  availability?(input: RawChannelInput): { availability: Exclude<ProviderAvailability, 'FAILED'>; reason?: string };
}
export type {EvidenceProviderV2,EvidenceDocumentObservation,EvidenceAssertionObservation,EvidenceCoverageSnapshot} from './documentTypes';
