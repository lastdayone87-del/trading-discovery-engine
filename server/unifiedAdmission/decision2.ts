import type { UnifiedProviderFailure, UnifiedProviderOutcome, UnifiedProviderResult } from './types';
import { extractGoogleQuotaFailure, nextPacificMidnightMs } from '../providerResilience';

export { nextPacificMidnightMs };

const DEFAULT_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const DEFAULT_MODEL = 'gemini-decision-2';
const REQUEST_TIMEOUT_MS = 20_000;

export interface UnifiedCallLogger {
  reserve: (input: { role: 'PRIMARY' | 'SECOND'; provider: string; model: string; channelId: string; evidenceChecksum: string; requestMetadata: Record<string, unknown> }) => Promise<string | null>;
  complete: (input: { id: string; outcome: 'SUCCESS' | 'ERROR' | 'RATE_LIMITED' | 'SKIPPED'; latencyMs: number; inputTokens?: number | null; outputTokens?: number | null; errorCode?: string | null }) => Promise<void>;
}

interface GeminiKeySlot {
  routeId: string;
  key: string;
}

const cooldowns = new Map<string, number>();

export function geminiKeySlots(env: NodeJS.ProcessEnv = process.env): GeminiKeySlot[] {
  const names = Object.keys(env)
    .filter(name => name === 'GEMINI_API_KEY' || /^GEMINI_API_KEY_([2-9]|[1-9][0-9]+)$/.test(name))
    .sort((a, b) => {
      const slot = (name: string) => name === 'GEMINI_API_KEY' ? 1 : Number(name.slice('GEMINI_API_KEY_'.length));
      return slot(a) - slot(b);
    });
  const seen = new Set<string>();
  const slots: GeminiKeySlot[] = [];
  for (const name of names) {
    const key = String(env[name] || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const slot = name === 'GEMINI_API_KEY' ? 1 : Number(name.slice('GEMINI_API_KEY_'.length));
    slots.push({ routeId: `gemini-${slot}`, key });
  }
  return slots;
}

/** Test/operator seam: clear in-process key cooldowns without restarting. */
export function resetDecision2Cooldowns(): void {
  cooldowns.clear();
}

/**
 * True when every configured Decision 2 key is inside its in-process
 * cooldown (429/503 rate-limit windows, which never reach the durable
 * provider_capacity_state circuit). Admission's Guardrail-1 precheck
 * ORs this with the durable circuit so a cooling Decision 2 routes to
 * the GLM tier instead of parking as PROVIDER_DEFERRED.
 */
export function decision2AllKeysCooling(env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): boolean {
  const slots = geminiKeySlots(env);
  if (!slots.length) return false;
  return slots.every(slot => cooldownRemaining(slot.routeId, nowMs) > 0);
}

function cooldownRemaining(routeId: string, nowMs: number): number {
  return Math.max(0, Number(cooldowns.get(routeId) || 0) - nowMs);
}

function setCooldown(routeId: string, untilMs: number): void {
  cooldowns.set(routeId, Math.max(Number(cooldowns.get(routeId) || 0), untilMs));
}

function failure(input: {
  errorCode: string;
  retryable: boolean;
  latencyMs: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
}): UnifiedProviderFailure {
  return {
    ok: false,
    source: 'GEMINI_DECISION_2',
    errorCode: input.errorCode,
    retryable: input.retryable,
    latencyMs: input.latencyMs,
    inputTokens: input.inputTokens ?? null,
    outputTokens: input.outputTokens ?? null,
  };
}

/**
 * Cooldown expiry for a rate-limited Decision 2 response. Only an explicit
 * daily quota scope (Google quotaId PerDay, or per-day/RPD phrasing) parks
 * the key until the next Pacific midnight; per-minute limits honor the
 * provider's retryDelay/Retry-After and otherwise use a short 60s cooldown,
 * so a transient RPM burst can never bench a key for the rest of the day.
 */
function rateLimitCooldownUntilMs(response: Response, bodyText: string, nowMs: number): number {
  const quota = extractGoogleQuotaFailure({ message: bodyText });
  if (quota.quotaScope === 'DAILY' || /per[\s_-]*day|\bRPD\b/i.test(bodyText)) {
    return nextPacificMidnightMs(nowMs);
  }
  if (quota.retryAfterMs != null) return nowMs + quota.retryAfterMs;
  const retryAfter = String(response.headers?.get?.('retry-after') || '').trim();
  const retryAfterSeconds = Number(retryAfter);
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    return nowMs + Math.round(retryAfterSeconds * 1000);
  }
  // Retry-After also permits an HTTP-date; Number(...) is NaN for that form
  // and must not silently degrade the cooldown to the 60s fallback.
  const retryAfterDateMs = Date.parse(retryAfter);
  if (Number.isFinite(retryAfterDateMs) && retryAfterDateMs > nowMs) {
    return retryAfterDateMs;
  }
  return nowMs + 60_000;
}

