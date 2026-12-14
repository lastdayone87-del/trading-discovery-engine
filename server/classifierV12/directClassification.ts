import type { EvidenceItem, RawChannelInput, VerificationDecision } from '../evidenceEngine/types';
import type { TradingClassificationResult } from '../../src/types';
import { CLASSIFIER_V12_SOURCE_PICKLE_SHA256, CLASSIFIER_V12_TAU_T, CLASSIFIER_V12_VERSION } from './scorer';

export const CLASSIFIER_V12_DIRECT_METHOD = 'CLASSIFIER_V12_DIRECT';

/**
 * Build a first-class TRADING_CONFIRMED classification from a frozen v12
 * auto-T decision (pT >= tau). Mirrors the Qwen direct builder so the result
 * flows through the normal pipeline gates; no cloud semantic call is spent.
 * v12 has NO non-trading authority: this builder only ever emits TC.
 */
export function buildClassifierV12DirectClassification(
  input: RawChannelInput,
  scores: { pT: number; pN: number; pA: number },
  threshold: number = CLASSIFIER_V12_TAU_T,
): { result: TradingClassificationResult; decision: VerificationDecision; input: RawChannelInput } {
  const thresholdText = threshold.toFixed(2);
  const versionTag = 'classifier-v12-direct-v1';
  const timestamp = new Date().toISOString();
  const confidence = Math.max(70, Math.min(99, Math.round(scores.pT * 100)));
  const evidence: EvidenceItem[] = [{
    id: 'classifier-v12-direct-1',
    source: 'classifier_v12',
    polarity: 'POSITIVE',
    category: 'METHODOLOGY_CONCEPT',
    fact: `Frozen v12 local classifier auto-T decision (pT=${scores.pT.toFixed(4)} >= ${thresholdText}) found trading focus.`,
    rawMatches: ['classifier_v12_auto_t'],
    confidence,
    reliability: 'HIGH',
    reliabilityMultiplier: 1,
    rawWeight: 1,
    finalWeight: confidence / 100,
    provenance: {
      provider: 'classifier_v12',
      type: 'classifier_v12_direct_decision',
      matchedTerm: `pT>=${thresholdText}`,
      sourceRef: `classifier_v12:${CLASSIFIER_V12_SOURCE_PICKLE_SHA256.slice(0, 12)}`,
      semantic: {
        modelVersion: CLASSIFIER_V12_VERSION,
        promptVersion: versionTag,
        featureVersion: versionTag,
        calibrationVersion: versionTag,
        taxonomyLabel: 'ACTIVE_TRADING',
        rawConfidence: confidence,
        calibratedConfidence: confidence,
        detectedLanguages: [],
        reasonCodes: ['CLASSIFIER_V12_AUTO_T'],
      },
    },
    timestamp,
  }];
  const decision: VerificationDecision = {
    status: 'TRADING_CONFIRMED',
    confidenceScore: confidence,
    category: 'General Trading',
    multiVideoConsistencyRatio: 1,
    positiveEvidence: evidence,
    negativeEvidence: [],
    totalPositiveWeight: evidence[0].finalWeight,
    totalNegativeWeight: 0,
    countryContextUsed: {
      country: input.country || 'UNKNOWN',
      language: input.detected_languages?.[0]?.language || 'UNKNOWN',
      matchedTerms: ['classifier_v12_auto_t'],
      matchedNegativeTerms: [],
    },
    versions: {
      evidenceEngineVersion: versionTag,
      decisionEngineVersion: versionTag,
      scoringEngineVersion: versionTag,
      knowledgePackVersion: versionTag,
      geminiModelVersion: 'none',
    },
    mathematicalJustification: `Frozen v12 local classifier auto-T decision (pT>=${thresholdText}); no cloud semantic call spent.`,
    evidenceCollection: {
      sufficiency: 'SUFFICIENT',
      sparseMetadata: false,
      degraded: false,
      fieldsPresent: ['classifier_v12_evidence'],
      reasonCodes: ['CLASSIFIER_V12_AUTO_T'],
      providers: [{
        provider: 'classifier_v12',
        availability: 'AVAILABLE',
        evidenceCount: evidence.length,
        outcome: 'EXECUTED_WITH_EVIDENCE',
        reasonCodes: ['CLASSIFIER_V12_AUTO_T'],
      }],
      terminalNegativeSufficiency: {
        status: 'INSUFFICIENT',
        creatorLevelCoverage: false,
        independentSourceFamilies: 0,
        independentObservations: 0,
        reasonCodes: ['CLASSIFIER_V12_NOT_TERMINAL_NEGATIVE'],
      },
    },
    timestamp,
    decisionPolicy: {
      version: versionTag,
      tradingProbability: confidence,
      nonTradingProbability: 100 - confidence,
      coverageConfidence: 100,
      reasonCodes: ['CLASSIFIER_V12_AUTO_T'],
    },
    classificationMethod: CLASSIFIER_V12_DIRECT_METHOD,
    recognitionState: 'DECISIVE_TRADING',
    semanticPolicy: 'SKIP',
    providerCoverage: 1,
    evidenceCount: evidence.length,
    deterministicRouting: {
      version: versionTag,
      // Local scorer spends no cloud semantic call: never claim usage.
      route: 'DETERMINISTIC_TRADING',
      fastTrack: true,
      semanticUsed: false,
      semanticAttempted: false,
      humanReview: false,
      enrich: false,
      confidence,
      evidenceSufficiency: 'SUFFICIENT',
      recognitionState: 'DECISIVE_TRADING',
      semanticPolicy: 'SKIP',
      fallbackReason: null,
      reasonCodes: ['CLASSIFIER_V12_AUTO_T'],
    },
  };
  const result: TradingClassificationResult = {
    status: 'TRADING_CONFIRMED',
    confidenceScore: confidence,
    category: 'General Trading',
    breakdown: {
      stage_a_score: confidence,
      consistency_ratio: 1,
      // Local scorer served no semantic evidence: never claim AI review.
      ai_reviewed: false,
      classification_method: CLASSIFIER_V12_DIRECT_METHOD,
      confidence_basis: 'HEURISTIC',
      reasoning: [
        `Classifier v12 direct auto-T (pT=${scores.pT.toFixed(4)}).`,
        'Trading signals: classifier_v12_auto_t.',
      ],
    },
  };
  return { result, decision, input };
}
