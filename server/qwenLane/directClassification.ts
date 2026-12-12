import type { EvidenceItem, RawChannelInput, VerificationDecision } from '../evidenceEngine/types';
import type { TradingClassificationResult } from '../../src/types';
import { QWEN_PROMPT_VERSION, type QwenParsed, type QwenRouteAction } from './policy';

export interface QwenDirectRecord {
  status: 'TRADING_CONFIRMED' | 'NON_TRADING';
  stratumKey: string;
  modelVersion: string;
  promptVersion?: string;
  parsed: QwenParsed;
}

/**
 * Build a first-class classification result from a validated direct Qwen
 * decision, mirroring the admission-confirmation shortcut. The decision still
 * flows through the normal pipeline gates (country, Discord, quality) after
 * this point; no cloud semantic call is spent.
 */
export function buildQwenDirectClassification(
  input: RawChannelInput,
  record: QwenDirectRecord,
): { result: TradingClassificationResult; decision: VerificationDecision; input: RawChannelInput } {
  const versionTag = 'qwen-direct-v1';
  const timestamp = new Date().toISOString();
  const confidence = 90;
  const trading = record.status === 'TRADING_CONFIRMED';
  const signals = trading ? record.parsed.financeSignals : record.parsed.counterSignals;
  const evidence: EvidenceItem[] = [{
    id: `qwen-direct-1`,
    source: 'qwen_semantic',
    polarity: trading ? 'POSITIVE' : 'NEGATIVE',
    category: trading ? 'METHODOLOGY_CONCEPT' : 'IRRELEVANT_DOMAIN',
    fact: trading
      ? `Qwen direct classification (validated stratum ${record.stratumKey}) found trading focus: ${signals.join(', ') || record.parsed.primaryFocus}.`
      : `Qwen direct classification (validated stratum ${record.stratumKey}) found non-trading focus: ${record.parsed.primaryFocus}.`,
    rawMatches: signals.length ? signals : [record.parsed.primaryFocus],
    confidence,
    reliability: 'HIGH',
    reliabilityMultiplier: 1,
    rawWeight: 1,
    finalWeight: confidence / 100,
    provenance: {
      provider: 'qwen_semantic',
      type: 'qwen_direct_decision',
      matchedTerm: record.parsed.primaryFocus,
      sourceRef: `qwen_direct:${record.stratumKey}`,
      semantic: {
        modelVersion: record.modelVersion,
        promptVersion: record.promptVersion || QWEN_PROMPT_VERSION,
        featureVersion: versionTag,
        calibrationVersion: versionTag,
        taxonomyLabel: trading ? 'ACTIVE_TRADING' : 'UNRELATED',
        rawConfidence: record.parsed.confidence ?? confidence,
        calibratedConfidence: confidence,
        detectedLanguages: [],
        reasonCodes: ['QWEN_DIRECT_CONFIRMED'],
      },
    },
    timestamp,
  }];
  const categoryByFocus: Record<string, string> = {
    INVESTING_EDUCATION: 'Investing',
    PERSONAL_FINANCE: 'General Finance',
    BUSINESS_GENERAL: 'General Finance',
    MARKET_ANALYSIS: 'Market Structure',
    MARKET_NEWS: 'Macro',
    PLATFORM_BROKER: 'Prop Firm',
    SIGNALS_COMMUNITY: 'General Trading',
    LIVE_TRADING: 'General Trading',
    TRADING_EDUCATION: 'General Trading',
  };
  const category = trading ? (categoryByFocus[record.parsed.primaryFocus] || 'General Trading') : 'Non-Trading';
  const decision: VerificationDecision = {
    status: record.status,
    confidenceScore: confidence,
    category,
    multiVideoConsistencyRatio: 1,
    positiveEvidence: trading ? evidence : [],
    negativeEvidence: trading ? [] : evidence,
    totalPositiveWeight: trading ? evidence[0].finalWeight : 0,
    totalNegativeWeight: trading ? 0 : evidence[0].finalWeight,
    countryContextUsed: {
      country: input.country || 'UNKNOWN',
      language: input.detected_languages?.[0]?.language || 'UNKNOWN',
      matchedTerms: trading ? signals : [],
      matchedNegativeTerms: trading ? [] : signals,
    },
    versions: {
      evidenceEngineVersion: versionTag,
      decisionEngineVersion: versionTag,
      scoringEngineVersion: versionTag,
      knowledgePackVersion: versionTag,
      geminiModelVersion: 'none',
    },
    mathematicalJustification: `Validated direct Qwen decision (${record.stratumKey}) via local classification engine; no cloud semantic call spent.`,
    evidenceCollection: {
      sufficiency: 'SUFFICIENT',
      sparseMetadata: false,
      degraded: false,
      fieldsPresent: ['qwen_direct_evidence'],
      reasonCodes: ['QWEN_DIRECT_CONFIRMED'],
      providers: [{
        provider: 'qwen_semantic',
        availability: 'AVAILABLE',
        evidenceCount: evidence.length,
        outcome: 'EXECUTED_WITH_EVIDENCE',
        reasonCodes: ['QWEN_DIRECT_CONFIRMED'],
      }],
      terminalNegativeSufficiency: trading
        ? {
          status: 'INSUFFICIENT',
          creatorLevelCoverage: false,
          independentSourceFamilies: 0,
          independentObservations: 0,
          reasonCodes: ['QWEN_DIRECT_NOT_TERMINAL_NEGATIVE'],
        }
        : record.parsed.citedRefs.length > 0 ? {
          status: 'SUFFICIENT',
          creatorLevelCoverage: true,
          independentSourceFamilies: 1,
          independentObservations: evidence[0].rawMatches.length,
          reasonCodes: ['QWEN_DIRECT_NEGATIVE_COVERAGE'],
        } : {
          status: 'INSUFFICIENT',
          creatorLevelCoverage: false,
          independentSourceFamilies: 0,
          independentObservations: 0,
          reasonCodes: ['QWEN_DIRECT_UNCITED_NEGATIVE'],
        },
    },
    timestamp,
    decisionPolicy: {
      version: versionTag,
      tradingProbability: trading ? confidence : 100 - confidence,
      nonTradingProbability: trading ? 100 - confidence : confidence,
      coverageConfidence: 100,
      reasonCodes: ['QWEN_DIRECT_CONFIRMED'],
    },
    classificationMethod: 'QWEN_DIRECT',
    recognitionState: trading ? 'DECISIVE_TRADING' : 'DECISIVE_NON_TRADING',
    semanticPolicy: 'SKIP',
    providerCoverage: 1,
    evidenceCount: evidence.length,
    deterministicRouting: {
      version: versionTag,
      route: trading ? 'SEMANTIC_TRADING' : 'SEMANTIC_NON_TRADING',
      fastTrack: true,
      semanticUsed: true,
      semanticAttempted: true,
      humanReview: false,
      enrich: false,
      confidence,
      evidenceSufficiency: 'SUFFICIENT',
      recognitionState: trading ? 'DECISIVE_TRADING' : 'DECISIVE_NON_TRADING',
      semanticPolicy: 'SKIP',
      fallbackReason: null,
      reasonCodes: ['QWEN_DIRECT_CONFIRMED'],
    },
  };
  const result: TradingClassificationResult = {
    status: record.status,
    confidenceScore: confidence,
    category,
    breakdown: {
      stage_a_score: confidence,
      consistency_ratio: 1,
      ai_reviewed: true,
      classification_method: 'QWEN_DIRECT',
      confidence_basis: 'HEURISTIC',
      reasoning: [
        `Qwen direct classification (${record.modelVersion}) in validated stratum ${record.stratumKey}.`,
        trading ? `Trading signals: ${signals.join(', ') || 'primary trading focus'}.` : `Non-trading focus: ${record.parsed.primaryFocus}.`,
      ],
    },
  };
  return { result, decision, input };
}

export function qwenActionToStatus(action: QwenRouteAction): 'TRADING_CONFIRMED' | 'NON_TRADING' | null {
  if (action === 'DIRECT_TRADING') return 'TRADING_CONFIRMED';
  if (action === 'DIRECT_NON_TRADING') return 'NON_TRADING';
  return null;
}