export const DECISION_2_QUESTIONS = {
  is_trading_activity: {
    type: 'noul',
    instructions: "Decide the channel's PRIMARY PURPOSE from its description and representative video sample. Is it active trading of financial instruments (forex, futures, options, stocks/equities, crypto trading, binary options), genuine trading education/analysis/signals/live trading, or substantive investment education and financial-market analysis? Consider the whole sample, not one isolated video. A few trading videos among mostly news, entertainment, promotion or general lifestyle content do not make trading the primary purpose.",
    criteria: {
      true_description: 'Primary content is active trading, genuine trading education/analysis/signals/live trading, or substantive investing and financial-market education.',
      false_description: 'Primary content is general news, politics, world events, entertainment, gaming, general Web3/NFT/blockchain projects, token or memecoin promotion, generic make-money/business motivation, personal finance without investing education, or isolated trading mentions.',
    },
  },
  has_substantive_trading_evidence: {
    type: 'noul',
    instructions: "Does the channel's own description AND representative video sample together contain substantive, repeated proof of actual trading or investment activity or teaching: strategies, market/technical analysis, trade setups, risk management, portfolio or instrument analysis, trading education, or live trading? The description counts when it specifically names instruments, strategies, analysis methods, risk management or an investing/trading curriculum; slogans, brand names, hashtags and price hype do not. Count only real activity or instruction, not a single incidental word.",
    criteria: {
      true_description: 'Substantive, repeated evidence of trading/investing activity, instruction, analysis or portfolio/instrument education is present.',
      false_description: 'No substantive trading/investing evidence, or only isolated keywords, brand names, promotion, price hype or unrelated content.',
    },
  },
  is_general_news_or_entertainment: {
    type: 'noul',
    instructions: 'Is the primary content general news, politics, world events, crime, lifestyle, music, film, television, gaming, sports or other entertainment, rather than trading/investing education or substantive financial-market analysis?',
    criteria: {
      true_description: 'Primary content is general news, politics, world events, lifestyle or entertainment.',
      false_description: 'Primary content is trading/investing education, active trading or substantive financial-market analysis.',
    },
  },
  is_crypto_project_or_token_promotion: {
    type: 'noul',
    instructions: 'Is the primary content promotion or coverage of a blockchain/Web3 project, NFT collection, token, memecoin, airdrop or crypto-industry news, rather than teaching people how to trade or invest? Legitimate Bitcoin/crypto trading education (technical analysis, strategies, risk management, market analysis) is NOT promotion.',
    criteria: {
      true_description: 'Primary content promotes or covers a crypto project, token, memecoin, NFT, airdrop or general crypto-industry news without substantive trading/investing education.',
      false_description: 'Primary content is genuine crypto/Bitcoin trading or investing education, or the channel is not primarily about crypto projects/tokens.',
    },
  },
  is_make_money_or_generic_business_promotion: {
    type: 'noul',
    instructions: 'Is the primary content generic make-money-online, side-hustle, dropshipping, business-opportunity or motivational wealth content, rather than trading/investing education?',
    criteria: {
      true_description: 'Primary content is generic make-money, side-hustle, business-opportunity or wealth-motivation content without substantive trading/investing education.',
      false_description: 'Primary content is trading/investing education or substantive financial-market analysis.',
    },
  },
  is_personal_finance_without_investing_education: {
    type: 'noul',
    instructions: 'Is the primary content personal finance (budgeting, saving, debt, coupons, consumer deals, tax, insurance, retirement basics) without substantive investing or trading education?',
    criteria: {
      true_description: 'Primary content is personal finance without substantive investing or trading education.',
      false_description: 'Primary content includes substantive investing/trading education or market analysis.',
    },
  },
} as const;

