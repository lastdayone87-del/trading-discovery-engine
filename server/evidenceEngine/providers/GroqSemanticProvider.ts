import { createHash, randomUUID } from 'node:crypto';
import { appendProviderCallEvent, resolveGroqSemanticCooldownExpiryMs } from '../../db';
import { MAX_CRAWL_RESPONSE_CHARS, readBoundedResponseText } from '../../crawlResponseBounds';
import {
  ProviderCallError,
  classifyProviderError,
  statusFor,
  type ProviderCallEvent,
} from '../../providerResilience';
import { recordProviderCapacityExhausted, recordProviderCapacitySuccess } from '../../providerCapacityState';
import { calibrateSemanticConfidence, SEMANTIC_CALIBRATION_VERSION } from '../semanticCalibration';
import { abortedByDeadline } from './abortReason';
import { defaultSemanticResultCachePort, isCacheableSemanticResult, semanticResultCacheKey, SEMANTIC_RESULT_CACHE_HIT_REASON, type SemanticResultCachePort } from '../semanticResultCache';
import { applySemanticPrefilter, recordSemanticPrefilterOutcome } from '../../semanticPrefilter';
import { classifySemanticPrompt, SEMANTIC_BATCH_PROMPT_VERSION, SEMANTIC_REPAIR_REQUEST_MARKER, semanticBatchConfig, semanticResultWasBatched } from '../semanticBatch';
import { hasSemanticVerdictCore, isSemanticResultShape } from '../semanticResultShape';
import { candidateDocumentRefs, citationsReferenceSuppliedDocuments } from '../semanticDocumentRefs';
import type { EvidenceCategory, EvidenceItem, EvidenceProvider, LayeredKnowledgeContext, RawChannelInput } from '../types';
import {
  buildSemanticPrompt,
  hasCreatorLevelSemanticContext,
  parseSemanticResult,
  semanticObservabilityFields,
  semanticRouteAttemptBudget,
  semanticAttemptBudgetError,
  semanticEvaluationBudgetFromInput,
  isLocalProviderDeferral,
  isSemanticAttemptBudgetError,
  providerAttemptsUsed,
  recordProviderAttempt,
  refundProviderAttempt,
  type SemanticAttemptBudget,
  SEMANTIC_FEATURE_VERSION,
  SEMANTIC_PROMPT_VERSION,
  type SemanticModelClient,
  type SemanticModelResult,
  type SemanticObservabilityContext,
} from './GeminiSemanticProvider';

import { DEFAULT_GROQ_CANDIDATE_MODEL, DEFAULT_GROQ_ADJUDICATOR_MODEL } from '../modelDefaults';
export { DEFAULT_GROQ_CANDIDATE_MODEL, DEFAULT_GROQ_ADJUDICATOR_MODEL };
export const GROQ_API_BASE_URL = 'https://api.groq.com/openai/v1/chat/completions';

export interface GroqRoute { id: string; key: string; orgId?: string; }

/**
 * Quota-fate label for a route slot. Slots may name a shared organization via
 * GROQ_ORG_ID (slot 1) / GROQ_ORG_ID_2..N; unnamed slots each form their own
 * independent organization (one key per org). Routes sharing an org label
 * share one quota pool: a 429 on one cools all of them and never fails over
 * into them. Routes with distinct orgs hold independent quotas.
 */
export function groqOrgIdForSlot(env: NodeJS.ProcessEnv, slotNumber: number): string {
  const name = slotNumber === 1 ? 'GROQ_ORG_ID' : `GROQ_ORG_ID_${slotNumber}`;
  const label = String(env[name] || '').trim();
  return label || `slot-${slotNumber}`;
}

/** Fate-sharing identity consumed by cooldown and failover decisions. */
export function groqRouteOrg(route: { orgId?: unknown }): string {
  const label = String(route.orgId || '').trim();
  // Fail-closed legacy default: routes without an org label (hand-built test
  // fixtures, never production-configured routes) are assumed to share one
  // quota pool, preserving the pre-multi-org no-spill behavior.
  return label || 'shared';
}

/**
 * Slot number for a Groq key env name, or null when the name is not a key
 * slot. Unbounded: any numeric suffix >= 2 is accepted (gaps allowed, no
 * maximum); malformed suffixes (`_0`, `_1`, `_X`, `_EXTRA`) never match.
 */
export function groqKeySlotNumber(name: string): number | null {
  if (name === 'GROQ_API_KEY') return 1;
  // No leading zeros: `GROQ_API_KEY_02` would otherwise load as slot 2 while
  // slot diagnostics check the canonical `GROQ_API_KEY_2` and miss it.
  const match = /^GROQ_API_KEY_(0|[1-9][0-9]*)$/.exec(name);
  if (!match) return null;
  const slot = Number(match[1]);
  return Number.isSafeInteger(slot) && slot >= 2 ? slot : null;
}

/** Configured key slot numbers (1-based) with a non-empty key. */
export function groqConfiguredSlotNumbers(env: NodeJS.ProcessEnv = process.env): number[] {
  return Object.keys(env)
    .map(name => groqKeySlotNumber(name))
    .filter((slot): slot is number => slot !== null)
    .filter(slot => String(env[slot === 1 ? 'GROQ_API_KEY' : `GROQ_API_KEY_${slot}`] || '').trim())
    .sort((a, b) => a - b);
}

/**
 * Env var names for configured key slots without an explicit org label (one
 * per configured slot). Used for advisory startup visibility: unlabeled
 * slots are independent orgs by default, so a non-empty result is logged,
 * never rejected.
 */
export function missingGroqOrgLabels(env: NodeJS.ProcessEnv = process.env): string[] {
  return groqConfiguredSlotNumbers(env)
    .filter(slot => !String(env[slot === 1 ? 'GROQ_ORG_ID' : `GROQ_ORG_ID_${slot}`] || '').trim())
    .map(slot => (slot === 1 ? 'GROQ_ORG_ID' : `GROQ_ORG_ID_${slot}`));
}

/**
 * Return only ordered, non-empty route slots; credentials never leave this process.
 *
 * Configuration (config-only, no code changes, no key-count limit):
 * - `GROQ_API_KEY`, `GROQ_API_KEY_2`, `GROQ_API_KEY_3`, ... — any slot number
 *   >= 2 matches; gaps are fine; empty/whitespace values are skipped;
 *   identical key values are deduplicated; unrecognized names
 *   (`GROQ_API_KEY_0`, `GROQ_API_KEY_X`) are ignored.
 * - `GROQ_ORG_ID`, `GROQ_ORG_ID_2`, ... — quota-fate label per slot. Keys
 *   sharing one Groq account MUST share one label: provider rate limits
 *   apply per organization, so unlabeled same-account keys do NOT multiply
 *   capacity and failover would spill into the same exhausted pool.
 *   Unlabeled slots default to independent orgs (`slot-N`).
 * Adding, removing, or rotating a key takes effect on the next call without
 * a restart (routes are discovered from the environment on every call) and
 * never logs key values (telemetry carries route ids and org labels only).
 */
export function configuredGroqRoutes(env: NodeJS.ProcessEnv = process.env): GroqRoute[] {
  const names = Object.keys(env).filter(name => groqKeySlotNumber(name) !== null);
  names.sort((a, b) => {
    const routeNumber = (name: string) => groqKeySlotNumber(name) as number;
    return routeNumber(a) - routeNumber(b);
  });
  const seen = new Set<string>();
  let counter = 0;
  const out: GroqRoute[] = [];
  for (const name of names) {
    const key = String(env[name] || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    counter++;
    const slotNumber = groqKeySlotNumber(name) as number;
    out.push({ id: `groq-${counter}`, key, orgId: groqOrgIdForSlot(env, slotNumber) });
  }
  return out;
}

/** Node clamps setTimeout delays above 2^31-1 to ~1ms; reject absurd values instead of firing immediately. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

function clampTimeoutMs(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(Math.floor(value), MAX_TIMEOUT_MS);
}

export function groqTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GROQ_PROVIDER_TIMEOUT_MS || '135000');
  return parsed > 0 ? clampTimeoutMs(parsed, 135000) : 135000;
}

/** Global provider-deadline rollout contract (mirrors the Gemini semantic call site). */
export function groqDeadlinesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PROVIDER_DEADLINES_ENABLED !== 'false';
}

/**
 * Shared in-process Groq rate-limit cooldown. A genuine provider 429 arms it;
 * while armed, every worker short-circuits before any fetch, so repeated
 * ticks cannot re-hit the same limit window. The persisted
 * provider_call_events ledger (provider='groq', RATE_LIMITED) carries the
 * cross-replica state consumed by the queue gate and retry timing; this
 * in-process flag is the fast path for repeated in-process workers.
 */
export const DEFAULT_GROQ_RATE_LIMIT_COOLDOWN_MS = 90_000;
/** Stable marker identifying Groq rate-limit failures for retry-timing alignment. */
export const GROQ_RATE_LIMITED_REASON = 'GROQ_RATE_LIMITED';

export function groqRateLimitCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GROQ_RATE_LIMIT_COOLDOWN_MS || '90000');
  return clampTimeoutMs(parsed, DEFAULT_GROQ_RATE_LIMIT_COOLDOWN_MS);
}

/** Per-organization in-process cooldown expiries (ms epoch), keyed by org label. No state is shared across organizations. */
const groqOrgCooldownUntilMs = new Map<string, number>();
/** Pool-wide remaining time: the maximum over all per-org windows. */
export function groqCooldownRemainingMs(nowMs: number = Date.now()): number {
  let remaining = 0;
  for (const untilMs of groqOrgCooldownUntilMs.values()) {
    remaining = Math.max(remaining, untilMs - nowMs);
  }
  return Math.max(0, remaining);
}

/** In-process cooldown remaining for one quota organization (never shared). */
export function groqOrgCooldownRemainingMs(orgId: string, nowMs: number = Date.now()): number {
  return Math.max(0, (groqOrgCooldownUntilMs.get(orgId) || 0) - nowMs);
}

function armGroqOrgCooldown(orgId: string, nowMs: number = Date.now()): void {
  groqOrgCooldownUntilMs.set(orgId, nowMs + groqRateLimitCooldownMs());
}

/**
 * Route-health quarantine for credentials rejected at the organization level
 * (`organization_restricted`). The key is route-scoped, not prompt-scoped:
 * advancing to another account can succeed, while retrying the same account
 * only burns time. In-process TTL state makes the skip immediate for every
 * worker in this replica; telemetry records the event for operators and other
 * replicas learn on their next attempt. Key values never enter this map.
 */
export const DEFAULT_GROQ_RESTRICTED_ROUTE_TTL_MS = 60 * 60 * 1000;
const groqOrgDisabledUntilMs = new Map<string, number>();
/**
 * Route-level credential rejection cache. A 401/403 is key-scoped, so it must
 * not suppress healthy sibling keys, but it also must not be re-tried on every
 * classification. Kept separate from the org quota cooldown.
 */
