import type { EvidenceItem, RawChannelInput, VerificationDecision } from '../evidenceEngine/types';
import type { TradingClassificationResult } from '../../src/types';
import { GLM_BATCH_PENDING_REASON, GLM_MODEL_VERSION_DEFAULT, GLM_PROMPT_VERSION } from './policy';

export const GLM_CASCADE_DIRECT_METHOD = 'GLM_CASCADE_DIRECT';
export const GLM_BATCH_PENDING_METHOD = 'GLM_BATCH_PENDING';

function baseDecisionShell(
  input: RawChannelInput,
  args: {
    status: 'TRADING_CONFIRMED' | 'UNCERTAIN';
    confidence: number;
    evidence: EvidenceItem;
    semanticPolicy: 'SKIP' | 'BOUNDED_WAIT';
    routingRoute: 'SEMANTIC_TRADING' | 'ENRICH';
    reasonCodes: string[];
    versionTag: string;
    fact: string;
    provider?: EvidenceItem['source'];
  },
): { result: TradingClassificationResult; decision: VerificationDecision; input: RawChannelInput } {
  const trading = args.status === 'TRADING_CONFIRMED';
  const timestamp = args.evidence.timestamp;
  const decision: VerificationDecision = {
    status: args.status,
    confidenceScore: args.confidence,
    category: trading ? 'General Trading' : 'Uncertain',
    multiVideoConsistencyRatio: 1,
    positiveEvidence: trading ? [args.evidence] : [],
    negativeEvidence: [],
    totalPositiveWeight: trading ? args.evidence.finalWeight : 0,
    totalNegativeWeight: 0,
    countryContextUsed: {
      country: input.country || 'UNKNOWN',
      language: input.detected_languages?.[0]?.language || 'UNKNOWN',
      matchedTerms: trading ? ['glm_cascade_t'] : [],
      matchedNegativeTerms: [],
    },
    versions: {
      evidenceEngineVersion: args.versionTag,
      decisionEngineVersion: args.versionTag,
      scoringEngineVersion: args.versionTag,
      knowledgePackVersion: args.versionTag,
      geminiModelVersion: 'none',
    },
    mathematicalJustification: args.fact,
    evidenceCollection: {
      // Parked channels have no decision evidence yet: never SUFFICIENT.
      sufficiency: trading ? 'SUFFICIENT' : 'INSUFFICIENT',
      sparseMetadata: false,
      degraded: false,
      fieldsPresent: [trading ? 'glm_cascade_evidence' : 'glm_batch_pending'],
      reasonCodes: args.reasonCodes,
      providers: [{
        provider: args.provider || (trading ? 'glm_cascade' : 'glm_lane'),
        availability: 'AVAILABLE',
        evidenceCount: 1,
        outcome: trading ? 'EXECUTED_WITH_EVIDENCE' : 'NOT_APPLICABLE',
        reasonCodes: args.reasonCodes,
      }],
      terminalNegativeSufficiency: {
        status: 'INSUFFICIENT',
        creatorLevelCoverage: false,
        independentSourceFamilies: 0,
        independentObservations: 0,
        reasonCodes: trading ? ['GLM_CASCADE_NOT_TERMINAL_NEGATIVE'] : ['GLM_BATCH_PENDING_NOT_TERMINAL'],
      },
    },
    timestamp,
    decisionPolicy: {
      version: args.versionTag,
      tradingProbability: trading ? args.confidence : 50,
      nonTradingProbability: trading ? 100 - args.confidence : 50,
      coverageConfidence: trading ? 100 : 0,
      reasonCodes: args.reasonCodes,
    },
    classificationMethod: trading ? GLM_CASCADE_DIRECT_METHOD : GLM_BATCH_PENDING_METHOD,
    recognitionState: trading ? 'DECISIVE_TRADING' : 'INSUFFICIENT',
    semanticPolicy: args.semanticPolicy,
    providerCoverage: trading ? 1 : 0,
    evidenceCount: 1,
    deterministicRouting: {
      version: args.versionTag,
      route: args.routingRoute,
      fastTrack: trading,
      // GLM verdicts ARE cloud semantic calls (async batch): report usage so
      // resolution monitoring attributes them; parked rows spend none.
      semanticUsed: trading,
      semanticAttempted: trading,
      humanReview: false,
      enrich: !trading,
      confidence: args.confidence,
      evidenceSufficiency: trading ? 'SUFFICIENT' : 'INSUFFICIENT',
      recognitionState: trading ? 'DECISIVE_TRADING' : 'INSUFFICIENT',
      semanticPolicy: args.semanticPolicy,
      fallbackReason: trading ? null : args.reasonCodes[0],
      reasonCodes: args.reasonCodes,
    },
  };
  const result: TradingClassificationResult = {
    status: args.status,
    confidenceScore: args.confidence,
    category: decision.category,
    breakdown: {
      stage_a_score: args.confidence,
      consistency_ratio: 1,
      ai_reviewed: trading,
      classification_method: trading ? GLM_CASCADE_DIRECT_METHOD : GLM_BATCH_PENDING_METHOD,
      confidence_basis: 'HEURISTIC',
      reasoning: [args.fact],
    },
  };
  return { result, decision, input };
}

