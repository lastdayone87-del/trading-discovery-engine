import { createHash } from 'node:crypto';
import type { QwenEvidenceSnapshot } from '../qwenLane/policy';
import { sanitizeGlmField } from '../glmLane/policy';
import { POLLINATIONS_FEWSHOT_EXAMPLES } from './fewshot';

/**
 * Pollinations overflow lane policy.
 *
 * Role A ONLY: a free backup for GLM batches that exhaust retries on
 * HTTP 1305 overload. It never sees normal GLM verdicts (N/U/success) and
 * never decides NON_TRADING — T-only acceptance, everything else fails
 * open to the existing Gemini/Groq engine.
 *
 * Configuration is the lab-validated C2 compact+strict prompt (dev300:
 * T-precision 0.973 overall / 0.941 on v12-abstained; frozen-600 lost-batch
 * simulation 0.889 on 36 decisions — preliminary, small-n evidence).
 * Compact evidence (bio <=150 chars, top-5 titles <=80 chars) keeps
 * batch-20 prompts safely under the free endpoint's 16,000-char cap.
 */
export const POLLINATIONS_PROMPT_VERSION = 'pollinations-c2-overflow-v1';
export const POLLINATIONS_MODEL_ALIAS = 'openai-fast';

export const POLLINATIONS_SYSTEM_PROMPT = `You classify YouTube channels under Policy v1.0. For each numbered channel output exactly one label:
T = TRADING_CONFIRMED: primary content is active trading of financial instruments (forex, futures, options, stocks, crypto trading), trading education/analysis/signals/live trading, OR primary financial-market investing (stock/ETF/dividend/market analysis as core content).
N = NON_TRADING: primary content clearly unrelated to financial trading (entertainment, music, gaming, unrelated education, tax/payroll/accounting, sports betting/gambling, memecoin/token launches, pure vendor promotion without trading instruction, generic make-money online).
U = UNCERTAIN: mixed topics, sparse/truncated/conflicting evidence, market news/commentary only, generic wealth/personal-finance mixed with investing, or insufficient evidence.
Video titles are the strongest evidence; channel name alone is weakest.
Output ONLY a JSON array: [{"i":0,"l":"T"},{"i":1,"l":"N"}] covering every numbered channel exactly once. No other text.
Be strict. Output T only when the PRIMARY purpose is clearly trading instruction, analysis, live trading or signals, or investing analysis as the core content. If most titles are news headlines, product/broker promotions, personal stories, motivation, generic courses, or mixed topics, output U. If evidence is sparse (few or no titles) or name/description conflicts with titles, output U even if the bio mentions trading. If torn between T and U, output U.

Examples (same line format, label after =>):
${POLLINATIONS_FEWSHOT_EXAMPLES.map((example) => `${example.line} => ${example.label}`).join('\n')}`;

/**
 * Kill switch (opt-out, consistent with the cascade tiers): enabled by
 * default; POLLINATIONS_FALLBACK_ENABLED=false/0/off/no/disabled turns the
 * overflow lane off (1305-exhausted batches then fail open to Gemini/Groq
 * exactly as before this lane existed).
 */
export function pollinationsFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.POLLINATIONS_FALLBACK_ENABLED || '').trim().toLowerCase();
  return !['false', '0', 'off', 'no', 'disabled'].includes(value);
}

export function pollinationsBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.POLLINATIONS_BATCH_SIZE);
  if (!Number.isFinite(parsed) || parsed <= 0) return 20;
  return Math.min(20, Math.max(1, Math.floor(parsed)));
}

export function pollinationsMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.POLLINATIONS_MAX_ATTEMPTS);
  if (!Number.isFinite(parsed) || parsed <= 0) return 3;
  return Math.min(6, Math.max(1, Math.floor(parsed)));
}

export function pollinationsOverflowDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.POLLINATIONS_OVERFLOW_DEADLINE_MS);
  if (!Number.isFinite(parsed) || parsed <= 0) return 600_000;
  return Math.min(3_600_000, Math.max(60_000, Math.floor(parsed)));
}

export function pollinationsMinIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.POLLINATIONS_MIN_INTERVAL_MS);
  if (!Number.isFinite(parsed) || parsed < 0) return 45_000;
  return Math.min(120_000, Math.floor(parsed));
}

/**
 * Parse a Retry-After header robustly: delta-seconds, epoch timestamps
 * (seconds or milliseconds), or HTTP-date. Absurd values fall back to the
 * pacing interval; everything is capped so a hostile/buggy header can
 * never park the lane.
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs: number = Date.now(),
  fallbackMs: number = 45_000,
): number {
  const fallback = fallbackMs;
  if (!header) return fallback;
  const trimmed = String(header).trim();
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (numeric > 1e9) {
      // Epoch seconds or milliseconds.
      const asMs = numeric > 1e11 ? numeric : numeric * 1000;
      const wait = asMs - nowMs;
      return wait > 0 ? Math.min(300_000, wait) : fallback;
    }
    return Math.min(300_000, numeric * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const wait = parsedDate - nowMs;
    return wait > 0 ? Math.min(300_000, wait) : fallback;
  }
  return fallback;
}

/** Compact validated line: index|name(80)|bio(150)|titles(5x80), sanitized. */
export function formatPollinationsChannelLine(index: number, snapshot: QwenEvidenceSnapshot): string {
  const name = sanitizeGlmField(String(snapshot.channelName || '')).slice(0, 80);
  const description = sanitizeGlmField(String(snapshot.description || '')).slice(0, 150);
  const titles = (snapshot.titles || [])
    .filter((title) => String(title || '').trim().length > 0)
    .slice(0, 5)
    .map((title) => sanitizeGlmField(String(title)).slice(0, 80))
    .join(' / ');
  return `${index}|${name}|${description}|${titles}`;
}

/** Checksum over the EXACT compact fields sent to Pollinations. */
export function pollinationsEvidenceChecksum(snapshot: QwenEvidenceSnapshot): string {
  const line = formatPollinationsChannelLine(0, snapshot);
  return createHash('sha256').update(line.slice(line.indexOf('|'))).digest('hex');
}