const groqRouteUnauthorizedUntilMs = new Map<string, number>();
export const DEFAULT_GROQ_UNAUTHORIZED_COOLDOWN_MS = 60 * 60_000;
function groqUnauthorizedCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(String(env.GROQ_UNAUTHORIZED_TTL_MS ?? '').trim());
  return Number.isFinite(parsed) && parsed > 0 ? clampTimeoutMs(parsed, DEFAULT_GROQ_UNAUTHORIZED_COOLDOWN_MS) : DEFAULT_GROQ_UNAUTHORIZED_COOLDOWN_MS;
}
function groqRouteCredentialKey(route: GroqRoute): string {
  // Route ids are positional and can be reassigned when keys are added or
  // removed; bind the credential cache to the key fingerprint instead.
  return createHash('sha256').update(route.key).digest('hex').slice(0, 24);
}
function groqRouteUnauthorizedRemainingMs(routeId: string, nowMs: number = Date.now()): number {
  const until = groqRouteUnauthorizedUntilMs.get(routeId);
  return until && until > nowMs ? until - nowMs : 0;
}
function markGroqRouteUnauthorized(routeId: string, nowMs: number = Date.now()): number {
  const until = nowMs + groqUnauthorizedCooldownMs();
  groqRouteUnauthorizedUntilMs.set(routeId, until);
  return until;
}

export function groqRestrictedRouteTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GROQ_RESTRICTED_ROUTE_TTL_MS || DEFAULT_GROQ_RESTRICTED_ROUTE_TTL_MS);
  return parsed > 0 ? clampTimeoutMs(parsed, DEFAULT_GROQ_RESTRICTED_ROUTE_TTL_MS) : DEFAULT_GROQ_RESTRICTED_ROUTE_TTL_MS;
}

/** In-process disabled-route remaining time for one quota organization. */
export function groqOrgDisabledRemainingMs(orgId: string, nowMs: number = Date.now()): number {
  return Math.max(0, (groqOrgDisabledUntilMs.get(orgId) || 0) - nowMs);
}

function disableGroqOrg(orgId: string, nowMs: number = Date.now()): number {
  const untilMs = nowMs + groqRestrictedRouteTtlMs();
  groqOrgDisabledUntilMs.set(orgId, untilMs);
  return untilMs;
}

export interface GroqRouteHealth {
  route: string;
  org: string;
  status: 'healthy'|'cooling'|'disabled'|'unauthorized';
  cooldownRemainingMs: number;
  disabledRemainingMs: number;
  unauthorizedRemainingMs?: number;
}

/** Credential-free route health for queue diagnostics and operator triage. */
export function getGroqRouteHealth(nowMs: number = Date.now()): GroqRouteHealth[] {
  return configuredGroqRoutes().map(route => {
    const org = groqRouteOrg(route);
    const disabledRemainingMs = groqOrgDisabledRemainingMs(org, nowMs);
    const cooldownRemainingMs = groqOrgCooldownRemainingMs(org, nowMs);
    return {
      route: route.id,
      org,
      status: disabledRemainingMs > 0 ? 'disabled' : groqRouteUnauthorizedRemainingMs(groqRouteCredentialKey(route), nowMs) > 0 ? 'unauthorized' : cooldownRemainingMs > 0 ? 'cooling' : 'healthy',
      cooldownRemainingMs,
      disabledRemainingMs,
      unauthorizedRemainingMs: groqRouteUnauthorizedRemainingMs(groqRouteCredentialKey(route), nowMs),
    };
  });
}

function groqPoolDisabledError(remainingMs: number): ProviderCallError {
  return Object.assign(
    new ProviderCallError('All configured Groq routes are temporarily disabled by provider restrictions.', 'CREDENTIALS_EXHAUSTED', true, {
      providerReasons: ['GROQ_ROUTE_POOL_DISABLED'],
      routeScoped: true,
      retryAfterMs: Math.max(0, remainingMs),
      cooldownUntilMs: Date.now() + Math.max(0, remainingMs),
    }),
    { groqRoutePoolDisabled: true },
  );
}

/** Test-only reset for the in-process restricted-route quarantine. */
export function resetGroqRouteHealthForTests(): void {
  groqOrgDisabledUntilMs.clear();
  groqRouteUnauthorizedUntilMs.clear();
}

/** Test-only reset for the in-process cooldown. */
export function resetGroqCooldownForTests(orgId?: string): void {
  if (orgId === undefined) {
    groqOrgCooldownUntilMs.clear();
    groqRouteUnauthorizedUntilMs.clear();
    return;
  }
  groqOrgCooldownUntilMs.delete(orgId);
}

function groqCooldownDeferredError(remainingMs: number): ProviderCallError {
  return Object.assign(
    new ProviderCallError('Groq semantic classification deferred during provider rate pressure.', 'RATE_LIMIT', true, {
      providerReasons: [GROQ_RATE_LIMITED_REASON],
    }),
    { groqCooldownDeferred: true, retryAfterMs: Math.max(0, remainingMs) },
  );
}

export interface GroqRouteFailoverOptions {
  /**
   * Synchronous per-org cooling read used to prefer healthy organizations.
   * Defaults to assuming no org is cooling (failover still advances across
   * orgs on a 429; same-org 429s never spill regardless of this predicate).
   */
  isOrgCooling?: (orgId: string) => boolean;
  /**
   * Failover-wide deadline (ms epoch): no new route attempt starts once it
   * has passed, bounding total failover time for latency-sensitive callers.
   * Absent by default (existing callers behave exactly as before).
   */
  deadlineAtMs?: number;
  nowMs?: () => number;
  /** Caller cancellation: no route may start after this signal aborts. */
  signal?: AbortSignal;
  /**
   * Content/model-output failures repeat across accounts at temperature 0.
   * Try at most this many routes before surfacing the failure instead of
   * spending one paced request per remaining account.
   */
  maxContentFailures?: number;
  /**
   * Bounded cross-org spill for 401/403 credential rejections. One bad key
   * may be isolated, but a systemic revocation must not fan out across every
   * configured organization in one request.
   */
  maxUnauthorizedFailures?: number;
  /** Max route calls in this failover; defaults to the gateway attempt budget. */
  maxAttempts?: number;
  /** Shared global per-evaluation budget across providers; decremented per call. */
  budget?: SemanticAttemptBudget;
  /** True on the classification path: applies the per-provider cap even without a budget object. */
  classification?: boolean;
}

const DEFAULT_GROQ_MAX_CONTENT_FAILURES = 2;
function isGroqContentFailure(error: unknown): boolean {
  if (!(error instanceof ProviderCallError)) return false;
  const reasons = Array.isArray(error.providerReasons) ? error.providerReasons : [];
  return reasons.includes('GROQ_JSON_VALIDATION_FAILED') || reasons.includes('GROQ_SEMANTIC_CONTENT_INVALID');
}

class GroqRouteCachedUnauthorizedError extends Error {
  readonly groqRouteCachedUnauthorized = true;
  constructor() { super('Groq route credential is already cached as unauthorized.'); }
}

function groqFailoverCancelled(signal?: AbortSignal): ProviderCallError {
  return new ProviderCallError('Groq route failover cancelled by caller.', 'CANCELLED', true, { cause: signal?.reason });
}

export async function runGroqRouteFailover<T>(
  routes: GroqRoute[],
  call: (route: GroqRoute) => Promise<T>,
  opts?: GroqRouteFailoverOptions,
): Promise<T> {
  const isCooling = opts?.isOrgCooling ?? (() => false);
  let lastError: unknown;
  let contentFailures = 0;
  let unauthorizedFailures = 0;
  const maxContentFailures = Math.max(1, Math.floor(opts?.maxContentFailures ?? DEFAULT_GROQ_MAX_CONTENT_FAILURES));
  // Default spans the configured pool so leading dead/expired keys cannot
  // starve a healthy key behind them. Explicit caps remain honored for
  // callers that want a tighter systemic-revocation fuse.
  const maxUnauthorizedFailures = Math.max(1, Math.floor(opts?.maxUnauthorizedFailures ?? Math.max(3, routes.length)));
  const tried = new Set<GroqRoute>();
  // Stable order, healthy orgs first: configured order is preserved within
  // each group, so single-org deployments behave exactly as before.
  const nowMs = opts?.nowMs ?? Date.now;
  const ordered = routes
    .filter(route => groqRouteUnauthorizedRemainingMs(groqRouteCredentialKey(route), nowMs()) <= 0)
    .sort(
      (a, b) => Number(isCooling(groqRouteOrg(a))) - Number(isCooling(groqRouteOrg(b))),
    );
  if (!ordered.length) {
    throw new ProviderCallError('Groq route credentials are cooling down.', 'CREDENTIALS_EXHAUSTED', true, {
      routeScoped: true,
      retryAfterMs: Math.min(...routes.map(route => groqRouteUnauthorizedRemainingMs(groqRouteCredentialKey(route), nowMs()))),
      providerReasons: ['PROVIDER_ROUTE_UNAUTHORIZED'],
    });
  }
  // Opt-in cap: classification (budget attached or classification:true) is
  // capped; other callers (vocabulary extraction) keep their existing
  // route/deadline policy uncapped here.
  const maxAttempts = opts?.maxAttempts ?? ((opts?.budget || opts?.classification) ? semanticRouteAttemptBudget() : Number.POSITIVE_INFINITY);
  let attemptsMade = 0;
  for (const route of ordered) {
    if (tried.has(route)) continue;
    if (attemptsMade >= maxAttempts || providerAttemptsUsed(opts?.budget, 'groq') >= maxAttempts) {
      const globalExhausted = !!(opts?.budget && opts.budget.remaining <= 0);
      throw semanticAttemptBudgetError(globalExhausted ? 'global' : 'provider', lastError);
    }
    if (opts?.budget && opts.budget.remaining <= 0) throw semanticAttemptBudgetError('global', lastError);
    if (opts?.signal?.aborted) {
      if (abortedByDeadline(opts.signal)) {
        throw new ProviderCallError('Groq route failover deadline exhausted.', 'TIMEOUT', true, { cause: opts.signal.reason });
      }
      throw groqFailoverCancelled(opts.signal);
    }
    if (opts?.deadlineAtMs !== undefined && (opts?.nowMs ?? Date.now)() >= opts.deadlineAtMs) {
      throw lastError || new ProviderCallError('Groq route pool aggregate deadline exhausted.', 'TIMEOUT', true);
    }
    // A 429 marks its whole organization tried (see catch below), so this
    // head-pick always lands on the next eligible independent org — a
    // same-org sibling of an exhausted account is never retried.
    if (tried.has(route)) continue;
    tried.add(route);
    // A paced wait can outlast the aggregate budget: recheck before calling
    // so an expired budget skips the fetch instead of wasting quota on a
    // result the caller has already abandoned.
    if (opts?.deadlineAtMs !== undefined && (opts?.nowMs ?? Date.now)() >= opts.deadlineAtMs) {
      throw lastError || new ProviderCallError('Groq route pool aggregate deadline exhausted.', 'TIMEOUT', true);
    }
    // Count only attempts that actually reach the upstream call below.
    attemptsMade += 1;
    recordProviderAttempt(opts?.budget, 'groq');
    if (opts?.budget) opts.budget.remaining -= 1;
    try {
      return await call(route);
    } catch (error) {
      if ((error as { groqRouteCachedUnauthorized?: unknown } | null)?.groqRouteCachedUnauthorized === true) {
        // A queued call found the credential rejected while it waited for the
        // org pacing slot. Skip it without renewing the cache or counting a
        // second failure. No upstream call happened: refund the attempt slot.
        attemptsMade -= 1;
        refundProviderAttempt(opts?.budget, 'groq');
        if (opts?.budget) opts.budget.remaining += 1;
        continue;
      }
      if (isLocalProviderDeferral(error)) {
        attemptsMade -= 1;
        refundProviderAttempt(opts?.budget, 'groq');
        if (opts?.budget) opts.budget.remaining += 1;
      }
      lastError = error;
      // Caller cancellation is terminal: keep retries for provider timeouts,
      // but never spend another org's quota on an abandoned evaluation.
      if (opts?.signal?.aborted) throw error;
      if (error instanceof ProviderCallError && error.errorClass === 'RATE_LIMIT') {
        const failedOrg = failedGroqOrg(error, route);
        // Same-org routes share one quota pool: mark them all tried so the
        // loop head selects the next independent org (burst-multiplication
        // protection). Different-org routes hold independent quotas.
        for (const candidate of ordered) {
          if (groqRouteOrg(candidate) === failedOrg) tried.add(candidate);
        }
        if (!ordered.some(candidate => !tried.has(candidate))) throw error;
        continue;
      }
      if (isGroqContentFailure(error)) {
        // Invalid/missing model output is independent of the account. Cap
        // route attempts so a deterministic bad completion cannot burn the
        // whole pool, then surface the failure to the caller/fallback.
        contentFailures++;
        if (contentFailures >= maxContentFailures) throw error;
        continue;
      }
      if (error instanceof ProviderCallError && error.routeScoped) {
        // An organization restriction belongs to every route in that account,
        // so skip its siblings. A rejected credential (401/403) belongs to the
        // single key only: sibling keys may still be valid, so advance to them
        // instead of suppressing the whole org.
        const reasons = Array.isArray(error.providerReasons) ? error.providerReasons : [];
        if (reasons.includes('GROQ_ORGANIZATION_RESTRICTED')) {
          const failedOrg = failedGroqOrg(error, route);
          for (const candidate of ordered) {
            if (groqRouteOrg(candidate) === failedOrg) tried.add(candidate);
          }
        } else if (reasons.includes('PROVIDER_ROUTE_UNAUTHORIZED')) {
          markGroqRouteUnauthorized(groqRouteCredentialKey(route), nowMs());
          unauthorizedFailures++;
          // A 401/403 never spent model/token capacity. Refund the attempt
          // slot so expired keys ahead of the healthy route cannot exhaust
          // the small semantic route budget; maxUnauthorizedFailures still
          // bounds systemic revocation across the pool.
          attemptsMade -= 1;
          refundProviderAttempt(opts?.budget, 'groq');
          if (opts?.budget) opts.budget.remaining += 1;
          if (unauthorizedFailures >= maxUnauthorizedFailures) throw error;
        }
        if (!ordered.some(candidate => !tried.has(candidate))) throw error;
        continue;
      }
      if (!(error instanceof ProviderCallError) || !error.retryable) throw error;
    }
  }
  throw lastError || new ProviderCallError('No configured Groq route is available.', 'TRANSIENT', true);
}

