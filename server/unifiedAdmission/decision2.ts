import { summarizeGeminiErrorBody } from './decision2ErrorBody';
import type { UnifiedProviderFailure, UnifiedProviderOutcome, UnifiedProviderResult } from './types';
import { extractGoogleQuotaFailure, nextPacificMidnightMs } from '../providerResilience';
import {
  clearGeminiRouteUnauthorized,
  geminiOrgIdForSlot,
  geminiRouteRotationStart,
  getGeminiRouteUnauthorizedExpiry,
  getGeminiRouteUnauthorizedGeneration,
  isGeminiRouteUnauthorizedBlocked,
  markGeminiRouteUnauthorized,
  resetGeminiUnauthorizedRouteCacheForTests,
} from '../evidenceEngine/providers/GeminiSemanticProvider';
import {
  getGeminiCapacityScopeBlocks,
  recordProviderCapacityExhausted,
  recordProviderCapacitySuccess,
  releaseProviderCapacityProbe,
  settleProviderCapacityProbeExhausted,
  tryAcquireGeminiScopeProbe,
  type GeminiCapacityScopeBlock,
  type ProviderCapacityProbe,
} from '../providerCapacityState';

export { nextPacificMidnightMs };

const DEFAULT_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const DEFAULT_MODEL = 'gemini-decision-2';
const REQUEST_TIMEOUT_MS = 20_000;
export const DECISION_2_OPERATION = 'unified-admission-decision2';

export interface UnifiedCallLogger {
  reserve: (input: { role: 'PRIMARY' | 'SECOND'; provider: string; model: string; channelId: string; evidenceChecksum: string; requestMetadata: Record<string, unknown> }) => Promise<string | null>;
  complete: (input: { id: string; outcome: 'SUCCESS' | 'ERROR' | 'RATE_LIMITED' | 'SKIPPED'; latencyMs: number; inputTokens?: number | null; outputTokens?: number | null; errorCode?: string | null }) => Promise<void>;
}

export interface Decision2CapacityHooks {
  getScopeBlocks: (scopeKeys: string[], operation: string, nowMs: number) => Promise<Map<string, GeminiCapacityScopeBlock>>;
  tryAcquireProbe: (scopeKey: string, operation: string) => Promise<ProviderCapacityProbe | null>;
  releaseProbe: (probe: ProviderCapacityProbe) => Promise<void>;
  settleProbeExhausted?: (probe: ProviderCapacityProbe, input: { reasonCode: string; resumeAt: number }) => Promise<boolean>;
  recordExhausted: (input: {
    provider: 'gemini';
    scopeKey: string;
    operation: string;
    state: 'EXHAUSTED' | 'BLOCKED';
    reasonCode: string;
    resumeAt: number;
  }) => Promise<number>;
  recordSuccess: (input: {
    provider: 'gemini';
    scopeKey: string;
    operation: string;
    observedAt: number;
    probeLeaseUntil?: string | null;
    probeOperation?: string | null;
  }) => Promise<void>;
}

const DEFAULT_CAPACITY_HOOKS: Decision2CapacityHooks = {
  getScopeBlocks: (scopeKeys, operation, nowMs) => getGeminiCapacityScopeBlocks(scopeKeys, operation, nowMs),
  tryAcquireProbe: (scopeKey, operation) => tryAcquireGeminiScopeProbe(scopeKey, operation),
  releaseProbe: probe => releaseProviderCapacityProbe(probe),
  settleProbeExhausted: (probe, input) => settleProviderCapacityProbeExhausted(probe, input),
  recordExhausted: input => recordProviderCapacityExhausted(input),
  recordSuccess: input => recordProviderCapacitySuccess(input),
};

interface GeminiKeySlot {
  routeId: string;
  key: string;
  orgId: string;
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
    slots.push({ routeId: `gemini-${slot}`, key, orgId: geminiOrgIdForSlot(env, slot) });
  }
  return slots;
}

/** Test/operator seam: clear in-process key cooldowns without restarting. */
export function resetDecision2Cooldowns(): void {
  cooldowns.clear();
  resetGeminiUnauthorizedRouteCacheForTests();
}

/**
 * True when every configured Decision 2 key is inside its in-process
 * cooldown (429/503 rate-limit windows or fingerprinted 401 blocks, which
 * never reach the durable provider_capacity_state circuit). Admission's
 * Guardrail-1 precheck ORs this with the durable circuit so a cooling
 * Decision 2 routes to the GLM tier instead of parking as PROVIDER_DEFERRED.
 */
