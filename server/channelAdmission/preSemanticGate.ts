import {
  ADMISSION_V13_TAU_T,
  CLASSIFIER_V13_VERSION,
  classifierV13AdmissionThreshold,
  scoreClassifierV13Snapshot,
  type ClassifierV13Scores,
} from '../classifierV13/scorer';
import {
  hasBioOnlyTradingMismatch,
  hasChannelFinanceAdjacentWithoutDecisiveActiveTrading,
  videoStrongTradingShare,
} from './deterministic';
import { NARROW_FINANCE_SIGNALS } from '../semanticPrefilter';
import type { QwenDirectDecisionRow } from '../qwenLane/worker';
import type { QwenEvidenceSnapshot } from '../qwenLane/policy';
import type { VerificationDecision } from '../evidenceEngine/types';
import type { AdmissionEvidence } from './types';

/**
 * Unified pre-semantic gate for the admission front door (local v13 auto-T).
 *
 * Stage order:
 *   1. Deterministic clear-case (existing, caller)
 *   2. Qwen validated-direct LOOKUP (existing row only — no inference, ~1ms;
 *      protects Qwen's scarce NT authority before any T-only tier can fire)
 *   3. Evidence floor + standalone local v13 auto-T (me5-small INT8 + TF-IDF
 *      + C/V/U, NO v12). v13 already embeds bio-vs-video mismatch (C[17]/C[20]),
 *      vendor/hype (V), and URL-domain (U) cues; the narrower English Step A
 *      pre-block is intentionally NOT run ahead of v13 (it dropped 85 genuine
 *      pT>=0.93 T channels, -12.5 pts TPR, while blocking 0 FPs >=0.93 on
 *      holdouts).
 *   4. Semantic judge (existing Gemini/Groq/Decision-2 engine, caller)
 *
 * Single rollback kill switch: CLASSIFIER_V13_ADMISSION_ENABLED=false|0|off|no|disabled
 * rolls cleanly back to PASS -> semantic judge.
 */

export { ADMISSION_V13_TAU_T, CLASSIFIER_V13_VERSION, classifierV13AdmissionThreshold };

/**
 * Rollback kill switch for the admission v13 gate:
 * unset/blank = on; false/0/off/no/disabled = off.
 */
export function classifierV13AdmissionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.CLASSIFIER_V13_ADMISSION_ENABLED || '').trim().toLowerCase();
  return !['false', '0', 'off', 'no', 'disabled'].includes(value);
}

export function qwenDirectApplyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.QWEN_DIRECT_APPLY_ENABLED || '').trim().toLowerCase() === 'true';
}

/**
 * Evidence floor for the admission v13 gate: require at least one real title
 * or a substantive bio (>=200 chars) so name-only sparse channels always go
 * to the semantic judge.
 */
export function admissionV13EvidenceFloorMet(snapshot: QwenEvidenceSnapshot): boolean {
  const hasTitle = (snapshot.titles || []).some((title) => String(title || '').trim().length > 0);
  if (hasTitle) return true;
  return String(snapshot.description || '').trim().length >= 200;
}

/**
 * Diagnostic/test helper for Step A bio-vs-video and finance-adjacent checks.
 * Intentionally NOT invoked by `evaluatePreSemanticGate` ahead of v13 (see
 * module header comment for empirical holdout rationale).
 */
export function preSemanticStepAGuardReason(
  evidence?: AdmissionEvidence | null,
): 'BIO_ONLY_TRADING_MISMATCH' | 'FINANCE_ADJACENT_DEFERRED_TO_JUDGE' | null {
  if (!evidence) return null;
  if (hasChannelFinanceAdjacentWithoutDecisiveActiveTrading(evidence)) {
    return 'FINANCE_ADJACENT_DEFERRED_TO_JUDGE';
  }
  const { strongCount } = videoStrongTradingShare(evidence);
  if (hasBioOnlyTradingMismatch(evidence, strongCount)) {
    return 'BIO_ONLY_TRADING_MISMATCH';
  }
  return null;
}

export type PreSemanticGateOutcome =
  | { kind: 'PASS' }
  | { kind: 'QWEN_DIRECT'; row: QwenDirectDecisionRow }
  | { kind: 'V13_AUTO_T'; scores: ClassifierV13Scores; threshold: number };

export interface PreSemanticGateDeps {
  env?: NodeJS.ProcessEnv;
  /** Optional full admission evidence (supplies raw URL links for v13 U features). */
  evidence?: AdmissionEvidence | null;
  /** Validated Qwen direct lookup (latest row, checksum/matrix revalidated by caller deps). */
  lookupQwenDirect?: () => Promise<QwenDirectDecisionRow | null>;
  scoreV13?: (
    snapshot: QwenEvidenceSnapshot,
    links?: string[],
  ) => ClassifierV13Scores | Promise<ClassifierV13Scores>;
}