export const GROQ_VOCABULARY_OPERATION = 'vocabulary-extraction';
export const DEFAULT_GROQ_VOCABULARY_MODEL = DEFAULT_GROQ_CANDIDATE_MODEL;
export const DEFAULT_GROQ_VOCABULARY_MIN_INTERVAL_MS = 2500;
export const DEFAULT_GROQ_VOCABULARY_AGGREGATE_TIMEOUT_MS = 120_000;
export const DEFAULT_GROQ_EMIT_BUDGET_MS = 2500;

/**
 * Emits one telemetry event under a hard time budget. A hung or failing write
 * is dropped instead of stalling the caller: telemetry must never delay or
 * reclassify an extraction attempt. The timer is always cleared, so settled
 * emits leave no scheduled work behind.
 */
async function emitBounded(
  emit: (event: ProviderCallEvent) => Promise<void>,
  event: ProviderCallEvent,
  budgetMs: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      emit(event).catch(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.max(0, budgetMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function groqVocabularyMinIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GROQ_VOCABULARY_MIN_INTERVAL_MS || '2500');
  return clampTimeoutMs(parsed, DEFAULT_GROQ_VOCABULARY_MIN_INTERVAL_MS);
}

export function groqVocabularyAggregateMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GROQ_VOCABULARY_AGGREGATE_TIMEOUT_MS || '120000');
  return parsed > 0 ? clampTimeoutMs(parsed, DEFAULT_GROQ_VOCABULARY_AGGREGATE_TIMEOUT_MS) : DEFAULT_GROQ_VOCABULARY_AGGREGATE_TIMEOUT_MS;
}

interface GroqVocabularyOrgPaceState {
  tail: Promise<void>;
  lastStartMs: number;
}

const groqVocabularyOrgPace = new Map<string, GroqVocabularyOrgPaceState>();

/** Test-only reset for extraction pacing (one org, or all when omitted). */
export function resetGroqVocabularyPacingForTests(orgId?: string): void {
  if (orgId === undefined) {
    groqVocabularyOrgPace.clear();
    return;
  }
  groqVocabularyOrgPace.delete(orgId);
}

/**
 * Runs fn under the organization's pacing gate. Callers serialize through a
 * per-org promise chain, then wait out the minimum interval measured from the
 * last actual start — concurrent callers space out instead of bunching, and
 * an abandoned holder always releases via finally, so no slot can poison
 * later calls. Same-org keys share one bucket (one quota pool by provider
 * design); independent orgs pace independently. Cross-process coordination is
 * intentionally out of scope (single-container deployment): the persisted
 * cooldown ledger remains the cross-replica backstop, and any 429 arms the
 * shared per-org cooldown.
 */
export async function withGroqOrgPacingSlot<T>(
  orgId: string,
  minIntervalMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
  fn: () => Promise<T>
): Promise<T> {
  let state = groqVocabularyOrgPace.get(orgId);
  if (!state) {
    state = { tail: Promise.resolve(), lastStartMs: 0 };
    groqVocabularyOrgPace.set(orgId, state);
  }
  const prev = state.tail;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  state.tail = prev.then(() => gate);
  try {
    await prev;
    const waitMs = state.lastStartMs + Math.max(0, minIntervalMs) - now();
    if (waitMs > 0) await sleep(waitMs);
    state.lastStartMs = now();
    return await fn();
  } finally {
    release();
  }
}

export interface GroqTextCompletionDeps {
  emit?: (event: ProviderCallEvent) => Promise<void>;
  persistedCooldownExpiryMs?: (orgId?: string) => Promise<number | undefined>;
  minIntervalMs?: number;
  timeoutMs?: number;
  aggregateMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  /**
   * Content admissibility decided by the caller (which owns sources and the
   * admission rules). A false verdict fails the route as non-retryable so
   * failover breaks to the cross-model fallback instead of burning more
   * same-model quota or recording a false success.
   */
  validateContent?: (content: string) => boolean;
  /**
   * Invoked immediately before each real HTTP request. Failover can try
   * several routes; callers use this to account actual requests separately
   * from the single logical call.
   */
  onRequestAttempt?: () => void;
  /**
   * Invoked with the provider's text content for every response, before any
   * JSON/admissibility validation. Failed or retried attempts are still
   * billable output and must reach the caller's cost ledger.
   */
  onResponseText?: (content: string) => void;
  /**
   * Hard time budget for each telemetry emit inside the adapter. Telemetry is
   * best-effort: a hung provider_call_events write must not stall the internal
   * failover promise (delaying the next route or turning a completed fetch
   * into an aggregate TIMEOUT) or hold a pool connection past the caller's
   * bound. Defaults to DEFAULT_GROQ_EMIT_BUDGET_MS; tests inject a stub.
   */
  emitBudgetMs?: number;
}

/**
 * Raw text completion over the Groq route pool for vocabulary extraction.
 * Reuses route discovery (unbounded key slots — adding keys is config-only),
 * per-org cooldowns, org-aware failover, bounded bodies, pacing, and the
 * shared error taxonomy; the semantic-classification path is untouched.
 * Returns undefined when no keys are configured (fail-closed, no fetch).
 * Callers parse via parseNativeVocabularyResponse, which skips non-JSON
 * output, so provider prose can never become vocabulary.
 */
