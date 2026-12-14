import { createHash } from 'node:crypto';
import type { QwenEvidenceSnapshot } from '../qwenLane/policy';
import { GLM_FEWSHOT_EXAMPLES } from './fewshot';

/**
 * GLM cascade lane policy (validated few-shot/batch-50 configuration).
 * GLM has TRADING_CONFIRMED-only authority in the cascade: NON_TRADING and
 * UNCERTAIN verdicts are recorded as FALLTHROUGH and never become final
 * database decisions here.
 */
export const GLM_MODEL_VERSION_DEFAULT = 'glm-4.7-flash';
export const GLM_PROMPT_VERSION = 'glm-cascade-fewshot-v1';
export const GLM_CLASSIFY_JOB_TYPE = 'GLM_CLASSIFY_CHANNEL';
export const GLM_CLASSIFY_PRIORITY = 9;
export const GLM_BATCH_PENDING_REASON = 'GLM_BATCH_PENDING';

export const GLM_SYSTEM_PROMPT = `You classify YouTube channels under Policy v1.0. For each numbered channel you must output exactly one label:
T = TRADING_CONFIRMED: primary content is active trading of financial instruments (forex, futures, options, stocks, crypto trading, binary options), trading education/analysis/signals/live trading, OR primary financial-market investing (stock/ETF/dividend/market analysis as core content).
N = NON_TRADING: primary content is clearly unrelated to financial trading (entertainment, music, gaming, unrelated education, tax/payroll/accounting, sports betting/gambling, memecoin creation/rug-pull/token launches, pure vendor promotion without trading instruction, generic make-money online).
U = UNCERTAIN: mixed topics, sparse/truncated/conflicting evidence (name vs description vs titles disagree), market news/commentary only, generic wealth/personal-finance mixed with investing, or insufficient evidence.
Video titles are the strongest evidence of actual content; channel name alone is weakest.
Output ONLY a JSON array: [{"i":0,"l":"T"},{"i":1,"l":"N"}] covering every numbered channel exactly once. No other text.

Examples (same line format, label after =>):
${GLM_FEWSHOT_EXAMPLES.map((example) => `${example.line} => ${example.label}`).join('\n')}`;

/**
 * Kill switch (opt-out): enabled by default so the approved cascade stays
 * active across restarts/redeploys/VPS migrations by construction. New GLM
 * work additionally requires a configured key (glmCascadeOperational), and
 * GLM_CASCADE_ENABLED=false drains queued jobs fail-open without calls.
 */
export function glmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.GLM_CASCADE_ENABLED || '').trim().toLowerCase();
  // Unset/blank = default ON (approved rollout). Explicit off-words from any
  // previous opt-in-era configuration ('off', 'no', 'disabled') stay OFF.
  return !['false', '0', 'off', 'no', 'disabled'].includes(value);
}

export function glmBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GLM_BATCH_SIZE);
  if (!Number.isFinite(parsed) || parsed <= 0) return 50;
  return Math.min(50, Math.max(1, Math.floor(parsed)));
}

export function glmMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GLM_MAX_ATTEMPTS);
  if (!Number.isFinite(parsed) || parsed <= 0) return 4;
  return Math.min(8, Math.max(1, Math.floor(parsed)));
}

export function glmBackoffBaseMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GLM_BACKOFF_BASE_MS);
  if (!Number.isFinite(parsed) || parsed < 0) return 5000;
  return Math.min(60_000, Math.floor(parsed));
}

export function glmFlushMaxWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GLM_FLUSH_MAX_WAIT_MS);
  if (!Number.isFinite(parsed) || parsed <= 0) return 120_000;
  return Math.min(900_000, Math.max(5_000, Math.floor(parsed)));
}

export function glmSweepIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GLM_SWEEP_INTERVAL_MS);
  if (!Number.isFinite(parsed) || parsed <= 0) return 60_000;
  return Math.min(300_000, Math.max(5_000, Math.floor(parsed)));
}

export function glmApiKey(env: NodeJS.ProcessEnv = process.env): string {
  // GLM_API_KEY is canonical; ZAI_API_KEY is this deployment's existing
  // provider convention (already configured in Coolify env), accepted as a
  // fallback so activation needs no secret rename/redeploy of values.
  // Trim BEFORE selecting: a whitespace-only canonical value must not hide
  // a valid fallback credential.
  return String(env.GLM_API_KEY || '').trim() || String(env.ZAI_API_KEY || '').trim();
}