type Noul = { noul?: unknown; confidence?: unknown };

function probability(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

export function parseDecision2Response(body: any): Omit<UnifiedProviderResult, 'ok' | 'source' | 'model' | 'provider' | 'latencyMs' | 'inputTokens' | 'outputTokens' | 'raw'> | null {
  const answers = body?.answers || {};
  const trading = probability((answers.is_trading_activity as Noul | undefined)?.noul);
  const activity = probability((answers.has_substantive_trading_evidence as Noul | undefined)?.noul);
  if (trading == null || activity == null) return null;
  return {
    probability: trading,
    activityProbability: activity,
    categoryProbabilities: {
      generalNewsOrEntertainment: probability((answers.is_general_news_or_entertainment as Noul | undefined)?.noul),
      cryptoProjectOrTokenPromotion: probability((answers.is_crypto_project_or_token_promotion as Noul | undefined)?.noul),
      makeMoneyOrGenericBusinessPromotion: probability((answers.is_make_money_or_generic_business_promotion as Noul | undefined)?.noul),
      personalFinanceWithoutInvestingEducation: probability((answers.is_personal_finance_without_investing_education as Noul | undefined)?.noul),
    },
  };
}

function decision2RotationStart(key: string | undefined, length: number): number {
  if (!key || length <= 1) return 0;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return hash % length;
}

export async function callDecision2(input: {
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
  const model = String(env.DECISION_2_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const endpoint = String(env.DECISION_2_ENDPOINT || DEFAULT_ENDPOINT).trim() || DEFAULT_ENDPOINT;
  const slots = geminiKeySlots(env);
  if (!slots.length) {
    return failure({ errorCode: 'DECISION2_NO_KEY_CONFIGURED', retryable: false, latencyMs: 0 });
  }
  const readyUnrotated = slots.filter(slot => cooldownRemaining(slot.routeId, now()) === 0);
  if (!readyUnrotated.length) {
    const nextReady = Math.min(...slots.map(slot => Number(cooldowns.get(slot.routeId) || 0)));
    return failure({ errorCode: `DECISION2_ALL_KEYS_COOLING:${Math.max(0, nextReady - now())}`, retryable: true, latencyMs: 0 });
  }
  const start = decision2RotationStart(input.channelId || input.checksum, readyUnrotated.length);
  const ready = [...readyUnrotated.slice(start), ...readyUnrotated.slice(0, start)];
  let last: UnifiedProviderFailure | null = null;
  // Aggregate failure semantics across keys, tracked by attempted status:
  // - any retryable failure (503/429/transport) outranks permanent errors:
  //   the lane may recover, so hold-and-retry, never legacy fallthrough;
  // - 401/403 (auth/permission) aggregates ONLY when every attempted key
  //   failed with auth/permission — a mixed permanent set (e.g. 401 + 400)
  //   surfaces the non-auth permanent failure as a plain hold instead of
  //   misproving an unprovisioned lane;
  // - otherwise the first permanent failure stands.
  let retryableFailure: UnifiedProviderFailure | null = null;
  let permanentFailure: UnifiedProviderFailure | null = null;
  let authFailure: UnifiedProviderFailure | null = null;
  let nonAuthPermanentFailure: UnifiedProviderFailure | null = null;
  let attemptedCount = 0;
  let authCount = 0;
  const recordFailure = (candidate: UnifiedProviderFailure) => {
    last = candidate;
    attemptedCount += 1;
    if (candidate.retryable) {
      retryableFailure = retryableFailure || candidate;
      return;
    }
    permanentFailure = permanentFailure || candidate;
    if (candidate.errorCode === 'DECISION2_HTTP_401' || candidate.errorCode === 'DECISION2_HTTP_403') {
      authFailure = authFailure || candidate;
      authCount += 1;
    } else {
      nonAuthPermanentFailure = nonAuthPermanentFailure || candidate;
    }
  };
  let attemptIndex = 0;
  for (const slot of ready) {
    attemptIndex += 1;
    let callId: string | null = null;
    const startedAt = now();
    try {
      callId = await input.logger.reserve({
        role: 'PRIMARY',
        provider: 'gemini',
        model,
        channelId: input.channelId,
        evidenceChecksum: input.checksum,
        // Every actual HTTP attempt is logged, but only the first attempt of
        // one channel evaluation consumes a daily budget slot; failover across
        // keys must not charge the budget once per key.
        requestMetadata: {
          route: slot.routeId,
          promptVersion: 'unified-admission-v1',
          budgetCharged: attemptIndex === 1,
        },
      });
    } catch (error) {
      return failure({
        errorCode: `DECISION2_BUDGET_UNAVAILABLE:${error instanceof Error ? error.name : 'UNKNOWN'}`,
        retryable: true,
        latencyMs: 0,
      });
    }
    if (!callId) {
      return failure({ errorCode: 'ADMISSION_SEMANTIC_BUDGET_EXHAUSTED', retryable: true, latencyMs: 0 });
    }
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'x-goog-api-key': slot.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: input.text, questions: DECISION_2_QUESTIONS }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const latencyMs = Math.max(0, now() - startedAt);
      const body = await response.json().catch(() => ({}));
      const inputTokens = Number(body?.usage?.total_input_tokens);
      const outputTokens = Number(body?.usage?.total_output_tokens);
      if (!response.ok) {
        const errorText = `${response.status} ${JSON.stringify(body).slice(0, 500)}`;
        // 403 PERMISSION_DENIED is not a transient quota window (Google uses
        // 429 for quota): coercing it into a long cooldown would poison the
        // key while Admission still classified it as retryable.
        const rateLimited = response.status === 429 || response.status === 503;
        if (rateLimited) {
          setCooldown(slot.routeId, rateLimitCooldownUntilMs(response, errorText, now()));
        }
        const errorCode = `DECISION2_HTTP_${response.status}`;
        await input.logger.complete({
          id: callId,
          outcome: rateLimited ? 'RATE_LIMITED' : 'ERROR',
          latencyMs,
          inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
          outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
          errorCode,
        }).catch(error => console.warn('[UnifiedAdmission] Decision 2 ledger complete failed:', error instanceof Error ? error.message : String(error)));
        recordFailure(failure({
          errorCode,
          retryable: rateLimited || response.status >= 500,
          latencyMs,
          inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
          outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
        }));
        if (response.status === 400) break;
        continue;
      }
      const parsed = parseDecision2Response(body);
      if (!parsed) {
        await input.logger.complete({
          id: callId,
          outcome: 'ERROR',
          latencyMs,
          inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
          outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
          errorCode: 'DECISION2_INVALID_RESPONSE',
        }).catch(error => console.warn('[UnifiedAdmission] Decision 2 ledger complete failed:', error instanceof Error ? error.message : String(error)));
        recordFailure(failure({ errorCode: 'DECISION2_INVALID_RESPONSE', retryable: true, latencyMs }));
        continue;
      }
      await input.logger.complete({
        id: callId,
        outcome: 'SUCCESS',
        latencyMs,
        inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
        outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
      }).catch(error => console.warn('[UnifiedAdmission] Decision 2 ledger complete failed:', error instanceof Error ? error.message : String(error)));
      return {
        ok: true,
        source: 'GEMINI_DECISION_2',
        model,
        provider: 'gemini',
        ...parsed,
        latencyMs,
        inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
        outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
        raw: { usage: body?.usage, route: slot.routeId },
      };
    } catch (error) {
      const latencyMs = Math.max(0, now() - startedAt);
      const errorCode = error instanceof Error && error.name === 'TimeoutError'
        ? 'DECISION2_TIMEOUT'
        : `DECISION2_TRANSPORT:${error instanceof Error ? error.name : 'UNKNOWN'}`;
      await input.logger.complete({ id: callId, outcome: 'ERROR', latencyMs, errorCode }).catch(error => console.warn('[UnifiedAdmission] Decision 2 ledger complete failed:', error instanceof Error ? error.message : String(error)));
      recordFailure(failure({ errorCode, retryable: true, latencyMs }));
    }
  }
  // Retryable wins. Among permanents, auth aggregates only when unanimous;
  // a mixed permanent set surfaces its non-auth failure (plain hold).
  if (retryableFailure) return retryableFailure;
  if (authFailure && attemptedCount > 0 && authCount === attemptedCount) return authFailure;
  return nonAuthPermanentFailure
    || permanentFailure
    || last
    || failure({ errorCode: 'DECISION2_UNAVAILABLE', retryable: true, latencyMs: 0 });
}