export async function runGroqTextCompletion(
  input: { prompt: string; model?: string; operation?: string },
  deps?: GroqTextCompletionDeps
): Promise<string | undefined> {
  const routes = configuredGroqRoutes();
  if (!routes.length) return undefined;
  // Cooling pre-filter (extraction-local): known-cooling orgs are excluded
  // before pacing or fetching, so no wait is spent on a short-circuit and
  // fallback stays fast. The shared failover loop is untouched (semantic
  // behavior identical); expiry is time-based so orgs rejoin on their own.
  const usable = routes.filter(route =>
    groqOrgCooldownRemainingMs(groqRouteOrg(route)) <= 0 &&
    groqOrgDisabledRemainingMs(groqRouteOrg(route)) <= 0
  );
  if (!usable.length) {
    // Report the earliest route that can become usable, not the longest ban:
    // a mixed cooling/quarantined pool is not "all disabled", and a route
    // whose 90s cooldown ends first makes the pool usable before a one-hour
    // quarantine elsewhere expires.
    const remainingByRoute = routes.map(route => {
      const org = groqRouteOrg(route);
      return Math.max(groqOrgDisabledRemainingMs(org), groqOrgCooldownRemainingMs(org));
    });
    const earliestRemainingMs = Math.max(0, Math.min(...remainingByRoute));
    const everyRouteDisabled = routes.every(route => groqOrgDisabledRemainingMs(groqRouteOrg(route)) > 0);
    if (everyRouteDisabled) throw groqPoolDisabledError(earliestRemainingMs);
    throw Object.assign(
      new ProviderCallError('Groq routes cooling; deferring.', 'RATE_LIMIT', true, {
        providerReasons: [GROQ_RATE_LIMITED_REASON],
      }),
      { groqCooldownDeferred: true, retryAfterMs: earliestRemainingMs }
    );
  }
  const operation = input.operation || GROQ_VOCABULARY_OPERATION;
  const model = input.model || process.env.GROQ_CANDIDATE_MODEL || DEFAULT_GROQ_VOCABULARY_MODEL;
  const timeoutMs = deps?.timeoutMs ?? groqTimeoutMs();
  const emit = deps?.emit ?? emitGroqEvent;
  const emitBudgetMs = deps?.emitBudgetMs ?? DEFAULT_GROQ_EMIT_BUDGET_MS;
  const persistedCooldownExpiryMs = deps?.persistedCooldownExpiryMs ?? defaultPersistedCooldownExpiryMs;
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const now = deps?.nowMs ?? Date.now;
  const sleep = deps?.sleepMs ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const minIntervalMs = deps?.minIntervalMs ?? groqVocabularyMinIntervalMs();
  // Aggregate deadline: the whole pool attempt (all routes) stays bounded so
  // Gemini fallback is reached in finite time. Per-attempt timers below take
  // the minimum of the route timeout and the remaining aggregate budget.
  const deadlineAtMs = now() + (deps?.aggregateMs ?? groqVocabularyAggregateMs());
  // Outer bound: pacing sleeps, cooldown-ledger reads, and telemetry emits
  // are individually small but unbounded in principle. The race guarantees
  // caller progress (Gemini fallback) by the aggregate deadline even if an
  // inner wait stalls. A late inner settlement still emits its telemetry but
  // its result is discarded — double-spend with fallback is possible but rare
  // and deduped downstream.
  const pending = runGroqRouteFailover(usable, async route => {
    const started = Date.now();
    const controller = new AbortController();
    // Extraction always enforces a finite deadline, independent of the
    // general provider-deadline rollout flag: a stalled request or body must
    // fail into fallback, never hang the caller.
    const attemptTimeoutMs = Math.max(1, Math.min(timeoutMs, deadlineAtMs - Date.now()));
    const attemptDeadlineMs = started + attemptTimeoutMs;
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
    const orgId = groqRouteOrg(route);
    const base = {
      id: randomUUID(), provider: 'groq', operation,
      requestMetadata: { groqRoute: route.id, groqOrg: orgId, groqModel: model, groqCallStartedAt: new Date(started).toISOString() }, attempt: 1,
      reservedCost: 0, policyVersion: 'provider-resilience-v1',
    };
    try {
      const remainingMs = groqOrgCooldownRemainingMs(orgId);
      if (remainingMs > 0) throw groqCooldownDeferredError(remainingMs);
      // Bounded ledger read: a stalled database must not outlive the
      // aggregate budget. Timeout or failure fails open (the in-process
      // cooldown and 429-driven arming remain authoritative). The losing
      // timer is always cleared so settled lookups retain no resources.
      // The budget is also bounded by the attempt deadline: preflight waits
      // must not consume the timeout and then fetch with a pre-aborted
      // signal — the attempt is abandoned as soon as either bound lapses.
      let persistedExpiryMs: number | undefined;
      let lookupTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const lookupBudgetMs = Math.max(0, Math.min(deadlineAtMs, attemptDeadlineMs) - now());
        if (lookupBudgetMs <= 0) {
          persistedExpiryMs = undefined;
        } else {
          persistedExpiryMs = await new Promise<number | undefined>(resolve => {
            let settled = false;
            lookupTimer = setTimeout(() => {
              if (!settled) {
                settled = true;
                resolve(undefined);
              }
            }, lookupBudgetMs);
            persistedCooldownExpiryMs(orgId).then(
              value => {
                if (!settled) {
                  settled = true;
                  resolve(value);
                }
              },
              () => {
                if (!settled) {
                  settled = true;
                  resolve(undefined);
                }
              }
            );
          });
        }
      } catch {
        persistedExpiryMs = undefined;
      } finally {
        if (lookupTimer !== undefined) clearTimeout(lookupTimer);
      }
      if (persistedExpiryMs !== undefined && persistedExpiryMs > Date.now()) {
        const known = groqOrgCooldownUntilMs.get(orgId) || 0;
        groqOrgCooldownUntilMs.set(orgId, Math.max(known, persistedExpiryMs));
        throw groqCooldownDeferredError(persistedExpiryMs - Date.now());
      }
      // Paced start, serialized per org: cooldown preflight is complete, and
      // the gate re-checks both the cooldown (another caller may have armed
      // it while this call waited) and the budget before fetching.
      return await withGroqOrgPacingSlot(orgId, minIntervalMs, now, sleep, async () => {
        // Another call may have rejected this credential while this one waited
        // for the org pacing slot; recheck before spending a fetch.
        if (groqRouteUnauthorizedRemainingMs(groqRouteCredentialKey(route)) > 0) {
          throw new GroqRouteCachedUnauthorizedError();
        }
        const recooledMs = groqOrgCooldownRemainingMs(orgId);
        if (recooledMs > 0) throw groqCooldownDeferredError(recooledMs);
        if (Date.now() >= Math.min(deadlineAtMs, attemptDeadlineMs)) {
          throw new ProviderCallError('Groq extraction exceeded its aggregate deadline.', 'TIMEOUT', true);
        }
        deps?.onRequestAttempt?.();
        const res = await fetchImpl(GROQ_API_BASE_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${route.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: input.prompt }],
          ...groqRequestExtras(),
        }),
        signal: controller.signal,
      });
      const bounded = await readBoundedResponseText(res);
      if (bounded.truncated) {
        throw Object.assign(
          new Error(`Groq response exceeded the ${MAX_CRAWL_RESPONSE_CHARS}-char bound.`),
          { status: res.status },
        );
      }
      const text = bounded.text;
      if (!res.ok) {
        throw classifyGroqHttpError(res.status, text);
      }
      const content = (JSON.parse(text) as any)?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content) {
        throw new ProviderCallError('Groq returned no message content.', 'TRANSIENT', false, {
          status: res.status,
        });
      }
      // Account every content response before validation. A rejected or
      // malformed completion still consumed provider output, so it belongs in
      // the same budget ledger as the final successful call.
      deps?.onResponseText?.(content);
      // Content must parse as JSON (mirroring the caller's parser). All
      // content failures below are non-retryable within the pool: an empty,
      // braceless, or malformed-but-complete completion repeats identically
      // at temperature 0 with json_object mode, so retrying would burn one
      // paced attempt per remaining org. Failover breaks immediately toward
      // Gemini instead. Telemetry carries metadata only, never content.
      // Whether the JSON carries usable vocabulary is decided caller-side,
      // where a different model (Gemini) can still be tried.
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        throw new ProviderCallError('Groq returned no JSON object.', 'TRANSIENT', false, {
          status: res.status,
        });
      }
      try {
        JSON.parse(jsonMatch[0]);
      } catch {
        // Truncation (bounded body above) stays retryable: another attempt
        // may return complete output. Malformed-but-complete JSON will not —
        // at temperature 0 with json_object mode it repeats identically —
        // so it breaks failover immediately toward Gemini instead of burning
        // one paced attempt per remaining org.
        throw new ProviderCallError('Groq returned malformed JSON.', 'TRANSIENT', false, {
          status: res.status,
        });
      }
      // SUCCESS means the provider returned a well-formed completion;
      // extraction yield (usable vocabulary) is measured downstream by the
      // caller and admission counts. Retrying another same-model org on
      // content issues would burn independent quota for an identical prompt,
      // so content problems fall through to the cross-model Gemini fallback.
      if (deps?.validateContent && !deps.validateContent(content)) {
        throw new ProviderCallError('Groq completion has no admissible vocabulary.', 'TRANSIENT', false, {
          status: res.status,
        });
      }
      await emitBounded(emit, {
        ...base, status: 'SUCCESS', latencyMs: Date.now() - started,
        actualCost: 0, occurredAt: new Date().toISOString(),
      }, emitBudgetMs);
      return content;
      });
    } catch (error) {
      const aborted = controller.signal.aborted;
      const typed = aborted
        ? new ProviderCallError(`Groq call exceeded ${timeoutMs}ms deadline.`, 'TIMEOUT', true, { cause: error })
        : classifyProviderError(error);
      if (!aborted && typed.errorClass === 'RATE_LIMIT' && (error as { groqCooldownDeferred?: unknown })?.groqCooldownDeferred !== true) {
        armGroqOrgCooldown(orgId);
      }
      const reasons = Array.isArray((typed as { providerReasons?: unknown }).providerReasons)
        ? ((typed as { providerReasons?: unknown }).providerReasons as string[]).map(String)
        : [];
      if (typed.errorClass === 'RATE_LIMIT') {
        if (!reasons.includes(GROQ_RATE_LIMITED_REASON)) {
          (typed as { providerReasons?: string[] }).providerReasons = [...reasons, GROQ_RATE_LIMITED_REASON];
        }
      }
      if (typed.routeScoped) (typed as { groqOrg?: string }).groqOrg = orgId;
      const failureMetadata: Record<string, string> = {};
      if (reasons.includes('GROQ_ORGANIZATION_RESTRICTED')) {
        const disabledUntilMs = disableGroqOrg(orgId);
        failureMetadata.groqRouteDisabled = 'true';
        failureMetadata.groqDisabledUntilMs = String(disabledUntilMs);
        console.warn(JSON.stringify({
          event: 'groq_route_disabled', route: route.id, org: orgId,
          reason: 'GROQ_ORGANIZATION_RESTRICTED', disabledUntilMs,
          timestamp: new Date().toISOString(),
        }));
      }
      const deferred = (error as { groqCooldownDeferred?: unknown })?.groqCooldownDeferred === true;
      await emitBounded(emit, {
        ...base, status: statusFor(typed), latencyMs: Date.now() - started,
        actualCost: 0, errorClass: typed.errorClass, occurredAt: new Date().toISOString(),
        requestMetadata: {
          ...base.requestMetadata,
          ...(deferred ? { groqCooldownDeferral: 'true' } : {}),
          ...failureMetadata,
        },
      }, emitBudgetMs);
      throw typed;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, {
    isOrgCooling: orgId => groqOrgCooldownRemainingMs(orgId) > 0,
    deadlineAtMs,
    nowMs: now,
  });
  let aggregateTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    pending.catch(() => undefined);
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        aggregateTimer = setTimeout(
          () => reject(new ProviderCallError('Groq extraction exceeded its aggregate deadline.', 'TIMEOUT', true)),
          Math.max(0, deadlineAtMs - now())
        );
      }),
    ]);
  } finally {
    if (aggregateTimer !== undefined) clearTimeout(aggregateTimer);
  }
}

/** Organization that produced a rate-limit failure: carried on the error when present, else the attempting route's org. */
function failedGroqOrg(error: unknown, route: GroqRoute): string {
  const carried = (error as { groqOrg?: unknown }).groqOrg;
  const label = String(carried || '').trim();
  return label || groqRouteOrg(route);
}

export const GROQ_MAX_BATCH_COMPLETION_TOKENS = 8192;

/**
 * Stable fingerprint of the settings that change the Groq model-facing call.
 * Part of the semantic cache identity: changing a prompt cap, completion
 * allowance, or reasoning effort must not replay results generated under the
 * previous configuration.
 */
export function groqRequestSettingsKey(env: NodeJS.ProcessEnv = process.env): string {
  const completion = Math.max(1, Math.floor(Number(env.GROQ_MAX_COMPLETION_TOKENS || '800')) || 800);
  return [
    `chars=${groqMaxPromptChars(env)}`,
    `tokens=${groqMaxPromptTokens(env)}`,
    `completion=${completion}`,
    `reasoning=${env.GROQ_REASONING_EFFORT || ''}`,
  ].join('|');
}

/**
 * Request extras for one Groq completion. A batch call asks the model for one
 * result object per submitted channel, so the completion allowance scales
 * with the batch size; the single-call default stays byte-identical. The cap
 * prevents an operator-configured value from growing an unbounded envelope.
 */