/** GLM T-verdict direct classification. GLM N/U verdicts never reach this builder. */
export function buildGlmDirectClassification(
  input: RawChannelInput,
  record: { evidenceChecksum: string; modelVersion: string; promptVersion?: string; overflow?: boolean },
): { result: TradingClassificationResult; decision: VerificationDecision; input: RawChannelInput } {
  const versionTag = record.overflow ? 'pollinations-overflow-direct-v1' : 'glm-cascade-direct-v1';
  const provider = record.overflow ? 'pollinations_overflow' : 'glm_cascade';
  const timestamp = new Date().toISOString();
  const confidence = 85;
  const evidence: EvidenceItem = {
    id: 'glm-cascade-direct-1',
    source: provider as EvidenceItem['source'],
    polarity: 'POSITIVE',
    category: 'METHODOLOGY_CONCEPT',
        fact: record.overflow
      ? `Pollinations overflow (C2 strict, T-only; GLM 1305-exhausted batch) verdict TRADING_CONFIRMED for evidence ${record.evidenceChecksum.slice(0, 12)}.`
      : `GLM cascade (few-shot batch-50, T-only) verdict TRADING_CONFIRMED for evidence ${record.evidenceChecksum.slice(0, 12)}.`,
    rawMatches: ['glm_cascade_t'],
    confidence,
    reliability: 'HIGH',
    reliabilityMultiplier: 1,
    rawWeight: 1,
    finalWeight: confidence / 100,
    provenance: {
      provider: provider as EvidenceItem['provenance']['provider'],
      type: 'glm_cascade_direct_decision',
      matchedTerm: 'T',
      sourceRef: `glm_cascade:${record.evidenceChecksum.slice(0, 12)}`,
      semantic: {
        modelVersion: record.modelVersion,
        promptVersion: record.promptVersion || GLM_PROMPT_VERSION,
        featureVersion: versionTag,
        calibrationVersion: versionTag,
        taxonomyLabel: 'ACTIVE_TRADING',
        rawConfidence: confidence,
        calibratedConfidence: confidence,
        detectedLanguages: [],
        reasonCodes: ['GLM_T_VERDICT'],
      },
    },
    timestamp,
  };
  return baseDecisionShell(input, {
    provider: provider as EvidenceItem['source'],
    status: 'TRADING_CONFIRMED',
    confidence,
    evidence,
    semanticPolicy: 'SKIP',
    routingRoute: 'SEMANTIC_TRADING',
    reasonCodes: ['GLM_T_VERDICT'],
    versionTag,
    fact: record.overflow
      ? 'Pollinations overflow T-only verdict (GLM 1305-exhausted batch) via async cloud batch.'
      : 'GLM cascade T-only verdict via async cloud batch (few-shot/batch-50).',
  });
}

/**
 * Parked classification while the channel waits for its GLM batch. The
 * pipeline's GLM park return intercepts this before any enrichment/review
 * materialization; the GLM lane owns the wakeup via its handoff job.
 */
export function buildGlmParkedClassification(
  input: RawChannelInput,
  modelVersion: string = GLM_MODEL_VERSION_DEFAULT,
): { result: TradingClassificationResult; decision: VerificationDecision; input: RawChannelInput } {
  const versionTag = 'glm-cascade-pending-v1';
  const timestamp = new Date().toISOString();
  const evidence: EvidenceItem = {
    id: 'glm-batch-pending-1',
    source: 'glm_lane',
    polarity: 'POSITIVE',
    category: 'METHODOLOGY_CONCEPT',
    fact: 'Channel queued for GLM few-shot/batch-50 cascade classification; awaiting batch.',
    rawMatches: ['glm_batch_pending'],
    confidence: 50,
    reliability: 'HIGH',
    reliabilityMultiplier: 1,
    rawWeight: 1,
    finalWeight: 0,
    provenance: {
      provider: 'glm_lane',
      type: 'glm_batch_pending',
      matchedTerm: GLM_BATCH_PENDING_REASON,
      sourceRef: 'glm_lane:batch_pending',
      semantic: {
        modelVersion,
        promptVersion: GLM_PROMPT_VERSION,
        featureVersion: versionTag,
        calibrationVersion: versionTag,
        taxonomyLabel: 'OTHER',
        rawConfidence: 50,
        calibratedConfidence: 50,
        detectedLanguages: [],
        reasonCodes: [GLM_BATCH_PENDING_REASON],
      },
    },
    timestamp,
  };
  return baseDecisionShell(input, {
    status: 'UNCERTAIN',
    confidence: 50,
    evidence,
    semanticPolicy: 'BOUNDED_WAIT',
    routingRoute: 'ENRICH',
    reasonCodes: [GLM_BATCH_PENDING_REASON],
    versionTag,
    fact: 'Parked for GLM batch classification (async lane); discovery continues.',
  });
}
