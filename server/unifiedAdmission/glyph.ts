import type { UnifiedProviderFailure, UnifiedProviderOutcome } from './types';
import type { UnifiedCallLogger } from './decision2';

const DEFAULT_BASE_URL = 'https://www.freeai.com/api/v1';
const DEFAULT_MODEL = 'cheaperinference/glyph-cluster';
const REQUEST_TIMEOUT_MS = 45_000;

const GLYPH_SYSTEM_PROMPT = [
  'You classify YouTube channels under Policy v1.0.',
  'T = primary content is active trading of financial instruments (forex, futures, options, stocks, crypto trading, binary options), trading education/analysis/signals/live trading, or primary financial-market investing as core content.',
  'N = primary content is clearly unrelated (general news, politics, world events, entertainment, music, gaming, unrelated education, tax/payroll, sports betting, memecoin/token launches, pure vendor promotion without trading instruction, generic make-money online, personal finance without investing education).',
  'U = mixed/sparse/conflicting evidence.',
  'Video titles and descriptions are the strongest evidence; channel name alone is weakest.',
  'Respond with JSON only: {"label":"trading"|"non_trading"|"uncertain","p_trading":<0 to 1>}',
].join(' ');

let glypthCooldownUntilMs = 0;

export function resetGlyphCooldown(): void {
  glypthCooldownUntilMs = 0;
}

function failure(errorCode: string, retryable: boolean, latencyMs: number): UnifiedProviderFailure {
  return { ok: false, source: 'GLYPH_CLUSTER', errorCode, retryable, latencyMs };
}

function canonicalGlyphLabel(value: unknown): 'trading' | 'non_trading' | 'uncertain' | null {
  // The system prompt defines T/N/U shorthands alongside the full JSON
  // labels; accept casing and separator variants so the uncertainty and
  // contradiction guards cannot be skipped by a differently spelled label.
  const normalized = String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '_');
  if (normalized === 'trading' || normalized === 't' || normalized === 'trade') return 'trading';
  if (normalized === 'non_trading' || normalized === 'n' || normalized === 'not_trading' || normalized === 'nontrading') return 'non_trading';
  if (normalized === 'uncertain' || normalized === 'u' || normalized === 'unsure' || normalized === 'ambiguous') return 'uncertain';
  return null;
}

export function parseGlyphResponse(content: string): { probability: number; label: 'trading' | 'non_trading' | 'uncertain' } | null {
  const match = String(content || '').match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    const raw = parsed?.p_trading;
    // Require a genuine JSON number: Number(...) coercion would turn
    // malformed values (null -> 0, true -> 1) into decisive verdicts.
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) return null;
    const label = canonicalGlyphLabel(parsed?.label);
    if (!label) return null;
    // An explicit uncertain label always holds, whatever the numeric score;
    // a label contradicting the numeric band is malformed, never decisive.
    if (label === 'uncertain') return { probability: 0.5, label };
    if (label === 'trading' && raw < 0.5) return null;
    if (label === 'non_trading' && raw > 0.5) return null;
    return { probability: raw, label };
  } catch {
    return null;
  }
}

/** Trim BEFORE choosing between key slots: a whitespace-only FREEAI_API_KEY
 * is truthy pre-trim and would otherwise mask a valid GLYPH_API_KEY. */
export function glyphApiKey(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.FREEAI_API_KEY || '').trim() || String(env.GLYPH_API_KEY || '').trim();
}

export function glyphConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(glyphApiKey(env));
}