/**
 * Operational gate for NEW cascade work: flag on AND key configured. Without
 * a key the seam must not park channels for a lane that cannot call GLM;
 * already-queued jobs still drain fail-open through the sweeper.
 */
export function glmCascadeOperational(env: NodeJS.ProcessEnv = process.env): boolean {
  return glmEnabled(env) && glmApiKey(env).length > 0;
}

/**
 * Sanitize one untrusted metadata field for the pipe/newline batch format:
 * delimiters and control characters can never corrupt record boundaries or
 * smuggle a fake record into a shared batch. Clean validated data (no
 * '|'/controls) is byte-identical to the lab-validated format.
 */
export function sanitizeGlmField(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\|/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Exact validated line format: index|name(80)|description(400)|titles(8x120). */
export function formatGlmChannelLine(index: number, snapshot: QwenEvidenceSnapshot): string {
  const name = sanitizeGlmField(String(snapshot.channelName || '')).slice(0, 80);
  const description = sanitizeGlmField(String(snapshot.description || '')).slice(0, 400);
  const titles = (snapshot.titles || [])
    .filter((title) => String(title || '').trim().length > 0)
    .slice(0, 8)
    .map((title) => sanitizeGlmField(String(title)).slice(0, 120))
    .join(' / ');
  return `${index}|${name}|${description}|${titles}`;
}

/**
 * Checksum over the EXACT ordered, truncated fields sent to GLM (index-free
 * per-channel lines). Reusing Qwen's sorted full-evidence checksum would
 * both miss first-eight title reordering and invalidate on fields GLM
 * never sees; this binds the verdict to precisely the scored evidence.
 */
export function glmEvidenceChecksum(snapshot: QwenEvidenceSnapshot): string {
  const line = formatGlmChannelLine(0, snapshot);
  return createHash('sha256').update(line.slice(line.indexOf('|'))).digest('hex');
}

export type GlmVerdict = 'T' | 'N' | 'U';

export function parseGlmBatchOutput(content: string): Map<number, GlmVerdict> {
  const out = new Map<number, GlmVerdict>();
  try {
    const start = content.indexOf('[');
    const end = content.lastIndexOf(']');
    if (start < 0 || end <= start) return out;
    const parsed = JSON.parse(content.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return out;
    for (const item of parsed) {
      // Strict contract: numeric i and string l only — no coercion of
      // null/boolean/object fields into a confirming verdict.
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (typeof record.i !== 'number' || typeof record.l !== 'string') continue;
      const index = record.i;
      const rawLabel = record.l.trim().toUpperCase()
        .replace('TRADING_CONFIRMED', 'T')
        .replace('NON_TRADING', 'N')
        .replace('UNCERTAIN', 'U') as GlmVerdict;
      if (!Number.isInteger(index) || index < 0) continue;
      if (rawLabel !== 'T' && rawLabel !== 'N' && rawLabel !== 'U') continue;
      // Exact-once contract: a repeated index is ambiguous — neutralize to
      // UNCERTAIN (fall-through) instead of letting the last label win.
      out.set(index, out.has(index) ? 'U' : rawLabel);
    }
  } catch {
    return out;
  }
  return out;
}

export interface GlmRouteDecision {
  status: 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN';
  routeAction: 'DIRECT_TRADING' | 'FALLTHROUGH';
  reasons: string[];
}

/** T-only authority: N/U/missing verdicts all fall through to the next stage. */
export function routeGlmVerdict(verdict: GlmVerdict | null | undefined): GlmRouteDecision {
  if (verdict === 'T') {
    return { status: 'TRADING_CONFIRMED', routeAction: 'DIRECT_TRADING', reasons: ['GLM_T_VERDICT'] };
  }
  if (verdict === 'N') {
    return { status: 'NON_TRADING', routeAction: 'FALLTHROUGH', reasons: ['GLM_N_ROUTED_TO_NEXT_STAGE'] };
  }
  if (verdict === 'U') {
    return { status: 'UNCERTAIN', routeAction: 'FALLTHROUGH', reasons: ['GLM_U_ROUTED_TO_NEXT_STAGE'] };
  }
  return { status: 'UNCERTAIN', routeAction: 'FALLTHROUGH', reasons: ['GLM_VERDICT_MISSING'] };
}