export async function evaluatePreSemanticGate(
  snapshot: QwenEvidenceSnapshot,
  deps: PreSemanticGateDeps = {},
): Promise<PreSemanticGateOutcome> {
  const env = deps.env || process.env;
  // Stage: Qwen validated-result lookup (no inference). Existing validated
  // rows — including the scarce NT authority — always win over T-only tiers.
  if (qwenDirectApplyEnabled(env) && deps.lookupQwenDirect) {
    // Lookup failures PROPAGATE: an unreadable Qwen store must never be
    // indistinguishable from "no NT row" with v13 about to fire. The caller
    // catches gate errors and falls through to the semantic judge.
    const row = await deps.lookupQwenDirect();
    if (row) return { kind: 'QWEN_DIRECT', row };
  }
  // Stage: standalone local v13 auto-T (T-only, NO v12 dependency).
  // Governed by the single CLASSIFIER_V13_ADMISSION_ENABLED rollback switch.
  // v13 already embeds bio-vs-video mismatch (C[17]/C[20]), vendor/hype (V),
  // and URL-domain (U) cues; running the narrower deterministic English regex
  // guard ahead of v13 dropped 85 genuine pT>=0.93 T channels (-12.5 pts TPR)
  // while blocking 0 FPs >=0.93 in integrated holdout verification.
  if (classifierV13AdmissionEnabled(env)) {
    if (admissionV13EvidenceFloorMet(snapshot)) {
      const threshold = classifierV13AdmissionThreshold(env);
      const links = deps.evidence?.links || [];
      const score = deps.scoreV13 || ((snap: QwenEvidenceSnapshot, rawLinks?: string[]) => scoreClassifierV13Snapshot(snap, rawLinks || []));
      const scores = await score(snapshot, links);
      if (scores.pT >= threshold) {
        return { kind: 'V13_AUTO_T', scores, threshold };
      }
    }
  }
  return { kind: 'PASS' };
}

/**
 * Attach real evidence-field provenance to a synthesized direct decision so
 * admission citation extraction (`tradingCitations`/`unrelatedCitations`)
 * resolves quotes against the admission evidence snapshot. Without fields
 * the admission boundary would loop WAITING_EVIDENCE on a valid decision.
 */
export function withAdmissionEvidenceFields(
  decision: VerificationDecision,
  evidence: AdmissionEvidence,
): VerificationDecision {
  const hasSignal = (text: string): boolean =>
    NARROW_FINANCE_SIGNALS.some(([, pattern]) => pattern.test(text));
  const candidates: Array<{ field: string; index?: number; text: string }> = [];
  (evidence.videos || []).forEach((video, index) => {
    if (String(video.title || '').trim()) candidates.push({ field: 'video_title', index, text: String(video.title) });
    if (String(video.description || '').trim()) candidates.push({ field: 'video_description', index, text: String(video.description) });
  });
  if (String(evidence.description || '').trim()) candidates.push({ field: 'channel_bio', index: 0, text: String(evidence.description) });
  if (String(evidence.channelName || '').trim()) candidates.push({ field: 'channel_title', index: 0, text: String(evidence.channelName) });
  // Cite only fields that actually carry a narrow finance signal where any
  // exist; fall back to name/bio for name-only validated decisions (e.g. L0).
  const signalled = candidates.filter((c) => hasSignal(c.text));
  const chosen = (signalled.length ? signalled : candidates).slice(0, 4);
  const fields: Array<{ field: string; index?: number }> = chosen.map(({ field, index }) => ({ field, index }));
  if (!fields.length && !candidates.length) return decision;
  // Negative items must cite NON-signalling fields: attaching finance-bearing
  // fields as UNRELATED proof would contradict the verdict. Positive items
  // cite signal-bearing fields (fallback: any); negative items cite the
  // complement (fallback: any, incl. channel_title for name-only decisions).
  const nonSignalFields = candidates.filter((c) => !hasSignal(c.text)).slice(0, 4).map(({ field, index }) => ({ field, index }));
  const positiveFields = fields.length ? fields : nonSignalFields;
  const negativeFields = nonSignalFields.length ? nonSignalFields : fields;
  for (const item of decision.positiveEvidence) {
    item.provenance = {
      ...item.provenance,
      fields: [...(item.provenance?.fields || []), ...positiveFields] as typeof item.provenance.fields,
    };
  }
  for (const item of decision.negativeEvidence) {
    item.provenance = {
      ...item.provenance,
      fields: [...(item.provenance?.fields || []), ...negativeFields] as typeof item.provenance.fields,
    };
  }
  return decision;
}

/** Snapshot builder for admission evidence (paired per-video fields preserved). */
export function admissionEvidenceToSnapshot(evidence: AdmissionEvidence): QwenEvidenceSnapshot {
  return {
    channelName: evidence.channelName || '',
    description: evidence.description || '',
    titles: (evidence.videos || []).map((video) => String(video.title || '')),
    descriptions: (evidence.videos || []).map((video) => String(video.description || '')),
    playlists: [
      ...(evidence.playlists || []).map((playlist) => String((playlist as any)?.name || '')),
      ...(evidence.playlists || []).map((playlist) => String((playlist as any)?.description || '')),
    ].filter(Boolean),
    languages: evidence.declaredLanguage ? [evidence.declaredLanguage] : [],
  };
}