function groqRequestExtras(env: NodeJS.ProcessEnv = process.env, batchSize = 1): Record<string, unknown> {
  const configured = Math.max(1, Math.floor(Number(env.GROQ_MAX_COMPLETION_TOKENS || '800')) || 800);
  const size = Math.max(1, Math.floor(Number(batchSize) || 1));
  const extras: Record<string, unknown> = {
    temperature: 0,
    response_format: { type: 'json_object' },
    // A single call honors the operator's configured allowance exactly. A
    // batch envelope is hard-capped: sibling results multiply the response,
    // and an operator value above the cap must not grow it without bound.
    max_completion_tokens: size <= 1
      ? configured
      : Math.min(configured * size, GROQ_MAX_BATCH_COMPLETION_TOKENS),
  };
  // Reasoning effort is opt-in per model family: unsupported values 400 on
  // models without reasoning controls, so the default request carries none
  // (matches the benchmarked baseline behavior).
  if (env.GROQ_REASONING_EFFORT) extras.reasoning_effort = env.GROQ_REASONING_EFFORT;
  return extras;
}

/**
 * Route-scoped HTTP failure classifier. Groq returns HTTP 400 for two very
 * different conditions: an organization-restricted key (the key is dead for
 * this org, another route may work) and a model completion that failed the
 * provider's JSON validator (content-local, bounded retry). Conflating either
 * with a job-scoped input error aborts failover or burns the whole pool.
 */
export function classifyGroqHttpError(status: number, bodyText: string): ProviderCallError {
  const body = String(bodyText || '').slice(0, 2000);
  if (status === 400 && /organization_restricted/i.test(body)) {
    return new ProviderCallError('Groq route is restricted to a different organization.', 'CREDENTIALS_EXHAUSTED', false, {
      status, providerReasons: ['GROQ_ORGANIZATION_RESTRICTED'], routeScoped: true,
    });
  }
  if (status === 400 && /json_validate_failed|json validation failed/i.test(body)) {
    return new ProviderCallError('Groq rejected the model completion as invalid JSON.', 'TRANSIENT', true, {
      status, providerReasons: ['GROQ_JSON_VALIDATION_FAILED'], routeScoped: true,
    });
  }
  return classifyProviderError(Object.assign(new Error(`Groq HTTP ${status}: ${body}`), { status, code: status }), Date.now(), 'groq');
}

export const DEFAULT_GROQ_MAX_PROMPT_CHARS = 24_000;
export const DEFAULT_GROQ_MAX_PROMPT_TOKENS = 6_000;
export function groqMaxPromptChars(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GROQ_MAX_PROMPT_CHARS || DEFAULT_GROQ_MAX_PROMPT_CHARS);
  return Number.isFinite(parsed) && parsed >= 4_000 ? Math.min(Math.floor(parsed), 200_000) : DEFAULT_GROQ_MAX_PROMPT_CHARS;
}
export function groqMaxPromptTokens(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GROQ_MAX_PROMPT_TOKENS || DEFAULT_GROQ_MAX_PROMPT_TOKENS);
  return Number.isFinite(parsed) && parsed >= 1_000 ? Math.min(Math.floor(parsed), 64_000) : DEFAULT_GROQ_MAX_PROMPT_TOKENS;
}

/**
 * Conservative token estimate for rate-limit budgeting. Groq's free tier is
 * metered in tokens, not characters, and non-ASCII scripts (CJK, Thai, etc.)
 * can approach one token per character. ASCII is estimated at four chars per
 * token. The estimate intentionally errs high to avoid 429s.
 */
export function estimateGroqTokens(text: string): number {
  let tokens = 0;
  for (const character of text) {
    tokens += (character.codePointAt(0) as number) < 128 ? 0.25 : 1;
  }
  return Math.ceil(tokens);
}

function truncateToTokenBudget(text: string, maxTokens: number): string {
  const estimate = estimateGroqTokens(text);
  if (estimate <= maxTokens) return text;
  return text.slice(0, Math.max(0, Math.floor(text.length * (maxTokens / estimate))));
}

/** Fail closed when even the fixed prompt structure exceeds the budget. */
function groqPromptBudgetError(): ProviderCallError {
  return new ProviderCallError(
    'Groq semantic prompt exceeds the configured budget even after removing document text.',
    'PERMANENT_INPUT',
    false,
    { providerReasons: ['GROQ_PROMPT_BUDGET_EXCEEDED'] },
  );
}

/**
 * Water-fill a character budget across variable text slots. Short slots keep
 * their full text and the remainder is split evenly among the longer ones, so
 * a batch's small headings are not shortened just because one document is
 * huge. Every slot stays present.
 */
function textAllowances(texts: string[], availableChars: number): number[] {
  const allowances = texts.map(() => 0);
  let remaining = Math.max(0, availableChars);
  let open = texts.map((_, index) => index);
  while (open.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / open.length);
    if (share <= 0) break;
    const stillOpen: number[] = [];
    for (const index of open) {
      if (texts[index].length <= share) {
        allowances[index] = texts[index].length;
        remaining -= texts[index].length;
      } else {
        stillOpen.push(index);
      }
    }
    if (stillOpen.length === open.length) {
      for (const index of stillOpen) allowances[index] = share;
      break;
    }
    open = stillOpen;
  }
  return allowances;
}

/**
 * Bound a prompt by shortening its variable text while preserving every
 * structural member. `make` receives one allowance per text slot and must
 * render the same structure with each slot sliced to its allowance. Both a
 * character ceiling and a script-aware token estimate are enforced because
 * Groq meters tokens, and a 24k-character CJK prompt can cost far more tokens
 * than its Latin equivalent.
 */
function boundPromptText(
  make: (allowances: number[]) => string,
  texts: string[],
  maxChars: number,
  maxTokens: number,
): string {
  const exceeds = (value: string) => value.length > maxChars || estimateGroqTokens(value) > maxTokens;
  // The fixed references and structure alone can exceed the budget (very large
  // corpus at a small configured limit). Never send an over-budget request:
  // fail closed so the caller can use its fallback instead of provoking 429s.
  const overhead = make(texts.map(() => 0));
  if (exceeds(overhead)) throw groqPromptBudgetError();
  const available = Math.max(0, maxChars - overhead.length);
  let allowances = textAllowances(texts, available);
  let bounded = make(allowances);
  while (exceeds(bounded)) {
    if (allowances.every(allowance => allowance === 0)) throw groqPromptBudgetError();
    allowances = allowances.map(allowance => Math.max(0, Math.floor(allowance * 0.8)));
    bounded = make(allowances);
  }
  return bounded;
}

/** Single-channel prompt: keep every document reference, shorten its text. */
function capSinglePrompt(parsed: any, maxChars: number, maxTokens: number): string {
  const documents = parsed.documents.map((document: any) => ({
    ...document,
    text: String(document?.text || ''),
  }));
  return boundPromptText(
    allowances => JSON.stringify({
      ...parsed,
      contextTruncated: true,
      documents: documents.map((document: any, index: number) => ({
        ...document,
        text: document.text.slice(0, allowances[index]),
      })),
    }),
    documents.map((document: any) => document.text),
    maxChars,
    maxTokens,
  );
}

/**
 * Batch prompt: one channel request per input, with documents nested under
 * `inputs[].request`. The single-channel cap cannot see those documents, and
 * raw-slicing the batch JSON would delete later channels entirely. Bound the
 * nested document text (and nested repair evidence) uniformly instead, so
 * every batch member and every field reference survives.
 */
function capBatchPrompt(parsed: any, maxChars: number, maxTokens: number): string {
  const prepared = parsed.inputs.map((input: any) => {
    const request = input && typeof input === 'object' ? input.request : undefined;
    if (!request || typeof request !== 'object') {
      return { input, request: undefined, documents: undefined, raw: undefined, repair: undefined, repairDocuments: undefined };
    }
    const documents = Array.isArray(request.documents)
      ? request.documents.map((document: any) => ({ ...document, text: String(document?.text || '') }))
      : undefined;
    const raw = typeof request.raw === 'string' ? request.raw : undefined;
    // A structured repair request keeps its instruction prefix in `raw` and
    // the original request in `repairRequest` (see parsePrompt). Its evidence
    // lives inside that nested request, not at the top level.
    const repair = request.repairRequest && typeof request.repairRequest === 'object' && !Array.isArray(request.repairRequest)
      ? request.repairRequest
      : undefined;
    const repairDocuments = repair && Array.isArray(repair.documents)
      ? repair.documents.map((document: any) => ({ ...document, text: String(document?.text || '') }))
      : undefined;
    return { input, request, documents, raw, repair, repairDocuments };
  });
  const texts: string[] = [];
  for (const entry of prepared) {
    if (entry.documents) for (const document of entry.documents) texts.push(document.text);
    // `make` consumes one allowance per renderable slot. A structured repair
    // prefix is fixed overhead, not a slot: it is kept intact in every render
    // and already covered by the zero-allowance baseline.
    if (entry.repair) {
      if (entry.repairDocuments) for (const document of entry.repairDocuments) texts.push(document.text);
    } else if (entry.raw !== undefined) {
      texts.push(entry.raw);
    }
  }
  const make = (allowances: number[]) => {
    let cursor = 0;
    return JSON.stringify({
      ...parsed,
      contextTruncated: true,
      inputs: prepared.map(entry => {
        if (!entry.request) return entry.input;
        const request: any = { ...entry.request };
        if (entry.documents) {
          request.documents = entry.documents.map((document: any) => ({
            ...document,
            text: document.text.slice(0, allowances[cursor++] ?? 0),
          }));
          request.contextTruncated = true;
        }
        if (entry.repair) {
          const repair: any = { ...entry.repair };
          if (entry.repairDocuments) {
            repair.documents = entry.repairDocuments.map((document: any) => ({
              ...document,
              text: document.text.slice(0, allowances[cursor++] ?? 0),
            }));
            repair.contextTruncated = true;
          }
          // Rebuild a single raw string so the marker still separates the
          // repair instructions from a parseable embedded request. Slicing
          // the raw prompt would cut the tail documents and their refs.
          request.raw = String(entry.raw || '') + JSON.stringify(repair);
          delete request.repairRequest;
          request.contextTruncated = true;
        } else if (entry.raw !== undefined) {
          request.raw = entry.raw.slice(0, allowances[cursor++] ?? 0);
          request.contextTruncated = true;
        }
        return { ...entry.input, request };
      }),
    });
  };
  return boundPromptText(make, texts, maxChars, maxTokens);
}

/**
 * Bound a semantic prompt to Groq's free-tier token budget without dropping
 * any field references. Single prompts shorten document text; batch prompts
 * shorten each nested member's text so no channel is silently removed.
 * `contextTruncated` tells the model the evidence set is partial.
 */
export function capGroqSemanticPrompt(
  prompt: string,
  maxChars: number,
  maxTokens: number = groqMaxPromptTokens(),
): string {
  if (prompt.length <= maxChars && estimateGroqTokens(prompt) <= maxTokens) return prompt;
  let parsed: any;
  try { parsed = JSON.parse(prompt); } catch { return truncateToTokenBudget(prompt.slice(0, maxChars), maxTokens); }
  if (Array.isArray(parsed?.inputs)) return capBatchPrompt(parsed, maxChars, maxTokens);
  if (!Array.isArray(parsed?.documents)) return truncateToTokenBudget(prompt.slice(0, maxChars), maxTokens);
  return capSinglePrompt(parsed, maxChars, maxTokens);
}

