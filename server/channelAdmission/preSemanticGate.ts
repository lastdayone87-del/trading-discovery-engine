import { buildClassifierV12Snapshot, classifierV12Enabled, scoreClassifierV12Snapshot, type ClassifierV12Scores } from '../classifierV12/scorer';
import type { QwenDirectDecisionRow } from '../qwenLane/worker';
import type { QwenEvidenceSnapshot } from '../qwenLane/policy';
import type { VerificationDecision } from '../evidenceEngine/types';
import type { AdmissionEvidence } from './types';

/**
 * Unified pre-semantic gate for the admission front door.
 *
 * Stage order (shared with Gate-2): deterministic clear-case (existing, caller)
 * → Qwen validated-direct LOOKUP (existing row only — no inference, ~1ms;
 * protects Qwen's NT authority before any T-only tier can fire)
 * → v12 auto-T (local, T-only)
 * → semantic judge (existing Gemini/Groq engine, caller).
 *
 * GLM/Pollinations stay async in the park loop (Gate-2 stream); they are
 * deliberately not invoked synchronously here.
 */

/** Admission-population operating point (replay-validated; Gate-2 keeps τ=0.70). */
export const ADMISSION_V12_TAU_T = 0.85;

/**
 * Opt-out kill switch for the admission v12 gate (independent of the Gate-2
 * CLASSIFIER_V12_ENABLED switch): unset/blank = on; false/0/off/no/disabled = off.
 */
export function classifierV12AdmissionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.CLASSIFIER_V12_ADMISSION_ENABLED || '').trim().toLowerCase();
  return !['false', '0', 'off', 'no', 'disabled'].includes(value);
}

export function qwenDirectApplyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.QWEN_DIRECT_APPLY_ENABLED || '').trim().toLowerCase() === 'true';
}

/**
 * Evidence floor for the admission v12 gate: name-only sparse channels
 * (no titles, thin bio) were 5/5 adjudicated A in replay while v12 guessed T
 * from the name. Require at least one real title or a substantive bio.
 */
export function admissionV12EvidenceFloorMet(snapshot: QwenEvidenceSnapshot): boolean {
  const hasTitle = (snapshot.titles || []).some((title) => String(title || '').trim().length > 0);
  if (hasTitle) return true;
  return String(snapshot.description || '').trim().length >= 200;
}

export type PreSemanticGateOutcome =
  | { kind: 'PASS' }
  | { kind: 'QWEN_DIRECT'; row: QwenDirectDecisionRow }
  | { kind: 'V12_AUTO_T'; scores: ClassifierV12Scores };

export interface PreSemanticGateDeps {
  env?: NodeJS.ProcessEnv;
  /** Validated Qwen direct lookup (latest row, checksum/matrix revalidated by caller deps). */
  lookupQwenDirect?: () => Promise<QwenDirectDecisionRow | null>;
  scoreV12?: (snapshot: QwenEvidenceSnapshot) => ClassifierV12Scores;
}

export async function evaluatePreSemanticGate(
  snapshot: QwenEvidenceSnapshot,
  deps: PreSemanticGateDeps = {},
): Promise<PreSemanticGateOutcome> {
  const env = deps.env || process.env;
  // Stage: Qwen validated-result lookup (no inference). Existing validated
  // rows — including the scarce NT authority — always win over T-only tiers.
  if (qwenDirectApplyEnabled(env) && deps.lookupQwenDirect) {
    const row = await deps.lookupQwenDirect().catch(() => null);
    if (row) return { kind: 'QWEN_DIRECT', row };
  }
  // Stage: v12 auto-T (local, synchronous, T-only).
  if (classifierV12AdmissionEnabled(env) && classifierV12Enabled(env)) {
    if (admissionV12EvidenceFloorMet(snapshot)) {
      const score = deps.scoreV12 || ((snap: QwenEvidenceSnapshot) => scoreClassifierV12Snapshot(snap));
      const scores = score(snapshot);
      if (scores.pT >= ADMISSION_V12_TAU_T) {
        return { kind: 'V12_AUTO_T', scores };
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
  const fields: Array<{ field: string; index?: number }> = [];
  if (String(evidence.description || '').trim()) {
    fields.push({ field: 'channel_bio', index: 0 });
  }
  let titlesAdded = 0;
  let descriptionsAdded = 0;
  (evidence.videos || []).forEach((video, index) => {
    if (titlesAdded < 3 && String(video.title || '').trim()) {
      fields.push({ field: 'video_title', index });
      titlesAdded += 1;
    }
    if (descriptionsAdded < 2 && String(video.description || '').trim()) {
      fields.push({ field: 'video_description', index });
      descriptionsAdded += 1;
    }
  });
  if (!fields.length) return decision;
  const items = [...decision.positiveEvidence, ...decision.negativeEvidence];
  for (const item of items) {
    item.provenance = {
      ...item.provenance,
      fields: [...(item.provenance?.fields || []), ...fields] as typeof item.provenance.fields,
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
    languages: [],
  };
}

export { buildClassifierV12Snapshot };
