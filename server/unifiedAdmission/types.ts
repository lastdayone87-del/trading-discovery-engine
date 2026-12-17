import type { AdmissionEvidence, SemanticCitation } from '../channelAdmission/types';
import type { RawChannelInput } from '../evidenceEngine/types';

export const UNIFIED_ADMISSION_POLICY_VERSION = 'unified-admission-v1';
export const UNIFIED_ADMISSION_PROMPT_VERSION = 'unified-admission-v1';

export type UnifiedDecision = 'ADMIT' | 'REJECT' | 'UNCERTAIN';

export type UnifiedDecisionSource = 'GEMINI_DECISION_2' | 'GLYPH_CLUSTER';

export type UnifiedEvidenceInput = AdmissionEvidence | RawChannelInput;

/** Symmetric, creator-owned evidence projection shared by Admission and Classification. */
export interface CanonicalEvidenceSnapshot {
  channelId: string;
  channelName: string;
  description: string;
  links: string[];
  playlists: Array<{ name: string; description: string }>;
  videos: Array<{ title: string; description: string }>;
}

export interface UnifiedProviderResult {
  ok: true;
  source: UnifiedDecisionSource;
  model: string;
  provider: string;
  probability: number;
  /** Probability that the evidence contains substantive trading/investing activity. */
  activityProbability: number;
  /** Category guard probabilities (null when the provider does not return them). */
  categoryProbabilities: {
    generalNewsOrEntertainment: number | null;
    cryptoProjectOrTokenPromotion: number | null;
    makeMoneyOrGenericBusinessPromotion: number | null;
    personalFinanceWithoutInvestingEducation: number | null;
  };
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  raw?: unknown;
}

export interface UnifiedProviderFailure {
  ok: false;
  source: UnifiedDecisionSource;
  errorCode: string;
  retryable: boolean;
  latencyMs: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
}

export type UnifiedProviderOutcome = UnifiedProviderResult | UnifiedProviderFailure;

export interface UnifiedSecondOpinion {
  source: 'GLYPH_CLUSTER';
  model: string;
  probability: number;
  decision: UnifiedDecision;
  reasonCodes: string[];
  latencyMs: number;
  errorCode?: string;
}

export interface UnifiedEvaluation {
  evaluationKey: string;
  channelId: string;
  evidenceChecksum: string;
  policyVersion: string;
  promptVersion: string;
  decision: UnifiedDecision;
  source: UnifiedDecisionSource;
  model: string;
  provider: string;
  probability: number;
  activityProbability: number;
  citations: SemanticCitation[];
  reasonCodes: string[];
  secondOpinion: UnifiedSecondOpinion | null;
  evidenceSnapshot: CanonicalEvidenceSnapshot;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
  /** True when a persisted evaluation for the same checksum was reused. */
  reused: boolean;
}

export interface UnifiedEvaluationDeps {
  readEvaluation?: (evaluationKey: string) => Promise<UnifiedEvaluation | null>;
  writeEvaluation?: (evaluation: UnifiedEvaluation) => Promise<void>;
  reserveModelCall?: (input: {
    role: 'PRIMARY' | 'SECOND';
    provider: string;
    model: string;
    channelId: string;
    evidenceChecksum: string;
    requestMetadata: Record<string, unknown>;
  }) => Promise<string | null>;
  completeModelCall?: (input: {
    id: string;
    outcome: 'SUCCESS' | 'ERROR' | 'RATE_LIMITED' | 'SKIPPED';
    latencyMs: number;
    inputTokens?: number | null;
    outputTokens?: number | null;
    errorCode?: string | null;
  }) => Promise<void>;
  callDecision2?: (input: { text: string; channelId: string; checksum: string }) => Promise<UnifiedProviderOutcome>;
  callGlyph?: (input: { text: string; channelId: string; checksum: string }) => Promise<UnifiedProviderOutcome>;
  now?: () => number;
}

export interface UnifiedAdmissionMetrics {
  windowHours: number;
  total: number;
  decisions: Record<string, number>;
  sources: Record<string, number>;
  errors: number;
  reused: number;
  /** Process-local request/cache-hit counters since the last restart. */
  requests: number;
  averageLatencyMs: number | null;
}
