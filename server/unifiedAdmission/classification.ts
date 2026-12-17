import type { EvidenceFieldRef, EvidenceFieldType, EvidenceItem, RawChannelInput, VerificationDecision } from '../evidenceEngine/types';
import type { TradingClassificationResult } from '../../src/types';
import type { SemanticCitation } from '../channelAdmission/types';
import { ADJUDICATOR_DEFERRAL_REASON } from '../evidenceEngine/adjudicatorRetryPolicy';
import { unifiedProviderUnavailable } from './policy';
import { isRelevanceBearingQuote } from './evidence';
import type { UnifiedEvaluation } from './types';

function citationField(field: string): EvidenceFieldType | null {
  const normalized = String(field || '').trim().toLowerCase();
  const mapping: Record<string, EvidenceFieldType> = {
    bio: 'channel_bio',
    channel_bio: 'channel_bio',
    channel_name: 'channel_title',
    channel_title: 'channel_title',
    link: 'external_link_domain',
    external_link: 'external_link_domain',
    external_link_label: 'external_link_label',
    external_link_domain: 'external_link_domain',
    video_title: 'video_title',
    video_description: 'video_description',
    playlist_name: 'playlist_name',
    playlist_description: 'playlist_description',
    transcript_excerpt: 'transcript_excerpt',
    visual_evidence: 'visual_evidence',
    discord_invite: 'discord_invite',
    pinned_comment: 'pinned_comment',
  };
  return mapping[normalized] || null;
}

function classificationMethodFor(evaluation: UnifiedEvaluation): 'UNIFIED_DECISION_2' | 'UNIFIED_GLYPH_CLUSTER' {
  return evaluation.source === 'GLYPH_CLUSTER' ? 'UNIFIED_GLYPH_CLUSTER' : 'UNIFIED_DECISION_2';
}

export interface UnifiedClassificationAudit {
  originalAdmissionDecisionId?: string;
  originalAdmissionSource?: string;
  originalAdmissionModel?: string;
  originalAdmissionChecksum?: string;
  originalAdmissionCategory?: string;
  originalAdmissionProbability?: number;
  originalAdmissionEvaluatedAt?: string;
  /** Quotes from the ORIGINAL admission evaluation. Classification-time
   * citations belong to the classification audit, never admission history. */
  originalAdmissionCitations?: string[];
}

function independentCitationSource(citation: SemanticCitation): string {
  const field = String(citation.field || 'bio').trim().toLowerCase();
  if (field === 'bio' || field === 'channel_bio') return 'bio';
  if (field === 'video_title' || field === 'video_description') {
    // Title and description of one video are a single observation, mirroring
    // the legacy admission citation keying.
    return `video:${citation.index ?? field}`;
  }
  if (field === 'playlist_name' || field === 'playlist_description') {
    return `playlist:${citation.index ?? field}`;
  }
  return `${field}:${citation.index ?? ''}`;
}

/**
 * Terminal-negative coverage gate: a REJECT verdict may only become a
 * terminal NON_TRADING when at least two independent creator evidence
 * sources carry relevance-bearing quotes. A single excerpt (however
 * decisive the model probability) is thin evidence and stays a reviewable
 * hold, mirroring the legacy admission rule of two independent citations.
 */
/** Distinct independent creator sources carrying relevance-bearing quotes. */
export function unifiedIndependentCitationSources(citations: SemanticCitation[]): number {
  const sources = new Set<string>();
  for (const citation of citations) {
    if (!isRelevanceBearingQuote(citation.quote)) continue;
    sources.add(independentCitationSource(citation));
  }
  return sources.size;
}

export function unifiedTerminalNegativeCoverage(citations: SemanticCitation[]): boolean {
  let valid = 0;
  for (const citation of citations) {
    if (!isRelevanceBearingQuote(citation.quote)) continue;
    valid += 1;
  }
  return valid >= 2 && unifiedIndependentCitationSources(citations) >= 2;
}

/**
 * Build a first-class classification result from a persisted/just-computed
 * Unified Lane evaluation. This is the classification-side consumer of the
 * same evaluator Admission ran: an unchanged-evidence handoff hits the
 * admission shortcut, while an enrichment-driven checksum change lands here.
 *
 * The result still flows through every existing country, Discord, quality and
 * confirmed-trading protection downstream. It never manufactures an admit
 * from uncertainty: UNCERTAIN maps to HOLD, and REJECT without supporting
 * creator evidence degrades to UNCERTAIN rather than a terminal negative.
 */
