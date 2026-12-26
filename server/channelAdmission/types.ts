import type { DiscoverySource } from '../../src/types';
import type { DiscoveredChannelRaw } from '../youtube';

export type AdmissionMode = 'ACTIVE' | 'OFF';

export type AdmissionStatus =
  | 'PENDING'
  | 'VERIFYING'
  | 'WAITING_EVIDENCE'
  | 'PROVIDER_DEFERRED'
  | 'NEEDS_REVIEW'
  | 'ADMITTED'
  | 'ADMITTED_AMBIGUOUS'
  | 'REJECTED_UNRELATED'
  | 'REJECTED_COUNTRY'
  | 'EXPIRED_MISSING_EVIDENCE'
  | 'SKIPPED_LOW_AUDIENCE';

/**
 * Terminal admission outcomes. Rejected and review outcomes must not reopen
 * verification or enrichment; admitted outcomes may be resumed only to repair
 * an interrupted channel/classification side effect.
 */
export const TERMINAL_ADMISSION_STATUSES: readonly AdmissionStatus[] = [
  'REJECTED_UNRELATED',
  'REJECTED_COUNTRY',
  'EXPIRED_MISSING_EVIDENCE',
  'SKIPPED_LOW_AUDIENCE',
  'NEEDS_REVIEW',
  'ADMITTED',
  'ADMITTED_AMBIGUOUS',
];

export function isTerminalAdmissionStatus(status: AdmissionStatus | string): boolean {
  return TERMINAL_ADMISSION_STATUSES.includes(status as AdmissionStatus);
}

/**
 * Outcomes that are finished without an admitted channel. Rediscovery must
 * neither reopen verification nor spend AI/enrichment on them.
 */
export const REJECTED_ADMISSION_STATUSES: readonly AdmissionStatus[] = [
  'REJECTED_UNRELATED',
  'REJECTED_COUNTRY',
  'EXPIRED_MISSING_EVIDENCE',
  'SKIPPED_LOW_AUDIENCE',
  'NEEDS_REVIEW',
];

export function isRejectedAdmissionStatus(status: AdmissionStatus | string): boolean {
  return REJECTED_ADMISSION_STATUSES.includes(status as AdmissionStatus);
}

export function isRetryableAdmissionStatus(status: AdmissionStatus | string): boolean {
  return status === 'PENDING' || status === 'VERIFYING'
    || status === 'WAITING_EVIDENCE' || status === 'PROVIDER_DEFERRED';
}

export function isWaitingAdmissionStatus(status: AdmissionStatus | string): boolean {
  return status === 'WAITING_EVIDENCE' || status === 'PROVIDER_DEFERRED';
}
/**
 * Provider/budget waits are infrastructure, not evidence attempts. This shape
 * is shared by every provider-deferred update so the invariant is directly
 * testable: status changed, attempts unchanged, expiry cleared.
 */
export function providerDeferredCandidateFields(attempts: number): {
  status: 'PROVIDER_DEFERRED';
  attempts: number;
  expiresAt: null;
} {
  return { status: 'PROVIDER_DEFERRED', attempts: Number(attempts || 0), expiresAt: null };
}

export type AdmissionRediscoveryDisposition =
  | 'TERMINAL'
  | 'ACTIVE_JOB'
  | 'RESUME_ADMITTED'
  | 'ENQUEUE';

/**
 * Single decision point for rediscovering a channel that already has an
 * admission candidate. Callers perform the side effect only for the returned
 * disposition, so an active job or terminal outcome can never enqueue or
 * re-verify the same creator.
 */
export function admissionRediscoveryDisposition(
  status: AdmissionStatus | string,
  hasActiveJob: boolean,
): AdmissionRediscoveryDisposition {
  if (isRejectedAdmissionStatus(status)) return 'TERMINAL';
  if (hasActiveJob) return 'ACTIVE_JOB';
  if (status === 'ADMITTED' || status === 'ADMITTED_AMBIGUOUS') return 'RESUME_ADMITTED';
  return 'ENQUEUE';
}

export type AdmissionDecision =
  | 'ADMIT'
  | 'ADMIT_AMBIGUOUS'
  | 'REJECT_UNRELATED'
  | 'REJECT_NON_TRADING'
  | 'REJECT_COUNTRY'
  | 'HOLD_MISSING_EVIDENCE'
  | 'PROVIDER_DEFERRED'
  | 'NEEDS_REVIEW'
  | 'SKIP_LOW_AUDIENCE';