/**
 * Close the durable capacity circuit when the Groq semantic client sees a real
 * success. The client calls fetch directly (not executeProviderCall), so its
 * event sink is the only shared boundary for that provider. Failure parking is
 * recorded at the call site so the thrown error can also carry the reset time
 * into enrichment retry scheduling.
 */
async function persistGroqCapacityEvent(event: ProviderCallEvent): Promise<void> {
  if (event.provider !== 'groq' || event.status !== 'SUCCESS') return;
  const metadata = (event.requestMetadata || {}) as Record<string, unknown>;
  const orgId = String(metadata.groqOrg || '').trim();
  if (!orgId) return;
  try {
    await recordProviderCapacitySuccess({
      provider: 'groq',
      scopeKey: orgId,
      operation: event.operation,
      // Only a circuit observed before this call started may be closed; an
      // earlier success must not erase a failure recorded while it ran.
      observedAt: String(metadata.groqCallStartedAt || event.occurredAt || ''),
    });
  } catch (capacitySuccessError) {
    console.warn('[ProviderCapacity] Failed to persist Groq success:', String((capacitySuccessError as any)?.message || capacitySuccessError));
  }
}

function emitGroqEvent(event: ProviderCallEvent): Promise<void> {
  void persistGroqCapacityEvent(event);
  return appendProviderCallEvent(event).catch(() => undefined);
}

/** Test seam: the emit sink is injectable so telemetry ordering is unit-testable without a database. */
export interface GroqDefaultClientDeps {
  /**
   * Per-organization persisted-cooldown read, resolving to that org's expiry
   * (ms epoch) or undefined when no window is active. Defaults to the
   * persisted ledger so a 429 seen by any replica (or any earlier process)
   * defers this one too; tests inject a stub. Fail-open: a ledger outage
   * must never block classification. Existing no-arg stubs remain assignable.
   */
  persistedCooldownExpiryMs?: (orgId?: string) => Promise<number | undefined>;
}

async function defaultPersistedCooldownExpiryMs(orgId?: string): Promise<number | undefined> {
  try {
    const { resolveGroqSemanticCooldownExpiryMs, resolveGroqOrgCooldownExpiryMs } = await import('../../db');
    if (orgId === undefined) return await resolveGroqSemanticCooldownExpiryMs();
    return await resolveGroqOrgCooldownExpiryMs(orgId);
  } catch {
    return undefined;
  }
}

export function defaultClient(
  emit: (event: ProviderCallEvent) => Promise<void> = emitGroqEvent,
  deps?: GroqDefaultClientDeps,
): SemanticModelClient | undefined {
  if (!configuredGroqRoutes().length) return undefined;
  const timeoutMs = groqTimeoutMs();
  const deadlinesEnabled = groqDeadlinesEnabled();
  const persistedCooldownExpiryMs = deps?.persistedCooldownExpiryMs ?? defaultPersistedCooldownExpiryMs;
  return { batchGroup: 'groq-semantic', classify: async (prompt, model, observability, signal, options) => {
    // Routes are re-discovered per call so key rotation is config-only. The
    // restricted-route quarantine is applied before the failover so a known
    // dead organization is never retried (or paced) again in this process.
    const routes = configuredGroqRoutes().filter(route => groqOrgDisabledRemainingMs(groqRouteOrg(route)) <= 0);
    if (!routes.length) {
      const remainingMs = Math.max(0, Math.min(...configuredGroqRoutes().map(route => groqOrgDisabledRemainingMs(groqRouteOrg(route)))));
      throw groqPoolDisabledError(remainingMs);
    }
    // Reset hints from every failed route in this failover, not only the last
    // one thrown. The job should wake when any failed account can serve again.
    const routeFailureResets: number[] = [];
    const response = await runGroqRouteFailover(routes, async route => {
      const started = Date.now();
      const orgId = groqRouteOrg(route);
      // Groq's free tier meters tokens per minute. Keep every supplied field
      // reference (citations stay attributable) while shortening document
      // text so one oversized evidence set cannot 429 the whole pool. Cap
      // before allocating the abort listener/deadline timer: this call can
      // fail closed with GROQ_PROMPT_BUDGET_EXCEEDED, and a rejected prompt
      // must not leave those resources attached.
      const boundedPrompt = capGroqSemanticPrompt(prompt, groqMaxPromptChars());
      const promptCapped = boundedPrompt.length !== prompt.length;
      const controller = new AbortController();
      const abortFromCaller = () => controller.abort(signal?.reason);
      if (signal?.aborted) controller.abort(signal.reason);
      else signal?.addEventListener('abort', abortFromCaller, { once: true });
      // Track why the controller aborted: only a deadline expiry is a
      // TIMEOUT. A caller cancellation must stay CANCELLED in telemetry and
      // provider reports instead of masquerading as a slow provider.
      let deadlineExpired = false;
      const timer = deadlinesEnabled ? setTimeout(() => { deadlineExpired = true; controller.abort(); }, timeoutMs) : undefined;
      const base = {
        id: randomUUID(), provider: 'groq', operation: 'multilingual-semantic-classification',
        ...semanticObservabilityFields(observability),
        requestMetadata: { ...(observability?.requestMetadata || {}), groqRoute: route.id, groqOrg: orgId, groqCallStartedAt: new Date(started).toISOString(), ...(promptCapped ? { groqPromptCapped: 'true' } : {}) }, attempt: 1,
        reservedCost: 0, policyVersion: 'provider-resilience-v1',
      };
      try {
        // Per-org cooldown short-circuit: never spend a fetch while this
        // organization's window is armed. Thrown inside the try so the catch
        // below still emits exactly one failure event (keeping the persisted
        // ledger fresh) and the sentinel skips re-arming. Failover advances
        // past a cooling org to the next healthy organization; other orgs
        // are unaffected, so concurrent workers converge instead of storming.
        const remainingMs = groqOrgCooldownRemainingMs(orgId);
        if (remainingMs > 0) throw groqCooldownDeferredError(remainingMs);
        // Cross-replica gate: the in-process flag above only knows this
        // process. A 429 recorded by another replica (or an earlier process)
        // lives in the persisted ledger — consult this org's window on every
        // classification so fresh replicas and queue-bypassing paths
        // (rechecks, shadow runners) also defer instead of re-hitting the
        // window. Fail-open on ledger errors; also arms the fast in-process
        // flag for followers of the same org.
        let persistedExpiryMs: number | undefined;
        try {
          persistedExpiryMs = await persistedCooldownExpiryMs(orgId);
        } catch {
          persistedExpiryMs = undefined;
        }
        if (persistedExpiryMs !== undefined && persistedExpiryMs > Date.now()) {
          const known = groqOrgCooldownUntilMs.get(orgId) || 0;
          groqOrgCooldownUntilMs.set(orgId, Math.max(known, persistedExpiryMs));
          throw groqCooldownDeferredError(persistedExpiryMs - Date.now());
        }
        const res = await fetch(GROQ_API_BASE_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${route.key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: 'Return only valid JSON matching the requested schema.' },
              { role: 'user', content: boundedPrompt },
            ],
            ...groqRequestExtras(process.env, options?.batchSize),
          }),
          signal: controller.signal,
        });
        // Bounded body: the completion envelope is capped server-side, but a
        // misbehaving origin/proxy must never grow the heap. A cut envelope
        // fails closed as a transient provider error (retryable), never as a
        // parsed success.
        const bounded = await readBoundedResponseText(res);
        if (bounded.truncated) {
          throw Object.assign(
            new Error(`Groq response exceeded the ${MAX_CRAWL_RESPONSE_CHARS}-char bound.`),
            { status: res.status },
          );
        }
        const text = bounded.text;
        if (!res.ok) {
          throw classifyGroqHttpError(res.status, text);
        }
        const content = (JSON.parse(text) as any)?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content) {
          throw new ProviderCallError('Groq returned no message content.', 'TRANSIENT', true, {
            status: res.status, routeScoped: true, providerReasons: ['GROQ_SEMANTIC_CONTENT_INVALID'],
          });
        }
        // Parse before persisting SUCCESS: a malformed completion must emit
        // exactly one terminal event (the failure below), never a false
        // success that the conflicting failure insert cannot overwrite.
        let parsedContent: unknown;
        try {
          parsedContent = JSON.parse(content);
        } catch {
          throw new ProviderCallError('Groq returned malformed JSON content.', 'TRANSIENT', true, {
            status: res.status, routeScoped: true, providerReasons: ['GROQ_SEMANTIC_CONTENT_INVALID'],
          });
        }
        await emit({
          ...base, status: 'SUCCESS', latencyMs: Date.now() - started,
          actualCost: 0, occurredAt: new Date().toISOString(),
        });
        return parsedContent;
      } catch (error) {
        const aborted = controller.signal.aborted;
        const callerTimedOut = (controller.signal.reason as { errorClass?: string } | undefined)?.errorClass === 'TIMEOUT';
        const typed = error instanceof ProviderCallError && error.errorClass === 'TIMEOUT'
          ? error
          : aborted
            ? (deadlineExpired || callerTimedOut)
              ? new ProviderCallError(`Groq call exceeded ${timeoutMs}ms deadline.`, 'TIMEOUT', true, { cause: error })
              : groqFailoverCancelled(signal)
            : classifyProviderError(error, Date.now(), 'groq');
        if (!aborted && typed.errorClass === 'RATE_LIMIT' && (error as { groqCooldownDeferred?: unknown })?.groqCooldownDeferred !== true) {
          // Genuine provider 429: arm only this organization's cooldown. The
          // deferred sentinel above is excluded so short-circuits never
          // extend the window indefinitely. Other orgs keep serving.
          armGroqOrgCooldown(orgId);
        }
        if (typed.errorClass === 'RATE_LIMIT') {
          const reasons = Array.isArray((typed as { providerReasons?: unknown }).providerReasons)
            ? ((typed as { providerReasons?: unknown }).providerReasons as string[]).map(String)
            : [];
          if (!reasons.includes(GROQ_RATE_LIMITED_REASON)) {
            (typed as { providerReasons?: string[] }).providerReasons = [...reasons, GROQ_RATE_LIMITED_REASON];
          }
          // Carry the failed organization for org-aware failover and
          // per-org retry scheduling downstream.
          (typed as { groqOrg?: string }).groqOrg = orgId;
        }
        if (typed.routeScoped) (typed as { groqOrg?: string }).groqOrg = orgId;
        const reasons = Array.isArray((typed as { providerReasons?: unknown }).providerReasons)
          ? ((typed as { providerReasons?: unknown }).providerReasons as string[]).map(String)
          : [];
        const failureMetadata: Record<string, string> = {};
        if (reasons.includes('GROQ_ORGANIZATION_RESTRICTED')) {
          const disabledUntilMs = disableGroqOrg(orgId);
          failureMetadata.groqRouteDisabled = 'true';
          failureMetadata.groqDisabledUntilMs = String(disabledUntilMs);
          console.warn(JSON.stringify({
            event: 'groq_route_disabled', route: route.id, org: orgId,
            reason: 'GROQ_ORGANIZATION_RESTRICTED', disabledUntilMs,
            timestamp: new Date().toISOString(),
          }));
        }
        // Deferred short-circuits stay observable but must never restart the
        // persisted window: the shared expiry derives from the latest
        // RATE_LIMITED row, so a deferral is tagged and the resolver below
        // excludes tagged rows. Genuine provider 429s carry no tag.
        const deferred = (error as { groqCooldownDeferred?: unknown })?.groqCooldownDeferred === true;
        // Genuine upstream quota/credential responses open the account circuit
        // and carry the persisted reset time on the thrown error. This is what
        // lets an enrichment job park until the reset instead of consuming its
        // attempts. Local cooldown deferrals are excluded.
        if (!deferred && !aborted
          && (typed.errorClass === 'RATE_LIMIT' || typed.errorClass === 'CREDENTIALS_EXHAUSTED')) {
          const credential = typed.errorClass === 'CREDENTIALS_EXHAUSTED';
          const resumeAt = credential
            ? Date.now() + 24 * 60 * 60_000
            : Date.now() + Math.max(1_000, groqRateLimitCooldownMs());
          try {
            const persistedResumeAt = await recordProviderCapacityExhausted({
              provider: 'groq',
              scopeKey: orgId,
              operation: credential ? '*' : base.operation,
              state: credential ? 'BLOCKED' : 'EXHAUSTED',
              reasonCode: reasons.includes('GROQ_ORGANIZATION_RESTRICTED')
                ? 'GROQ_ORGANIZATION_RESTRICTED'
                : (reasons[0] || typed.errorClass),
              resumeAt,
              sourceEventId: base.id,
            });
            Object.assign(typed, { retryAt: persistedResumeAt, providerCapacityExhausted: true });
          } catch (capacityStateError) {
            console.warn('[ProviderCapacity] Failed to persist Groq exhaustion:', String((capacityStateError as any)?.message || capacityStateError));
            Object.assign(typed, { retryAt: resumeAt, providerCapacityExhausted: true });
          }
        }
        if ((typed as { providerCapacityExhausted?: unknown }).providerCapacityExhausted === true) {
          const parkedUntil = Number((typed as { retryAt?: unknown }).retryAt);
          if (Number.isFinite(parkedUntil) && parkedUntil > 0) routeFailureResets.push(parkedUntil);
        }
        await emit({
          ...base, status: statusFor(typed), latencyMs: Date.now() - started,
          actualCost: 0, errorClass: typed.errorClass, occurredAt: new Date().toISOString(),
          requestMetadata: {
            ...base.requestMetadata,
            ...(deferred ? { groqCooldownDeferral: 'true' } : {}),
            ...failureMetadata,
          },
        });
        throw typed;
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', abortFromCaller);
      }
    }, {
      isOrgCooling: orgId => groqOrgCooldownRemainingMs(orgId) > 0,
      signal,
      budget: observability?.attemptBudget,
      classification: true,
      maxContentFailures: Math.max(1, Math.floor(Number(process.env.GROQ_JSON_VALIDATION_MAX_ROUTES || '2')) || 2),
    }).catch(async (error: unknown) => {
      // Every configured key rejected is a pool-wide credential outage, not a
      // single-key rejection. Open BLOCKED rows for each org so semantic jobs
      // park instead of consuming retry attempts.
      if (error instanceof ProviderCallError && error.errorClass === 'CREDENTIALS_EXHAUSTED'
        && (error.providerReasons || []).includes('PROVIDER_ROUTE_UNAUTHORIZED')) {
        const resumeAt = Date.now() + 24 * 60 * 60_000;
        let persistedResumeAt = resumeAt;
        for (const org of [...new Set(configuredGroqRoutes().map(groqRouteOrg))]) {
          try {
            persistedResumeAt = Math.max(persistedResumeAt, await recordProviderCapacityExhausted({
              provider: 'groq',
              scopeKey: org,
              operation: '*',
              state: 'BLOCKED',
              reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
              resumeAt,
            }));
          } catch {
            // The local marker below still parks the job if persistence fails.
          }
        }
        Object.assign(error, { retryAt: persistedResumeAt, providerCapacityExhausted: true });
      }
      // The failover surfaces only the last route's error. Attach the earliest
      // reset across every failed account so an enrichment job does not park
      // for 24 hours behind a blocked last route when another org recovers in
      // a minute.
      // Only a capacity-class final error may inherit an earlier route's
      // reset. A transient 5xx must follow the normal retry path, not park
      // behind an unrelated credential block.
      const budgetReasons = error instanceof ProviderCallError ? (error.providerReasons || []) : [];
      const capacityClassError = error instanceof ProviderCallError
        && (error.errorClass === 'RATE_LIMIT' || error.errorClass === 'CREDENTIALS_EXHAUSTED'
          || (isSemanticAttemptBudgetError(error) && routeFailureResets.length > 0
            && ((error as any).providerCapacityExhausted === true
              || budgetReasons.some(reason => /RATE_LIMIT|CAPACITY|QUOTA/.test(String(reason))))));
      if (capacityClassError && routeFailureResets.length && error && typeof error === 'object') {
        Object.assign(error, {
          retryAt: Math.min(...routeFailureResets),
          providerCapacityExhausted: true,
        });
      }
      throw error;
    });
    return response;
  }};
}

