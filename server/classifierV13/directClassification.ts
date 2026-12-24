import type { EvidenceItem, RawChannelInput, VerificationDecision } from '../evidenceEngine/types';
import type { TradingClassificationResult } from '../../src/types';
import { ADMISSION_V13_TAU_T, CLASSIFIER_V13_VERSION, type ClassifierV13Scores } from './scorer';

export const CLASSIFIER_V13_DIRECT_METHOD = 'CLASSIFIER_V13_DIRECT';

/**
 * Build a first-class TRADING_CONFIRMED classification from a local v13
 * auto-T decision (pT >= threshold). Mirrors the direct-builder contract so
 * the result flows through normal pipeline gates; no cloud semantic call is
 * spent and v13 has NO non-trading rejection authority (T-only).
 */
export function buildClassifierV13DirectClassification(
  input: RawChannelInput,
  scores: Pick<ClassifierV13Scores, 'pT' | 'pN' | 'pA' | 'version' | 'modelSha256'>,
  threshold: number = ADMISSION_V13_TAU_T,
): { result: TradingClassificationResult; decision: VerificationDecision; input: RawChannelInput } {
  const thresholdText = threshold.toFixed(2);
  const versionTag = 'classifier-v13-direct-v1';
  const modelVersion = scores.version || CLASSIFIER_V13_VERSION;
  const sourceRef = scores.modelSha256
    ? `classifier_v13:${scores.modelSha256.slice(0, 12)}`
    : `classifier_v13:${modelVersion}`;
  const timestamp = new Date().toISOString();
  const confidence = Math.max(0, Math.min(100, Math.round(scores.pT * 100)));
  const evidence: EvidenceItem[] = [{
    id: 'classifier-v13-direct-1',
    source: 'classifier_v13',
    polarity: 'POSITIVE',
    category: 'METHODOLOGY_CONCEPT',
    fact: `Local v13 classifier (me5-small INT8 + TF-IDF + domain cues) auto-T decision (pT=${scores.pT.toFixed(4)} >= ${thresholdText}) found trading focus.`,
    rawMatches: ['classifier_v13_auto_t'],
    confidence,
    reliability: 'HIGH',
    reliabilityMultiplier: 1,
    rawWeight: 1,
    finalWeight: confidence / 100,
    provenance: {
      provider: 'classifier_v13',
      type: 'classifier_v13_direct_decision',
      matchedTerm: `pT>=${thresholdText}`,
      sourceRef,
      semantic: {
        modelVersion,
        promptVersion: versionTag,
        featureVersion: versionTag,
        calibrationVersion: versionTag,
        taxonomyLabel: 'ACTIVE_TRADING',
        rawConfidence: confidence,
        calibratedConfidence: confidence,
        detectedLanguages: [],
        reasonCodes: ['CLASSIFIER_V13_AUTO_T'],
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
      matchedTerms: ['classifier_v13_auto_t'],
      matchedNegativeTerms: [],
    },
    versions: {
      evidenceEngineVersion: versionTag,
      decisionEngineVersion: versionTag,
      scoringEngineVersion: versionTag,
      knowledgePackVersion: versionTag,
      geminiModelVersion: 'none',
    },
    mathematicalJustification: `Local v13 classifier auto-T decision (pT>=${thresholdText}); no cloud semantic call spent.`,
    evidenceCollection: {
      sufficiency: 'SUFFICIENT',
      sparseMetadata: false,
      degraded: false,
      fieldsPresent: ['classifier_v13_evidence'],
      reasonCodes: ['CLASSIFIER_V13_AUTO_T'],
      providers: [{
        provider: 'classifier_v13',
        availability: 'AVAILABLE',
        evidenceCount: evidence.length,
        outcome: 'EXECUTED_WITH_EVIDENCE',
        reasonCodes: ['CLASSIFIER_V13_AUTO_T'],
      }],
      terminalNegativeSufficiency: {
        status: 'INSUFFICIENT',
        creatorLevelCoverage: false,
        independentSourceFamilies: 0,
        independentObservations: 0,
        reasonCodes: ['CLASSIFIER_V13_NOT_TERMINAL_NEGATIVE'],
      },
    },
    timestamp,
    decisionPolicy: {
      version: versionTag,
      tradingProbability: confidence,
      nonTradingProbability: 100 - confidence,
      coverageConfidence: 100,
      reasonCodes: ['CLASSIFIER_V13_AUTO_T'],
    },
    classificationMethod: CLASSIFIER_V13_DIRECT_METHOD,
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
      reasonCodes: ['CLASSIFIER_V13_AUTO_T'],
    },
  };
  const result: TradingClassificationResult = {
    status: 'TRADING_CONFIRMED',
    confidenceScore: confidence,
    category: 'General Trading',
    breakdown: {
      stage_a_score: confidence,
      consistency_ratio: 1,
      // Local scorer served no cloud semantic evidence: never claim AI review.
      ai_reviewed: false,
      classification_method: CLASSIFIER_V13_DIRECT_METHOD,
      confidence_basis: 'HEURISTIC',
      reasoning: [
        `Classifier v13 direct auto-T (pT=${scores.pT.toFixed(4)} >= ${thresholdText}).`,
        'Trading signals: classifier_v13_auto_t.',
      ],
    },
  };
  return { result, decision, input };
}