export async function callGlyph(input: {
  text: string;
  channelId: string;
  checksum: string;
  logger: UnifiedCallLogger;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  fetchImpl?: typeof fetch;
}): Promise<UnifiedProviderOutcome> {
  const env = input.env || process.env;
  const now = input.now || Date.now;
  const fetchImpl = input.fetchImpl || fetch;
  const key = glyphApiKey(env);
  if (!key) return failure('GLYPH_NOT_CONFIGURED', false, 0);
  if (glypthCooldownUntilMs > now()) {
    return failure(`GLYPH_COOLING:${glypthCooldownUntilMs - now()}`, true, 0);
  }
  const baseUrl = String(env.FREEAI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const model = String(env.GLYPH_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const startedAt = now();
  let callId: string | null = null;
  try {
    callId = await input.logger.reserve({
      role: 'SECOND',
      provider: 'freeai',
      model,
      channelId: input.channelId,
      evidenceChecksum: input.checksum,
      // Reserve a provisional charged slot so concurrent and sequential Glyph
      // calls strictly respect an explicit daily cap under the advisory lock.
      // completeModelCall flips budgetCharged to false on any non-SUCCESS
      // outcome so failed calls (403, 429, 5xx, timeout, malformed reply)
      // never count against any budget.
      requestMetadata: { promptVersion: 'unified-admission-v1', budgetCharged: true },
    });
  } catch (error) {
    return failure(`GLYPH_BUDGET_UNAVAILABLE:${error instanceof Error ? error.name : 'UNKNOWN'}`, true, 0);
  }
  if (!callId) return failure('ADMISSION_SEMANTIC_BUDGET_EXHAUSTED', true, 0);
  try {
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 3000,
        messages: [
          { role: 'system', content: GLYPH_SYSTEM_PROMPT },
          { role: 'user', content: input.text },
        ],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const latencyMs = Math.max(0, now() - startedAt);
    const body = await response.json().catch(() => ({}));
    const inputTokens = Number(body?.usage?.prompt_tokens);
    const outputTokens = Number(body?.usage?.completion_tokens);
    if (!response.ok) {
      if (response.status === 429) glypthCooldownUntilMs = now() + 15 * 60_000;
      const errorCode = `GLYPH_HTTP_${response.status}`;
      await input.logger.complete({
        id: callId,
        outcome: response.status === 429 ? 'RATE_LIMITED' : 'ERROR',
        latencyMs,
        inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
        outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
        errorCode,
      }).catch(error => console.warn('[UnifiedAdmission] Glyph ledger complete failed:', error instanceof Error ? error.message : String(error)));
      return failure(errorCode, response.status === 429 || response.status >= 500, latencyMs);
    }
    const content = body?.choices?.[0]?.message?.content || '';
    const parsed = parseGlyphResponse(content);
    if (!parsed) {
      await input.logger.complete({
        id: callId,
        outcome: 'ERROR',
        latencyMs,
        inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
        outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
        errorCode: 'GLYPH_INVALID_RESPONSE',
      }).catch(error => console.warn('[UnifiedAdmission] Glyph ledger complete failed:', error instanceof Error ? error.message : String(error)));
      return failure('GLYPH_INVALID_RESPONSE', true, latencyMs);
    }
    const successPayload = {
      id: callId,
      outcome: 'SUCCESS' as const,
      latencyMs,
      inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
      outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
    };
    let successRecorded = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await input.logger.complete(successPayload);
        successRecorded = true;
        break;
      } catch (error) {
        console.warn('[UnifiedAdmission] Glyph ledger complete failed:', error instanceof Error ? error.message : String(error));
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    if (!successRecorded) {
      return failure('GLYPH_LEDGER_COMPLETE_FAILED', true, latencyMs);
    }
    return {
      ok: true,
      source: 'GLYPH_CLUSTER',
      model,
      provider: 'freeai',
      probability: parsed.probability,
      activityProbability: parsed.probability,
      categoryProbabilities: {
        generalNewsOrEntertainment: null,
        cryptoProjectOrTokenPromotion: null,
        makeMoneyOrGenericBusinessPromotion: null,
        personalFinanceWithoutInvestingEducation: null,
      },
      latencyMs,
      inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
      outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
      raw: { label: parsed.label, usage: body?.usage },
    };
  } catch (error) {
    const latencyMs = Math.max(0, now() - startedAt);
    const errorCode = error instanceof Error && error.name === 'TimeoutError'
      ? 'GLYPH_TIMEOUT'
      : `GLYPH_TRANSPORT:${error instanceof Error ? error.name : 'UNKNOWN'}`;
    await input.logger.complete({ id: callId, outcome: 'ERROR', latencyMs, errorCode }).catch(error => console.warn('[UnifiedAdmission] Glyph ledger complete failed:', error instanceof Error ? error.message : String(error)));
    return failure(errorCode, true, latencyMs);
  }
}