export function decision2AllKeysCooling(env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): boolean {
  const slots = geminiKeySlots(env);
  if (!slots.length) return false;
  return slots.every(slot => (
    cooldownRemaining(slot.routeId, nowMs) > 0
    || isGeminiRouteUnauthorizedBlocked({ id: slot.routeId, key: slot.key, orgId: slot.orgId }, nowMs)
  ));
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
function rateLimitCooldownInfo(response: Response, bodyText: string, nowMs: number): { untilMs: number; isDaily: boolean } {
  const quota = extractGoogleQuotaFailure({ message: bodyText });
  if (quota.quotaScope === 'DAILY' || /per[\s_-]*day|\bRPD\b/i.test(bodyText)) {
    return { untilMs: nextPacificMidnightMs(nowMs), isDaily: true };
  }
  if (quota.retryAfterMs != null) return { untilMs: nowMs + quota.retryAfterMs, isDaily: false };
  const retryAfter = String(response.headers?.get?.('retry-after') || '').trim();
  const retryAfterSeconds = Number(retryAfter);
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    return { untilMs: nowMs + Math.round(retryAfterSeconds * 1000), isDaily: false };
  }
  // Retry-After also permits an HTTP-date; Number(...) is NaN for that form
  // and must not silently degrade the cooldown to the 60s fallback.
  const retryAfterDateMs = Date.parse(retryAfter);
  if (Number.isFinite(retryAfterDateMs) && retryAfterDateMs > nowMs) {
    return { untilMs: retryAfterDateMs, isDaily: false };
  }
  return { untilMs: nowMs + 60_000, isDaily: false };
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

export async function callDecision2(input: {
  text: string;
  channelId: string;
  checksum: string;
  logger: UnifiedCallLogger;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  fetchImpl?: typeof fetch;
  capacity?: Partial<Decision2CapacityHooks>;
}): Promise<UnifiedProviderOutcome> {
  const env = input.env || process.env;
  const now = input.now || Date.now;
  const fetchImpl = input.fetchImpl || fetch;
  const capacity: Decision2CapacityHooks = { ...DEFAULT_CAPACITY_HOOKS, ...(input.capacity || {}) };
  const model = String(env.DECISION_2_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const endpoint = String(env.DECISION_2_ENDPOINT || DEFAULT_ENDPOINT).trim() || DEFAULT_ENDPOINT;
  const slots = geminiKeySlots(env);
  if (!slots.length) {
    return failure({ errorCode: 'DECISION2_NO_KEY_CONFIGURED', retryable: false, latencyMs: 0 });
  }
  const nowMs = now();
  const orgIds = [...new Set(slots.map(slot => slot.orgId))];
  let scopeBlocks: Map<string, GeminiCapacityScopeBlock>;
  try {
    scopeBlocks = await capacity.getScopeBlocks(orgIds, DECISION_2_OPERATION, nowMs);
  } catch (error) {
    return failure({
      errorCode: `DECISION2_CAPACITY_UNAVAILABLE:${error instanceof Error ? error.name : 'UNKNOWN'}`,
      retryable: true,
      latencyMs: 0,
    });
  }

  const inMemoryReady = slots.filter(slot => (
    cooldownRemaining(slot.routeId, nowMs) === 0
    && !isGeminiRouteUnauthorizedBlocked({ id: slot.routeId, key: slot.key, orgId: slot.orgId }, nowMs)
  ));
  const healthySlots = inMemoryReady.filter(slot => !scopeBlocks.has(slot.orgId));
  const probeEligibleSlots = inMemoryReady.filter(slot => scopeBlocks.get(slot.orgId)?.probeEligible === true);

  // Never call BLOCKED orgs before resume_at, orgs before resume_at, or orgs
  // with an active PROBING lease held by another worker. Rotate by org and
  // append reset-eligible orgs after healthy orgs so they remain available as
  // fallback routes (acquiring an atomic probe lease only if actually tried).
  const rotateByOrg = (list: GeminiKeySlot[]): GeminiKeySlot[] => {
    if (!list.length) return [];
    const byOrg = new Map<string, GeminiKeySlot[]>();
    for (const slot of list) {
      byOrg.set(slot.orgId, [...(byOrg.get(slot.orgId) || []), slot]);
    }
    const orgs = [...byOrg.keys()];
    const start = geminiRouteRotationStart(input.channelId || input.checksum, orgs.length);
    return [...orgs.slice(start), ...orgs.slice(0, start)].flatMap(org => byOrg.get(org) || []);
  };
  const ordered: GeminiKeySlot[] = [...rotateByOrg(healthySlots), ...rotateByOrg(probeEligibleSlots)];

  if (!ordered.length) {
    const resumeTimes: number[] = [];
    for (const slot of slots) {
      const local = Number(cooldowns.get(slot.routeId) || 0);
      if (local > nowMs) resumeTimes.push(local);
      const authExpiry = getGeminiRouteUnauthorizedExpiry({ id: slot.routeId, key: slot.key, orgId: slot.orgId }, nowMs);
      if (authExpiry && authExpiry > nowMs) resumeTimes.push(authExpiry);
      const block = scopeBlocks.get(slot.orgId);
      if (block?.resumeAt && block.resumeAt > nowMs) resumeTimes.push(block.resumeAt);
    }
    const nextReady = resumeTimes.length ? Math.min(...resumeTimes) : nowMs + 60_000;
    return failure({ errorCode: `DECISION2_ALL_KEYS_COOLING:${Math.max(0, nextReady - nowMs)}`, retryable: true, latencyMs: 0 });
  }

  let last: UnifiedProviderFailure | null = null;
  let retryableFailure: UnifiedProviderFailure | null = null;
  let permanentFailure: UnifiedProviderFailure | null = null;
  let authFailure: UnifiedProviderFailure | null = null;
  let nonAuthPermanentFailure: UnifiedProviderFailure | null = null;
  let attemptedCount = 0;
  let authCount = 0;
  const attemptedOrgs = new Set<string>();
  const attemptedRouteIds = new Set<string>();
  const exhaustedOrgs = new Set<string>();
  const persistedAuthOrgs = new Set<string>();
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
  const activeOrgProbes = new Map<string, ProviderCapacityProbe>();
  const settledProbeOrgs = new Set<string>();
  const pendingProbeBackoffs = new Map<string, { probe: ProviderCapacityProbe; reasonCode: string }>();
  const recordDeferredProbeBackoff = (orgId: string, probe: ProviderCapacityProbe | null, reasonCode: string): void => {
    if (!probe || settledProbeOrgs.has(orgId)) return;
    pendingProbeBackoffs.set(orgId, { probe, reasonCode });
  };
  let loopReturn: UnifiedProviderOutcome | null = null;
  try {
    for (const slot of ordered) {
      // Skip sibling keys whose org already hit 429/503 during this evaluation.
      if (exhaustedOrgs.has(slot.orgId)) continue;
      const slotRoute = { id: slot.routeId, key: slot.key, orgId: slot.orgId };
      if (isGeminiRouteUnauthorizedBlocked(slotRoute, now())) continue;
      const authBlockGenBeforeCall = getGeminiRouteUnauthorizedGeneration(slotRoute);
      const isProbeOrg = scopeBlocks.get(slot.orgId)?.probeEligible === true;
      let heldProbe: ProviderCapacityProbe | null = activeOrgProbes.get(slot.orgId) || null;
      if (isProbeOrg && !heldProbe) {
        heldProbe = await capacity.tryAcquireProbe(slot.orgId, DECISION_2_OPERATION).catch(() => null);
        if (!heldProbe) continue;
        activeOrgProbes.set(slot.orgId, heldProbe);
        if (isGeminiRouteUnauthorizedBlocked(slotRoute, now())) {
          continue;
        }
      }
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
          requestMetadata: {
            route: slot.routeId,
            org: slot.orgId,
            promptVersion: 'unified-admission-v1',
            budgetCharged: attemptIndex === 1,
          },
        });
      } catch (error) {
        loopReturn = failure({
          errorCode: `DECISION2_BUDGET_UNAVAILABLE:${error instanceof Error ? error.name : 'UNKNOWN'}`,
          retryable: true,
          latencyMs: 0,
        });
        break;
      }
      if (!callId) {
        loopReturn = failure({ errorCode: 'ADMISSION_SEMANTIC_BUDGET_EXHAUSTED', retryable: true, latencyMs: 0 });
        break;
      }
      try {
        attemptedOrgs.add(slot.orgId);
        attemptedRouteIds.add(slot.routeId);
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
          const rateLimited = response.status === 429 || response.status === 503;
          const unauthorized = response.status === 401;
          if (rateLimited) {
            const { untilMs, isDaily } = rateLimitCooldownInfo(response, errorText, now());
            setCooldown(slot.routeId, untilMs);
            exhaustedOrgs.add(slot.orgId);
            try {
              const targetOp = isDaily ? '*' : DECISION_2_OPERATION;
              await capacity.recordExhausted({
                provider: 'gemini',
                scopeKey: slot.orgId,
                operation: targetOp,
                state: 'EXHAUSTED',
                reasonCode: isDaily ? 'PROVIDER_QUOTA_DAILY' : `DECISION2_HTTP_${response.status}`,
                resumeAt: untilMs,
              });
              // If this probe held the wildcard ('*') row and received a non-daily
              // 429, settle the wildcard row healthy so it does not linger PROBING
              // and mask the newly recorded operation-specific cooldown.
              if (heldProbe && heldProbe.operation === '*' && !isDaily) {
                await capacity.recordSuccess({
                  provider: 'gemini',
                  scopeKey: slot.orgId,
                  operation: '*',
                  observedAt: startedAt,
                  probeLeaseUntil: heldProbe.leaseUntil,
                  probeOperation: heldProbe.operation,
                });
                settledProbeOrgs.add(slot.orgId);
                pendingProbeBackoffs.delete(slot.orgId);
              } else if (!heldProbe || heldProbe.operation === targetOp) {
                settledProbeOrgs.add(slot.orgId);
                pendingProbeBackoffs.delete(slot.orgId);
              }
            } catch {
              // Leave probe unsettled so outer finally releases the lease.
            }
          } else if (unauthorized) {
            const authUntilMs = markGeminiRouteUnauthorized({ id: slot.routeId, key: slot.key, orgId: slot.orgId }, now());
            // Persist an org-wide BLOCKED row immediately when this key is the
            // sole configured route in its org, even if sibling orgs stay healthy.
            // Shared-org pools keep sibling keys alive unless all fail below.
            if (slots.filter(candidate => candidate.orgId === slot.orgId).length === 1) {
              try {
                await capacity.recordExhausted({
                  provider: 'gemini',
                  scopeKey: slot.orgId,
                  operation: '*',
                  state: 'BLOCKED',
                  reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
                  resumeAt: authUntilMs,
                });
                persistedAuthOrgs.add(slot.orgId);
                pendingProbeBackoffs.delete(slot.orgId);
                // Only settle when there is no held probe or it leased '*'.
                // Leave an op-specific probe unsettled so outer finally releases it.
                if (!heldProbe || heldProbe.operation === '*') {
                  settledProbeOrgs.add(slot.orgId);
                }
              } catch {
                // Leave probe unsettled so outer finally releases the lease.
              }
            }
          }
          const errorCode = `DECISION2_HTTP_${response.status}`;
          // Only defer 90s org backoff for provider-side 5xx (non-503) and 403:
          // - 403 still lets shared-org siblings try under the held lease, and
          //   unanimous 401/403 upgrades to 24h BLOCKED (clearing this entry).
          // - A non-unanimous 403 (e.g. another org succeeds) still backs off 90s.
          // - 400 is a candidate/payload defect, not route capacity.
          if (!rateLimited && !unauthorized && (response.status === 403 || response.status >= 500)) {
            recordDeferredProbeBackoff(slot.orgId, heldProbe, errorCode);
          }
          let completeSucceeded = false;
          try {
            await input.logger.complete({
              id: callId,
              outcome: rateLimited ? 'RATE_LIMITED' : 'ERROR',
              latencyMs,
              inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
              outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
              errorCode,
            });
            completeSucceeded = true;
          } catch (error) {
            console.warn('[UnifiedAdmission] Decision 2 ledger complete failed:', error instanceof Error ? error.message : String(error));
          }
          // Only refund the attempt-1 budgetCharged slot after complete() releases it.
          if (unauthorized && completeSucceeded) {
            attemptIndex = Math.max(0, attemptIndex - 1);
          }
          recordFailure(failure({
            errorCode,
            retryable: rateLimited || response.status >= 500,
            latencyMs,
            inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
            outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
          }));
          if (response.status === 400) {
          // Diagnostic only: redacted, truncated summary of the provider's
          // reason. Does not alter routing (still stops trying further routes).
          console.warn(
            `[UnifiedAdmission] Decision 2 HTTP 400 route=${slot.routeId} channel=${input.channelId} detail=${summarizeGeminiErrorBody(body, { knownSecrets: [slot.key] })}`,
          );
          break;
        }
          continue;
        }
        const parsed = parseDecision2Response(body);
        if (!parsed) {
          // Response-shape defect: do not park the org or unrelated operations.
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
        cooldowns.delete(slot.routeId);
        clearGeminiRouteUnauthorized({ id: slot.routeId, key: slot.key, orgId: slot.orgId }, authBlockGenBeforeCall);
        pendingProbeBackoffs.delete(slot.orgId);
        try {
          await capacity.recordSuccess({
            provider: 'gemini',
            scopeKey: slot.orgId,
            operation: heldProbe?.operation || DECISION_2_OPERATION,
            observedAt: startedAt,
            probeLeaseUntil: heldProbe?.leaseUntil || null,
            probeOperation: heldProbe?.operation || null,
          });
          settledProbeOrgs.add(slot.orgId);
        } catch {
          // Leave probe unsettled so outer finally releases the lease.
        }
        await input.logger.complete({
          id: callId,
          outcome: 'SUCCESS',
          latencyMs,
          inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
          outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
        }).catch(error => console.warn('[UnifiedAdmission] Decision 2 ledger complete failed:', error instanceof Error ? error.message : String(error)));
        loopReturn = {
          ok: true,
          source: 'GEMINI_DECISION_2',
          model,
          provider: 'gemini',
          ...parsed,
          latencyMs,
          inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
          outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
          raw: { usage: body?.usage, route: slot.routeId, org: slot.orgId },
        };
        break;
      } catch (error) {
        const latencyMs = Math.max(0, now() - startedAt);
        const errorCode = error instanceof Error && error.name === 'TimeoutError'
          ? 'DECISION2_TIMEOUT'
          : `DECISION2_TRANSPORT:${error instanceof Error ? error.name : 'UNKNOWN'}`;
        recordDeferredProbeBackoff(slot.orgId, heldProbe, errorCode);
        await input.logger.complete({ id: callId, outcome: 'ERROR', latencyMs, errorCode }).catch(error => console.warn('[UnifiedAdmission] Decision 2 ledger complete failed:', error instanceof Error ? error.message : String(error)));
        recordFailure(failure({ errorCode, retryable: true, latencyMs }));
      }
    }
    if (loopReturn) return loopReturn;
    if (retryableFailure) return retryableFailure;
    if (authFailure && attemptedCount > 0 && authCount === attemptedCount) {
      const resumeAt = now() + 24 * 60 * 60_000;
      for (const org of attemptedOrgs) {
        if (persistedAuthOrgs.has(org)) continue;
        // Do not block a shared org if a sibling key was skipped due to rate-limit cooldown.
        const orgSlots = slots.filter(candidate => candidate.orgId === org);
        if (orgSlots.length > 1 && !orgSlots.every(candidate => attemptedRouteIds.has(candidate.routeId))) continue;
        try {
          await capacity.recordExhausted({
            provider: 'gemini',
            scopeKey: org,
            operation: '*',
            state: 'BLOCKED',
            reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
            resumeAt,
          });
          pendingProbeBackoffs.delete(org);
          if (activeOrgProbes.get(org)?.operation === '*') {
            settledProbeOrgs.add(org);
          }
        } catch {
          // Leave probe unsettled so outer finally releases the lease.
        }
      }
      return authFailure;
    }
    return nonAuthPermanentFailure
      || permanentFailure
      || last
      || failure({
        errorCode: probeEligibleSlots.length > 0 && healthySlots.length === 0 ? `DECISION2_ALL_KEYS_COOLING:${60_000}` : 'DECISION2_UNAVAILABLE',
        retryable: true,
        latencyMs: 0,
      });
  } finally {
    for (const [orgId, probe] of activeOrgProbes) {
      if (settledProbeOrgs.has(orgId)) continue;
      const pendingBackoff = pendingProbeBackoffs.get(orgId);
      if (pendingBackoff && capacity.settleProbeExhausted) {
        const settled = await capacity.settleProbeExhausted(probe, {
          reasonCode: pendingBackoff.reasonCode,
          resumeAt: now() + 90_000,
        }).catch(() => false);
        if (settled) continue;
      }
      await capacity.releaseProbe(probe).catch(() => undefined);
    }
  }
}