async function classifyCandidateWith404Fallback(client: SemanticModelClient, candidatePrompt: string, candidateModel: string, fallbackModel: string, observability?: SemanticObservabilityContext, signal?: AbortSignal) {
  try {
    return { value: await classifySemanticPrompt({ client, prompt: candidatePrompt, model: candidateModel, observability, signal }), model: candidateModel, fallbackUsed: false };
  } catch (error) {
    const isModel404 = error instanceof ProviderCallError && error.errorClass === 'PERMANENT_INPUT' && error.status === 404;
    if (!isModel404 || candidateModel === fallbackModel) throw error;
    console.warn('[Groq Semantic] Candidate model returned 404; retrying once with configured adjudicator model.', { candidateModel, fallbackModel });
    return { value: await classifySemanticPrompt({ client, prompt: candidatePrompt, model: fallbackModel, observability, signal }), model: fallbackModel, fallbackUsed: true };
  }
}

/**
 * Decisive-but-uncited shape: the model committed to a supported,
 * non-ambiguous label at terminal confidence yet supplied zero usable field
 * citations, so the result would abstain for lack of evidence attribution —
 * not for lack of a decision. This is the only shape eligible for citation
 * repair; every other abstention trigger is left untouched.
 */
export function isDecisiveButUncited(result: SemanticModelResult): boolean {
  return (
    result.supportedLanguage &&
    result.label !== 'AMBIGUOUS' &&
    calibrateSemanticConfidence(result.confidence) >= 50 &&
    result.citations.length === 0
  );
}

/**
 * Targeted citation-repair prompt (V3): preserves the original decision and
 * asks only for the missing field citations, enumerating the exact supplied
 * references with an honesty clause. The original candidate prompt is reused
 * verbatim so no prompt behavior can drift. Measured offline: 3/3 resolution
 * with 15/15 valid citations and 100% label/polarity preservation, against
 * 1/3 for the unlisted preface; the closed list without the honesty clause
 * resolved 0/3 and must not ship.
 */
export const SEMANTIC_CITATION_REPAIR_PROMPT_VERSION = 'citation-repair-2';
export function buildCitationRepairPrompt(
  candidatePrompt: string,
  result: SemanticModelResult,
  refs: Array<{ field: string; index?: number; sourceId?: string }>,
  limits?: { maxChars?: number; maxTokens?: number },
): string {
  const refList = refs.map(ref => JSON.stringify(ref)).join(', ');
  const header = [
    'Your previous classification is missing required field citations.',
    `Keep label=${result.label}, confidence=${result.confidence}, supportedLanguage=${result.supportedLanguage}.`,
    `You may only cite from this exact list: [${refList}]. Cite only list entries, with matching field, index, and sourceId. If no listed reference supports the decision, return "citations":[] — never invent a reference.`,
    'Return the complete classification JSON with citations populated from the supplied field references; an uncited classification cannot be used.',
  ].join(' ');
  const separator = SEMANTIC_REPAIR_REQUEST_MARKER;
  const maxChars = limits?.maxChars ?? groqMaxPromptChars();
  const maxTokens = limits?.maxTokens ?? groqMaxPromptTokens();
  const fixedChars = header.length + separator.length;
  const fixedTokens = estimateGroqTokens(header + separator);
  if (fixedChars > maxChars || fixedTokens > maxTokens) throw groqPromptBudgetError();
  // Cap the embedded structured request first: raw truncation would cut the
  // tail documents and their references, leaving the repair unable to cite
  // evidence the model was originally given.
  const boundedCandidate = capGroqSemanticPrompt(
    candidatePrompt,
    maxChars - fixedChars,
    maxTokens - fixedTokens,
  );
  return `${header}${separator}${boundedCandidate}`;
}

/**
 * Retains only repaired citations that exactly reference a document supplied
 * in this input's candidate prompt (field + index + source identifier, with
 * absent values equal). An allowlisted-but-absent field, an out-of-range
 * index, or a mismatched source identifier is dropped: fabricated
 * attribution can never become scored evidence.
 */
export function retainSuppliedCitations(
  citations: SemanticModelResult['citations'],
  refs: Array<{ field: string; index?: number; sourceId?: string }>,
): SemanticModelResult['citations'] {
  return citations.filter(citation =>
    refs.some(ref => ref.field === citation.field && (ref.index ?? null) === (citation.index ?? null) && (ref.sourceId ?? null) === (citation.sourceId ?? null)),
  );
}

export class GroqSemanticProvider implements EvidenceProvider {
  name = 'groq_semantic' as const;
  constructor(
    private readonly injectedClient?: SemanticModelClient,
    private readonly cachePort?: SemanticResultCachePort,
  ) {}
  private client() { return this.injectedClient || defaultClient(); }
  private cache() { return this.cachePort || defaultSemanticResultCachePort; }
  private cacheAllowed() { return Boolean(this.cachePort) || !this.injectedClient; }
  availability(input: RawChannelInput) {
    if (!this.client()) return { availability: 'UNAVAILABLE' as const, reason: 'GROQ_API_KEY is not configured.' };
    if (!hasCreatorLevelSemanticContext(input)) {
      return { availability: 'NOT_APPLICABLE' as const, reason: 'Retrieval-only candidate has no independent creator-level semantic context yet.' };
    }
    const prefilter = applySemanticPrefilter(input, this.name);
    if (prefilter.skip) {
      return { availability: 'NOT_APPLICABLE' as const, reason: `Semantic prefilter withheld semantic quota: ${prefilter.decision?.reasonCodes.join(',') || 'WITHHELD'}.` };
    }
    return { availability: 'AVAILABLE' as const };
  }