export interface AdmissionVideo {
  videoId?: string;
  title: string;
  description: string;
  publishedAt?: string;
}

export interface AdmissionEvidence {
  channelId: string;
  channelName: string;
  youtubeUrl: string;
  description: string;
  links: string[];
  country?: string;
  declaredLanguage?: string;
  subscriberCount?: string;
  videos: AdmissionVideo[];
  /** Creator playlists; stage-2 acquisition only, never a substitute for videos. */
  playlists?: Array<{ id?: string; name: string; description?: string }>;
  /** Platform topic metadata (topicDetails); not creator-owned evidence. */
  topics?: string[];
  matchedDocument?: Record<string, unknown>;
  relationshipProvenance?: Record<string, unknown>;
  query?: string;
  queryId?: number;
  queryRunId?: string;
  pageNumber?: number;
  resultRank?: number;
  source: DiscoverySource;
  targetCountry: string;
  evidenceCoverage: 'COMPLETE' | 'PARTIAL';
  /** Which creator-owned sample kind was acquired (video, playlist, metadata only, or none). */
  evidenceSample?: 'VIDEO_SAMPLE' | 'PLAYLIST_SAMPLE' | 'METADATA_ONLY' | 'NONE';
  /** Acquisition stage that produced this snapshot. */
  evidenceStage?: 1 | 2 | 3;
  /** True only when About/links were acquired authoritatively without truncation. */
  aboutEvidenceAuthoritative?: boolean;
  /** ISO timestamp when authoritative About/links evidence was observed. */
  aboutEvidenceObservedAt?: string;
  fetchedAt: string;
  failureReason?: string;
}

export interface SemanticCitation {
  field: 'channel_name' | 'bio' | 'video_title' | 'video_description' | 'playlist_name' | 'playlist_description' | 'link';
  index?: number;
  quote: string;
  supports: 'TRADING' | 'UNRELATED' | 'FINANCE_ADJACENT';
}

export interface SemanticJudgment {
  mainSubject: 'TRADING' | 'FINANCE_ADJACENT' | 'UNRELATED' | 'MIXED' | 'UNKNOWN';
  tradingFocus: number;
  unrelatedDomains: Array<{ domain: string; confidence: number }>;
  incidentalTradingMentions: Array<{ field: string; index?: number; quote: string }>;
  citations: SemanticCitation[];
  language?: string;
  explanation: string;
  model?: string;
  /** Provider that produced the decisive judgment (not inferred from the model name). */
  provider?: 'gemini_semantic' | 'groq_semantic' | 'gemini_free_semantic' | 'qwen_semantic' | 'gemini_decision2' | 'glyph_cluster' | 'glm_cascade';
  raw?: unknown;
}

export interface AdmissionPolicyResult {
  decision: AdmissionDecision;
  status: AdmissionStatus;
  reasonCodes: string[];
  rejected: boolean;
  admitted: boolean;
  hold: boolean;
  ambiguous: boolean;
  citationsValid: boolean;
  independentUnrelatedCitations: number;
  independentTradingCitations: number;
  effectiveRole?: 'PRIMARY' | 'SECOND';
  review?: boolean;
}

export interface AdmissionCandidateInput {
  candidate: DiscoveredChannelRaw;
  targetCountry: string;
  source: DiscoverySource;
  query?: string;
  queryId?: number;
  queryRunId?: string;
  discoveryJobId?: string;
  pageNumber?: number;
  resultRank?: number;
}

export interface AdmissionVerificationResult {
  channelId: string;
  channelName: string;
  decision: AdmissionDecision;
  status: AdmissionStatus;
  reasonCodes: string[];
  evidence: AdmissionEvidence;
  judgment?: SemanticJudgment;
  secondJudgment?: SemanticJudgment;
  decisionSource?: 'DETERMINISTIC' | 'SEMANTIC' | 'HUMAN' | 'CLASSIFIER_V12' | 'CLASSIFIER_V13' | 'QWEN' | 'GEMINI_DECISION_2' | 'GLYPH_CLUSTER' | 'GLM';
  deterministicRoute?: string | null;
  priority?: number;
  channelRecord?: unknown;
}