export function buildUnifiedEvaluationClassification(
  input: RawChannelInput,
  evaluation: UnifiedEvaluation,
  audit: UnifiedClassificationAudit = {},
): { result: TradingClassificationResult; decision: VerificationDecision; input: RawChannelInput } {
  const decisionSource = evaluation.source;
  const method = classificationMethodFor(evaluation);
  const versionTag = method === 'UNIFIED_GLYPH_CLUSTER' ? 'unified-glyph-cluster-v1' : 'unified-decision-2-v1';
  const timestamp = new Date().toISOString();
  const tradingProbability = Math.max(0, Math.min(1, Number(evaluation.probability) || 0));
  const supporting = evaluation.citations.slice(0, 5);
  const hasSupport = supporting.some(citation => isRelevanceBearingQuote(citation.quote));
  const terminalNegativeCoverage = evaluation.decision === 'REJECT'
    && unifiedTerminalNegativeCoverage(supporting);
  // An admit without a single relevance-bearing creator quote is not a
  // confirmation: mirror the Admission-side hold so classification never
  // manufactures TRADING_CONFIRMED from an unauditable verdict. A reject
  // symmetrically requires terminal-negative coverage (>=2 independent
  // sources); thin rejection evidence stays UNCERTAIN/reviewable instead of
  // becoming a terminal NON_TRADING row.
  const effectiveStatus: 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN' = evaluation.decision === 'ADMIT' && hasSupport
    ? 'TRADING_CONFIRMED'
    : evaluation.decision === 'REJECT' && terminalNegativeCoverage
      ? 'NON_TRADING'
      : 'UNCERTAIN';
  const trading = effectiveStatus === 'TRADING_CONFIRMED';
  const rejected = effectiveStatus === 'NON_TRADING';
  const confidence = trading
    ? Math.round(tradingProbability * 100)
    : rejected
      ? Math.round((1 - tradingProbability) * 100)
      : Math.round(tradingProbability * 100);
  const category = trading ? (audit.originalAdmissionCategory || 'General Trading') : rejected ? 'Non-Trading' : 'Uncategorized';
  const sourceLabel = method === 'UNIFIED_GLYPH_CLUSTER' ? 'Glyph Cluster' : 'Gemini Decision 2';
  const polarity = trading ? 'POSITIVE' : rejected ? 'NEGATIVE' : 'POSITIVE';
  const evidence: EvidenceItem[] = (trading || rejected
    ? supporting.filter(citation => isRelevanceBearingQuote(citation.quote))
    : []).map((citation: SemanticCitation, index) => {
    const mappedField = citationField(citation.field);
    const fields: EvidenceFieldRef[] | undefined = mappedField
      ? [{ field: mappedField, ...(citation.index == null ? {} : { index: citation.index }) }]
      : undefined;
    return {
      id: `${method.toLowerCase().replaceAll('_', '-')}-${index + 1}`,
      source: 'admission_decision',
      polarity,
      category: trading ? 'METHODOLOGY_CONCEPT' : 'IRRELEVANT_DOMAIN',
      fact: `${sourceLabel} ${evaluation.reused ? 'reused a persisted evaluation for the current creator evidence' : 're-evaluated changed creator evidence'} and classified the channel ${evaluation.decision.toLowerCase()}: ${citation.quote}`,
      rawMatches: [citation.quote],
      confidence,
      reliability: 'HIGH',
      reliabilityMultiplier: 1,
      rawWeight: 1,
      finalWeight: confidence / 100,
      provenance: {
        provider: 'admission_decision',
        type: `${method.toLowerCase()}_evaluation_citation`,
        matchedTerm: citation.quote,
        sourceRef: `${citation.field}${citation.index == null ? '' : `:${citation.index}`}`,
        ...(fields ? { fields } : {}),
        semantic: {
          modelVersion: evaluation.model,
          promptVersion: evaluation.promptVersion,
          featureVersion: versionTag,
          calibrationVersion: versionTag,
          taxonomyLabel: trading ? 'ACTIVE_TRADING' : rejected ? 'UNRELATED' : 'UNCERTAIN',
          rawConfidence: confidence,
          calibratedConfidence: confidence,
          detectedLanguages: [],
          reasonCodes: evaluation.reasonCodes,
        },
      },
      timestamp,
    };
  });
  // A transient provider/budget failure is not evidence ambiguity: route it
  // through the existing bounded provider-deferral lifecycle instead of
  // letting the pipeline park it in INTAKE_DEFERRED as exhausted evidence.
  const providerUnavailable = effectiveStatus === 'UNCERTAIN' && unifiedProviderUnavailable(evaluation);
  const evidenceSufficiency = hasSupport && effectiveStatus !== 'UNCERTAIN' ? 'SUFFICIENT' as const : 'INSUFFICIENT' as const;
  const degraded = effectiveStatus === 'UNCERTAIN' || evidenceSufficiency !== 'SUFFICIENT';
  const reasonCode = trading
    ? (method === 'UNIFIED_GLYPH_CLUSTER' ? 'UNIFIED_GLYPH_CLUSTER_ADMISSION_CONFIRMED' : 'UNIFIED_DECISION_2_ADMISSION_CONFIRMED')
    : rejected
      ? 'UNIFIED_EVALUATION_NON_TRADING'
      : evaluation.decision === 'ADMIT'
        ? 'UNIFIED_ADMIT_WITHOUT_SUPPORTING_EVIDENCE'
        : evaluation.decision === 'REJECT'
          ? 'UNIFIED_REJECT_WITHOUT_TERMINAL_COVERAGE'
          : 'UNIFIED_EVALUATION_UNCERTAIN_HOLD';
  const decision: VerificationDecision = {
    status: effectiveStatus,
    confidenceScore: confidence,
    category,
    multiVideoConsistencyRatio: 1,
    positiveEvidence: trading ? evidence : [],
    negativeEvidence: rejected ? evidence : [],
    totalPositiveWeight: trading ? evidence.reduce((sum, item) => sum + item.finalWeight, 0) : 0,
    totalNegativeWeight: rejected ? evidence.reduce((sum, item) => sum + item.finalWeight, 0) : 0,
    countryContextUsed: {
      country: input.country || 'UNKNOWN',
      language: input.detected_languages?.[0]?.language || 'UNKNOWN',
      matchedTerms: trading ? [method] : [],
      matchedNegativeTerms: rejected ? [method] : [],
    },
    versions: {
      evidenceEngineVersion: versionTag,
      decisionEngineVersion: versionTag,
      scoringEngineVersion: versionTag,
      knowledgePackVersion: versionTag,
      geminiModelVersion: evaluation.model,
    },
    mathematicalJustification: `${sourceLabel} evaluated the creator's current evidence and returned ${evaluation.decision} at p=${tradingProbability.toFixed(3)} (activity=${evaluation.activityProbability.toFixed(3)}). ${evaluation.reused ? 'A persisted matching-checksum evaluation was reused.' : 'The evidence checksum changed, so a new evaluation was recorded.'} Evidence checksum ${evaluation.evidenceChecksum}.${audit.originalAdmissionChecksum ? ` Original admission checksum ${audit.originalAdmissionChecksum}.` : ''}`,
    evidenceCollection: {
      sufficiency: evidenceSufficiency,
      sparseMetadata: evidence.length === 0,
      degraded,
      fieldsPresent: evidence.length > 0 ? ['admission_evidence'] : [],
      reasonCodes: [reasonCode, ...(providerUnavailable ? [ADJUDICATOR_DEFERRAL_REASON] : []), ...evaluation.reasonCodes].slice(0, 12),
      providers: [{
        provider: 'admission_decision',
        // A transient provider/budget outage must be recorded as a provider
        // failure, not a successful no-match: otherwise outage diagnostics
        // and failure detection read EXECUTED_NO_MATCH/AVAILABLE.
        availability: providerUnavailable ? 'FAILED' : 'AVAILABLE',
        evidenceCount: evidence.length,
        outcome: providerUnavailable
          ? 'FAILED_PROVIDER'
          : evidence.length > 0 ? 'EXECUTED_WITH_EVIDENCE' : 'EXECUTED_NO_MATCH',
        reasonCodes: providerUnavailable ? [ADJUDICATOR_DEFERRAL_REASON, ...evaluation.reasonCodes].slice(0, 12) : [reasonCode],
      }],
      // Terminal-negative sufficiency is claimed only with creator-level
      // negative coverage across independent fields; a single excerpt is
      // recorded honestly as insufficient coverage.
      terminalNegativeSufficiency: rejected && terminalNegativeCoverage
        ? {
          status: 'SUFFICIENT',
          creatorLevelCoverage: true,
          // Actual distinct independent-source count that satisfied the
          // gate (>=2 by construction), so the audit matches the decision.
          independentSourceFamilies: unifiedIndependentCitationSources(supporting),
          independentObservations: evidence.length,
          reasonCodes: ['UNIFIED_EVALUATION_NEGATIVE_COVERAGE'],
        }
        : {
          status: 'INSUFFICIENT',
          creatorLevelCoverage: false,
          independentSourceFamilies: 0,
          independentObservations: 0,
          reasonCodes: [`${reasonCode}_NOT_TERMINAL_NEGATIVE`],
        },
    },
    timestamp,
    decisionPolicy: {
      version: versionTag,
      tradingProbability: effectiveStatus === 'TRADING_CONFIRMED' ? confidence : Math.round(tradingProbability * 100),
      nonTradingProbability: effectiveStatus === 'NON_TRADING' ? confidence : Math.round((1 - tradingProbability) * 100),
      coverageConfidence: evidenceSufficiency === 'SUFFICIENT' ? 100 : 0,
      reasonCodes: [reasonCode, ...(providerUnavailable ? [ADJUDICATOR_DEFERRAL_REASON] : []), ...evaluation.reasonCodes].slice(0, 12),
    },
    classificationMethod: method,
    recognitionState: trading ? 'DECISIVE_TRADING' : rejected ? 'DECISIVE_NON_TRADING' : 'AMBIGUOUS_THIN',
    semanticPolicy: 'SKIP',
    providerCoverage: 1,
    evidenceCount: evidence.length,
    deterministicRouting: {
      version: versionTag,
      route: trading ? 'SEMANTIC_TRADING' : rejected ? 'SEMANTIC_NON_TRADING' : providerUnavailable ? 'ENRICH' : 'UNCERTAIN',
      fastTrack: false,
      semanticUsed: true,
      semanticAttempted: true,
      humanReview: providerUnavailable ? false : degraded,
      enrich: providerUnavailable,
      confidence,
      evidenceSufficiency,
      recognitionState: trading ? 'DECISIVE_TRADING' : rejected ? 'DECISIVE_NON_TRADING' : 'AMBIGUOUS_THIN',
      semanticPolicy: 'SKIP',
      fallbackReason: providerUnavailable ? ADJUDICATOR_DEFERRAL_REASON : null,
      reasonCodes: [reasonCode, ...(providerUnavailable ? [ADJUDICATOR_DEFERRAL_REASON] : []), ...evaluation.reasonCodes].slice(0, 12),
    },
  };
  const result: TradingClassificationResult = {
    status: effectiveStatus,
    confidenceScore: confidence,
    category,
    breakdown: {
      stage_a_score: confidence,
      consistency_ratio: 1,
      ai_reviewed: true,
      semantic_attempted: true,
      classification_method: method,
      ai_model: evaluation.model,
      confidence_basis: 'CALIBRATED',
      evidence_checksum: evaluation.evidenceChecksum,
      // The original admission provenance is preserved; the new evaluation is
      // recorded alongside it rather than overwriting the admission history.
      admission_decision: audit.originalAdmissionSource ? 'ADMIT' : undefined,
      admission_source: audit.originalAdmissionSource,
      admission_model: audit.originalAdmissionModel,
      admission_probability: audit.originalAdmissionProbability,
      admission_evidence_checksum: audit.originalAdmissionChecksum,
      admission_evaluated_at: audit.originalAdmissionEvaluatedAt,
      admission_supporting_evidence: audit.originalAdmissionCitations,
      classification_decision: evaluation.decision,
      classification_source: decisionSource,
      classification_model: evaluation.model,
      classification_probability: tradingProbability,
      classification_evidence_checksum: evaluation.evidenceChecksum,
      classification_evaluated_at: evaluation.createdAt,
      reasoning: [
        `${sourceLabel} classification-time evaluation on ${evaluation.reused ? 'persisted' : 'changed'} evidence checksum ${evaluation.evidenceChecksum}.`,
        `Decision ${evaluation.decision}; p_trading=${tradingProbability.toFixed(3)}, p_activity=${evaluation.activityProbability.toFixed(3)}.`,
        ...evaluation.reasonCodes.slice(0, 8),
      ],
    },
  };
  return { result, decision, input };
}

export function unifiedClassificationStatus(evaluation: UnifiedEvaluation): 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN' {
  if (evaluation.decision === 'ADMIT'
    && evaluation.citations.some(citation => isRelevanceBearingQuote(citation.quote))) return 'TRADING_CONFIRMED';
  if (evaluation.decision === 'REJECT'
    && unifiedTerminalNegativeCoverage(evaluation.citations)) return 'NON_TRADING';
  return 'UNCERTAIN';
}