  async collectEvidence(input: RawChannelInput, _knowledge: LayeredKnowledgeContext, signal?: AbortSignal): Promise<EvidenceItem[]> {
    const client = this.client();
    if (!client) return [];
    const candidateModel = process.env.GROQ_CANDIDATE_MODEL || DEFAULT_GROQ_CANDIDATE_MODEL;
    const adjudicatorModel = process.env.GROQ_ADJUDICATOR_MODEL || DEFAULT_GROQ_ADJUDICATOR_MODEL;
    const adjudicationEnabled = process.env.MULTILINGUAL_ADJUDICATION_ENABLED === 'true';
    const cacheIdentity = {
      input,
      provider: this.name,
      promptVersion: SEMANTIC_PROMPT_VERSION,
      featureVersion: SEMANTIC_FEATURE_VERSION,
      modelVersion: candidateModel,
      adjudicatorModelVersion: adjudicatorModel,
      adjudicationEnabled,
      batchPromptVersion: semanticBatchConfig().enabled ? SEMANTIC_BATCH_PROMPT_VERSION : undefined,
      // Repaired citations are part of the cached result, so a change to the
      // repair prompt must invalidate entries produced by the old prompt.
      repairPromptVersion: SEMANTIC_CITATION_REPAIR_PROMPT_VERSION,
      // Prompt caps, completion allowance, and reasoning effort change the
      // model-facing request; a cached result must not outlive them.
      requestSettings: groqRequestSettingsKey(),
    };
    const cacheIdentityKeys = semanticResultCacheKey(cacheIdentity);
    const observability = {
      jobId: input.job_id,
      runId: input.run_id,
      channelId: input.channel_id,
      attemptBudget: semanticEvaluationBudgetFromInput(input),
      requestMetadata: {
        channelId: input.channel_id,
        evidenceChecksum: cacheIdentityKeys.inputChecksum,
      },
    };
    const cached = this.cacheAllowed() ? await this.cache().read(cacheIdentity, process.env, { signal }) : undefined;
    let result: SemanticModelResult;
    let model: string;
    let fallbackReasonCodes: string[];
    let repairSurvived: () => boolean;
    if (cached) {
      result = cached.result;
      model = cached.modelVersion;
      fallbackReasonCodes = [
        ...(cached.fallbackUsed ? ['SEMANTIC_CANDIDATE_MODEL_404_FALLBACK'] : []),
        SEMANTIC_RESULT_CACHE_HIT_REASON,
      ];
      repairSurvived = () => Boolean(cached.repairPromptVersion);
    } else {
      const candidatePrompt = buildSemanticPrompt(input, 'CANDIDATE');
      const candidate = await classifyCandidateWith404Fallback(client, candidatePrompt, candidateModel, adjudicatorModel, observability, signal);
      // A verdict produced inside a multi-channel batch saw sibling evidence
      // and a different completion allowance. Keep it out of the cache: the
      // realized batch request is not part of this per-channel identity.
      let batchedOutput = semanticResultWasBatched(candidate.value);
      let rawCoreValid = hasSemanticVerdictCore(candidate.value);
      result = parseSemanticResult(candidate.value);
      model = candidate.model;
      fallbackReasonCodes = candidate.fallbackUsed ? ['SEMANTIC_CANDIDATE_MODEL_404_FALLBACK'] : [];
      // Citation repair (Groq-only): a decisive-but-uncited result would abstain
      // for missing attribution, not for lack of a decision. Offer exactly one
      // targeted retry demanding citations. The original decision fields are
      // preserved in code (prompt text is unenforceable on model output) and
      // only citations referencing supplied documents are retained; a
      // still-uncited result abstains as before, so unsupported classifications
      // can never pass this gate. Routed through the batch scheduler so
      // independent repairs can share one provider call.
      let repairUsed = false;
      let repairedCitations: SemanticModelResult['citations'] | null = null;
      if (isDecisiveButUncited(result)) {
        try {
          const repairedValue = await classifySemanticPrompt({ client, prompt: buildCitationRepairPrompt(candidatePrompt, result, candidateDocumentRefs(input)), model, observability, signal });
          batchedOutput = batchedOutput || semanticResultWasBatched(repairedValue);
          if (isSemanticResultShape(repairedValue)) {
            const repaired = parseSemanticResult(repairedValue);
            const retained = retainSuppliedCitations(repaired.citations, candidateDocumentRefs(input));
            if (retained.length > 0) {
              result = { ...result, citations: retained };
              repairedCitations = retained;
              repairUsed = true;
            }
          } else {
            // A malformed repair is not a usable attribution source; keep the
            // original abstention and let a later attempt retry.
          }
        } catch (error) {
          // Repair is best-effort, but cancellation is not a repair failure:
          // propagate it so canceled work is not reported as a completed
          // abstention.
          if (signal?.aborted) throw error;
          // Keep the original result, which abstains.
        }
      }
      // The repair code marks only results that survive to evidence
      // construction with their repaired citations: a later adjudication that
      // replaces the result drops the code with it. Evaluated below, after
      // adjudication has had its chance to replace the result.
      repairSurvived = () => repairUsed && repairedCitations !== null && result.citations === repairedCitations;
      // Second pass runs unless adjudication already occurred (candidate served
      // from the adjudicator model via 404 fallback). Gated on occurrence, not
      // on model-name inequality, so identical candidate/adjudicator defaults
      // still adjudicate low-confidence results.
      if (result.supportedLanguage && (result.label === 'AMBIGUOUS' || result.confidence < 70) && adjudicationEnabled && !candidate.fallbackUsed) {
        const adjudicatedValue = await classifySemanticPrompt({ client, prompt: buildSemanticPrompt(input, 'ADJUDICATION'), model: adjudicatorModel, observability, signal });
        batchedOutput = batchedOutput || semanticResultWasBatched(adjudicatedValue);
        rawCoreValid = hasSemanticVerdictCore(adjudicatedValue);
        result = parseSemanticResult(adjudicatedValue); model = adjudicatorModel;
      }
      const retainedFinalCitations = result.citations.filter(citation => citationsReferenceSuppliedDocuments([citation], input));
      if (retainedFinalCitations.length !== result.citations.length) {
        result = { ...result, citations: retainedFinalCitations };
      }
      // Cache the parsed final verdict after repair/adjudication. The parsed
      // result is normalized and re-validated against the supplied citations,
      // so an omitted optional raw field does not defeat caching while uncited
      // or structurally incomplete results still stay retryable. Repair
      // provenance is stored explicitly so a cache hit reports the same codes.
      // Injected clients are a test/shadow seam and never touch the cache.
      const cacheable = rawCoreValid && !batchedOutput && isCacheableSemanticResult(result, input);
      if (this.cacheAllowed() && cacheable) this.cache().scheduleWrite(cacheIdentity, {
        result,
        modelVersion: model,
        fallbackUsed: candidate.fallbackUsed,
        repairPromptVersion: repairSurvived() ? SEMANTIC_CITATION_REPAIR_PROMPT_VERSION : undefined,
      }, process.env);
    }
    // Shadow validation for the Phase 4 prefilter gate. Observability only:
    // it never changes the verdict, and enforce mode records nothing because
    // withheld channels never reach this provider.
    recordSemanticPrefilterOutcome(input, this.name, result.label);
    const calibrated = calibrateSemanticConfidence(result.confidence);
    const abstained = !result.supportedLanguage || result.label === 'AMBIGUOUS' || calibrated < 50 || result.citations.length === 0;
    const positive = result.label === 'ACTIVE_TRADING'
      || result.label === 'TRADING_EDUCATION'
      || result.label === 'INVESTING_EDUCATION'
      // Only a trading platform/firm is trading-relevant. A bank, insurer,
      // wealth manager, or ordinary fund is a non-trading institution.
      || result.label === 'TRADING_PLATFORM_OR_FIRM'
      || result.label === 'MARKET_INSTITUTION'
      || result.label === 'HYPE';
    const nonTradingInstitution = result.label === 'BANK_OR_NON_TRADING_INSTITUTION';
    const category: EvidenceCategory = abstained ? 'SEMANTIC_ABSTENTION' : result.label === 'HYPE' ? 'HYPE_SPECULATION' : (result.label === 'UNRELATED' || nonTradingInstitution) ? 'IRRELEVANT_DOMAIN' : positive ? 'METHODOLOGY_CONCEPT' : 'NON_TRADING_ADJACENT';
    const rawWeight = abstained ? 0 : positive ? 24 : 26;
    const finalWeight = abstained ? 0 : rawWeight * .65 * (calibrated / 100) * (positive ? 1 : -1);
    const semantic = { modelVersion: model, promptVersion: SEMANTIC_PROMPT_VERSION, featureVersion: SEMANTIC_FEATURE_VERSION, calibrationVersion: SEMANTIC_CALIBRATION_VERSION, ...(repairSurvived() ? { repairPromptVersion: SEMANTIC_CITATION_REPAIR_PROMPT_VERSION } : {}), taxonomyLabel: result.label, rawConfidence: result.confidence, calibratedConfidence: calibrated, detectedLanguages: result.languages, reasonCodes: [...fallbackReasonCodes, ...(repairSurvived() ? ['SEMANTIC_CITATION_REPAIR'] : []), ...result.reasonCodes, ...(abstained ? ['SEMANTIC_MODEL_ABSTAINED'] : []), ...(abstained && isDecisiveButUncited(result) ? ['SEMANTIC_ABSTAIN_NO_CITATIONS'] : [])] };
    const citations=result.citations.map(ref=>{const video=ref.field==='video_title'||ref.field==='video_description'?input.videos?.[ref.index||0]:undefined,family=video?.source_family_id||(ref.field==='channel_title'||ref.field==='channel_bio'?input.channel_source_family_id:undefined),entity=video?.source_entity_id||((video||ref.field==='channel_title'||ref.field==='channel_bio')?input.channel_entity_id:undefined);return {...ref,...(family?{sourceFamilyId:family}:{}),...(entity?{sourceEntityId:entity}:{})};});
    return [{
      id: `semantic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, source: this.name, polarity: positive || abstained ? 'POSITIVE' : 'NEGATIVE', category,
      fact: `Multilingual semantic evidence [${result.label}]: ${result.explanation}`, rawMatches: abstained ? [] : result.concepts,
      confidence: calibrated, reliability: abstained ? 'LOWER' : 'MEDIUM', reliabilityMultiplier: abstained ? .4 : .65, rawWeight, finalWeight,
      provenance: { provider: this.name, type: category, matchedTerm: result.concepts.join(', ') || result.label, sourceRef: `structured-semantic:${model}`, fields: citations, semantic }, timestamp: new Date().toISOString()
    }];
  }
}

/**
 * Semantic-provider routing predicate. Default is Gemini (status quo ante):
 * Groq serves a channel only when explicitly selected AND the kill switch is
 * off AND at least one Groq route is configured. Evaluated per channel
 * evaluation (not at construction) so the kill switch takes effect without
 * a restart.
 */
export function shouldUseGroqSemantic(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SEMANTIC_PROVIDER_FORCE_GEMINI === 'true') return false;
  if (env.SEMANTIC_PROVIDER !== 'groq') return false;
  return configuredGroqRoutes(env).length > 0;
}
