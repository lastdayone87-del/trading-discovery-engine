import { createHash } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { appendProviderCallEvent } from '../../db';
import { executeProviderCall, getGeminiOrgSemanticCooldownExpiry, ProviderCallError, resolveGeminiRouteId } from '../../providerResilience';
import { recordProviderCapacityExhausted } from '../../providerCapacityState';
import { calibrateSemanticConfidence, SEMANTIC_CALIBRATION_VERSION } from '../semanticCalibration';
import type { EvidenceCategory, EvidenceFieldRef, EvidenceItem, EvidenceProvider, LayeredKnowledgeContext, RawChannelInput } from '../types';
import { abortedByDeadline } from './abortReason';
import { defaultSemanticResultCachePort, isCacheableSemanticResult, semanticResultCacheKey, SEMANTIC_RESULT_CACHE_HIT_REASON, type SemanticResultCachePort } from '../semanticResultCache';
import { applySemanticPrefilter, recordSemanticPrefilterOutcome } from '../../semanticPrefilter';
import { classifySemanticPrompt, SEMANTIC_BATCH_PROMPT_VERSION, semanticBatchConfig, semanticResultWasBatched } from '../semanticBatch';
import { citationsReferenceSuppliedDocuments, semanticFieldDocuments } from '../semanticDocumentRefs';
import { SEMANTIC_RESULT_FIELD_NAMES, SEMANTIC_RESULT_LABELS, hasSemanticVerdictCore, isSemanticResultShape, type SemanticResultLabel } from '../semanticResultShape';
import { hasMeaningfulCreatorFields } from '../creatorText';

export const SEMANTIC_PROMPT_VERSION = 'priority2-multilingual-structured-5-split-institutions';
export const SEMANTIC_FEATURE_VERSION = 'field-aware-evidence-1';
export const SEMANTIC_TAXONOMY = SEMANTIC_RESULT_LABELS;
import { DEFAULT_MULTILINGUAL_CANDIDATE_MODEL, DEFAULT_MULTILINGUAL_ADJUDICATOR_MODEL } from '../modelDefaults';
export { DEFAULT_MULTILINGUAL_CANDIDATE_MODEL, DEFAULT_MULTILINGUAL_ADJUDICATOR_MODEL };
type SemanticLabel = SemanticResultLabel;

export interface SemanticModelResult {
  label: SemanticLabel;
  confidence: number;
  supportedLanguage: boolean;
  reasonCodes: string[];
  explanation: string;
  concepts: string[];
  languages: Array<{ language: string; script: string; confidence: number; field: EvidenceFieldRef['field'] }>;
  citations: EvidenceFieldRef[];
}

export interface SemanticObservabilityContext {
  /** Provider-ledger attribution; never part of the prompt. */
  jobId?: string;
  runId?: string;
  /** Channel being classified; recorded as requestMetadata.channelId. */
  channelId?: string;
  /** Shared global per-evaluation attempt budget (see below); not serialized. */
  attemptBudget?: SemanticAttemptBudget;
  /** Extra bounded, non-secret ledger labels (for example semanticBatchSize). */
  requestMetadata?: Record<string, string>;
}

/** Shared attribution fields for every semantic provider ledger event. Keeping
 * this in one place means a writer cannot silently drop jobId/runId/channelId. */
export function semanticObservabilityFields(
  observability?: SemanticObservabilityContext,
): { jobId?: string; runId?: string; requestMetadata?: Record<string, string> } {
  const fields: { jobId?: string; runId?: string; requestMetadata?: Record<string, string> } = {};
  if (observability?.jobId) fields.jobId = observability.jobId;
  if (observability?.runId) fields.runId = observability.runId;
  if (observability?.requestMetadata) fields.requestMetadata = { ...observability.requestMetadata };
  if (observability?.channelId && !fields.requestMetadata?.channelId) {
    fields.requestMetadata = { ...(fields.requestMetadata || {}), channelId: observability.channelId };
  }
  return fields;
}

/**
 * Per-evaluation provider attempt budget (gateway, Step 1 of the target
 * architecture). Without a cap, route failover inside one provider tries every
 * configured org/key sequentially, and the chain then tries the next provider —
 * the measured 19,721 attempts / 2,250 successes amplification. `0` disables
 * the cap (rollback); default 3 per provider.
 */
export const SEMANTIC_ATTEMPT_BUDGET_REASON = 'SEMANTIC_ATTEMPT_BUDGET_EXHAUSTED';
export const SEMANTIC_PROVIDER_BUDGET_REASON = 'SEMANTIC_PROVIDER_ATTEMPT_BUDGET_EXHAUSTED';

/** Mutable counter shared across every provider in one chain evaluation. */
export interface SemanticAttemptBudget {
  remaining: number;
  limit: number;
  /** Per-provider attempts already spent in this evaluation (keyed by provider id). */
  providerAttempts?: Record<string, number>;
}

const EVALUATION_BUDGET_SYMBOL = Symbol.for('trading-discovery-engine.semantic-evaluation-budget');

export function attachSemanticEvaluationBudget(input: object, budget: SemanticAttemptBudget): void {
  try {
    Object.defineProperty(input, EVALUATION_BUDGET_SYMBOL, {
      value: budget, enumerable: false, configurable: true, writable: true,
    });
  } catch {
    (input as Record<symbol, unknown>)[EVALUATION_BUDGET_SYMBOL] = budget;
  }
}

export function semanticEvaluationBudgetFromInput(input: object): SemanticAttemptBudget | undefined {
  return (input as Record<symbol, SemanticAttemptBudget | undefined>)[EVALUATION_BUDGET_SYMBOL];
}

/** Global cap across the whole chain (all providers/routes). Default 3, max 4; 0 disables. */
export function semanticGlobalAttemptBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.SEMANTIC_MAX_ATTEMPTS_PER_EVALUATION || '').trim();
  if (raw === '0') return Number.POSITIVE_INFINITY;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 3;
  // Hard ceiling: a single evaluation may never burn more than 4 attempts.
  return Math.min(4, Math.max(1, Math.floor(parsed)));
}

export function semanticRouteAttemptBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.SEMANTIC_MAX_ROUTE_ATTEMPTS_PER_PROVIDER || '').trim();
  if (raw === '0') return Number.POSITIVE_INFINITY;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 3;
  return Math.min(12, Math.max(1, Math.floor(parsed)));
}

export function semanticAttemptBudgetError(scope: 'global' | 'provider' = 'global', cause?: unknown): ProviderCallError {
  const causeRecord = (cause || {}) as Record<string, unknown>;
  const causeReasons = Array.isArray(causeRecord.providerReasons) ? causeRecord.providerReasons.map(String) : [];
  const reasons = [...new Set([
    scope === 'global' ? SEMANTIC_ATTEMPT_BUDGET_REASON : SEMANTIC_PROVIDER_BUDGET_REASON,
    ...causeReasons,
  ])];
  const error = new ProviderCallError(
    scope === 'global'
      ? 'Semantic evaluation attempt budget exhausted.'
      : 'Semantic provider attempt budget exhausted.',
    'TRANSIENT',
    true,
    { providerReasons: reasons },
  );
  // Preserve actionable capacity metadata from the failure that consumed the
  // budget (org, retry time, capacity-park marking) so job retry scheduling
  // still waits for provider recovery instead of taking a generic retry path.
  for (const field of ['geminiOrg', 'geminiRoute'] as const) {
    if (causeRecord[field] !== undefined) (error as unknown as Record<string, unknown>)[field] = causeRecord[field];
  }
  if (causeRecord.providerCapacityExhausted === true) (error as unknown as Record<string, unknown>).providerCapacityExhausted = true;
  const retryAt = Number(causeRecord.retryAt);
  if (Number.isFinite(retryAt) && retryAt > 0) (error as unknown as Record<string, unknown>).retryAt = retryAt;
  const retryAfterMs = Number(causeRecord.retryAfterMs);
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) (error as unknown as Record<string, unknown>).retryAfterMs = retryAfterMs;
  return error;
}

/** Per-provider attempts already spent in this evaluation (shared across passes). */
export function providerAttemptsUsed(budget: SemanticAttemptBudget | undefined, providerId: string): number {
  return budget?.providerAttempts?.[providerId] || 0;
}

export function recordProviderAttempt(budget: SemanticAttemptBudget | undefined, providerId: string): void {
  if (!budget) return;
  budget.providerAttempts = budget.providerAttempts || {};
  budget.providerAttempts[providerId] = (budget.providerAttempts[providerId] || 0) + 1;
}

export function refundProviderAttempt(budget: SemanticAttemptBudget | undefined, providerId: string): void {
  if (!budget?.providerAttempts) return;
  budget.providerAttempts[providerId] = Math.max(0, (budget.providerAttempts[providerId] || 0) - 1);
}

export function isSemanticAttemptBudgetError(error: unknown): boolean {
  const reasons = (error as { providerReasons?: unknown })?.providerReasons;
  if (Array.isArray(reasons)) {
    const list = reasons.map(String);
    if (list.includes(SEMANTIC_ATTEMPT_BUDGET_REASON) || list.includes(SEMANTIC_PROVIDER_BUDGET_REASON)) return true;
  }
  return /attempt budget exhausted/i.test(String((error as { message?: unknown })?.message || error || ''));
}

/** True only when the GLOBAL budget is exhausted — the chain must stop. */
const LOCAL_DEFERRAL_REASONS = new Set([
  'SEMANTIC_DEFERRED_RATE_PRESSURE',
  'GEMINI_CAPACITY_DEFERRED',
  'GEMINI_ORG_TOKEN_BUCKET_EMPTY',
  'GEMINI_OPERATION_DEFERRED_RATE_PRESSURE',
  'GEMINI_PROBE_LEASE_HELD',
]);

/** Errors raised before any upstream HTTP call (local cooldown/capacity deferral). */
export function isLocalProviderDeferral(error: unknown): boolean {
  const record = error as Record<string, unknown> | null;
  if (record && (record.geminiFreeCooldownDeferred === true || record.localCapacityDeferral === true)) return true;
  const reasons = (error as { providerReasons?: unknown })?.providerReasons;
  return Array.isArray(reasons) && reasons.map(String).some(reason => LOCAL_DEFERRAL_REASONS.has(reason));
}

export function isSemanticGlobalAttemptBudgetError(error: unknown): boolean {
  const reasons = (error as { providerReasons?: unknown })?.providerReasons;
  if (Array.isArray(reasons) && reasons.map(String).includes(SEMANTIC_ATTEMPT_BUDGET_REASON)) return true;
  return /evaluation attempt budget exhausted/i.test(String((error as { message?: unknown })?.message || error || ''));
}

/** Stable per-call key for spreading routes without changing retry identity. */
export function geminiRotationKey(observability?: SemanticObservabilityContext): string | undefined {
  return observability?.jobId
    || observability?.runId
    || observability?.requestMetadata?.channelId
    || observability?.requestMetadata?.queryRunId
    || observability?.requestMetadata?.semanticBatchJobIds
    || observability?.requestMetadata?.semanticBatchRunIds
    || observability?.requestMetadata?.semanticBatchChannelIds;
}

/** Paid-provider context passed to executeProviderCall, which copies these
 * fields onto the persisted provider_call_events row. */
export function geminiSemanticProviderContext(
  observability: SemanticObservabilityContext | undefined,
  requestMetadata: Record<string, string>,
) {
  return {
    provider: 'gemini' as const,
    operation: 'multilingual-semantic-classification',
    ...semanticObservabilityFields(observability),
    requestMetadata: { ...(observability?.requestMetadata || {}), ...requestMetadata },
  };
}

export interface SemanticClassificationOptions {
  /**
   * Number of independent channel requests in this provider call. Batch
   * callers use it to scale provider output allowances; a single call leaves
   * the configured default untouched.
   */
  batchSize?: number;
}

export interface SemanticModelClient {
  classify(prompt: string, model: string, observability?: SemanticObservabilityContext, signal?: AbortSignal, options?: SemanticClassificationOptions): Promise<unknown>;
  /**
   * Stable provider identity used by the Phase 4 batch scheduler. Injected
   * clients leave it undefined and are grouped by object identity instead.
   * It never contains credentials.
   */
  batchGroup?: string;
}

/**
 * A batch asks for one full classification object per submitted channel, so
 * the output allowance must grow with batch size. Single-call requests keep
 * the client default (no explicit cap) to avoid changing existing behavior.
 */
export const GEMINI_BATCH_OUTPUT_TOKENS_PER_ITEM = 1024;
export const GEMINI_BATCH_OUTPUT_TOKENS_MAX = 8192;

export function geminiBatchOutputConfig(batchSize = 1): { maxOutputTokens?: number } {
  const size = Math.max(1, Math.floor(Number(batchSize) || 1));
  if (size <= 1) return {};
  return { maxOutputTokens: Math.min(GEMINI_BATCH_OUTPUT_TOKENS_PER_ITEM * (size + 1), GEMINI_BATCH_OUTPUT_TOKENS_MAX) };
}

export interface GeminiRoute { id: string; key: string; orgId?: string; }

/**
 * Quota-fate label for a route slot. Slots may name a shared account via
 * GEMINI_ORG_ID (slot 1) / GEMINI_ORG_ID_2..N; unnamed slots each form their
 * own independent account (one key per account). Routes sharing an org label
 * share one quota pool; routes with distinct orgs hold independent quotas.
 */
export function geminiOrgIdForSlot(env: NodeJS.ProcessEnv, slotNumber: number): string {
  const name = slotNumber === 1 ? 'GEMINI_ORG_ID' : `GEMINI_ORG_ID_${slotNumber}`;
  const label = String(env[name] || '').trim();
  return label || `slot-${slotNumber}`;
}

/** Fate-sharing identity consumed by cooldown and failover decisions. */
export function geminiRouteOrg(route: { orgId?: unknown }): string {
  const label = String(route.orgId || '').trim();
  // Fail-closed legacy default: routes without an org label (hand-built test
  // fixtures, never production-configured routes) are assumed to share one
  // quota pool, preserving the pre-multi-account no-spill behavior.
  return label || 'shared';
}

/** Configured key slot numbers (1-based) with a non-empty key. */
export function geminiConfiguredSlotNumbers(env: NodeJS.ProcessEnv = process.env): number[] {
  return Object.keys(env)
    .filter(name => name === 'GEMINI_API_KEY' || /^GEMINI_API_KEY_([2-9]|[1-9][0-9]+)$/.test(name))
    .map(name => (name === 'GEMINI_API_KEY' ? 1 : Number(name.slice('GEMINI_API_KEY_'.length))))
    .filter(slot => String(env[slot === 1 ? 'GEMINI_API_KEY' : `GEMINI_API_KEY_${slot}`] || '').trim())
    .sort((a, b) => a - b);
}

/**
 * Env var names for configured key slots without an explicit account label
 * (one per configured slot). Used for advisory startup visibility: unlabeled
 * slots are independent accounts by default, so a non-empty result is
 * logged, never rejected.
 */
export function missingGeminiOrgLabels(env: NodeJS.ProcessEnv = process.env): string[] {
  return geminiConfiguredSlotNumbers(env)
    .filter(slot => !String(env[slot === 1 ? 'GEMINI_ORG_ID' : `GEMINI_ORG_ID_${slot}`] || '').trim())
    .map(slot => (slot === 1 ? 'GEMINI_ORG_ID' : `GEMINI_ORG_ID_${slot}`));
}

/** Return only ordered, non-empty route slots; credentials never leave this process. */
export function configuredGeminiRoutes(env: NodeJS.ProcessEnv = process.env): GeminiRoute[] {
  const names = Object.keys(env).filter(name => name === 'GEMINI_API_KEY' || /^GEMINI_API_KEY_([2-9]|[1-9][0-9]+)$/.test(name));
  names.sort((a, b) => {
    const routeNumber = (name: string) => name === 'GEMINI_API_KEY' ? 1 : Number(name.slice('GEMINI_API_KEY_'.length));
    return routeNumber(a) - routeNumber(b);
  });
  const seen = new Set<string>();
  const out: GeminiRoute[] = [];
  for (const name of names) {
    const key = String(env[name] || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const numeric = name === 'GEMINI_API_KEY' ? 1 : Number(name.slice('GEMINI_API_KEY_'.length));
    out.push({ id: resolveGeminiRouteId(`gemini-${numeric}`), key, orgId: geminiOrgIdForSlot(env, numeric) });
  }
  return out;
}

export interface GeminiRouteFailoverOptions {
  /**
   * Synchronous per-org cooling read used to prefer healthy accounts.
   * Same-account 429s never spill regardless of this predicate.
   */
  isOrgCooling?: (orgId: string) => boolean;
  /**
   * Hard lockout predicate backed by provider_capacity_state. Blocked orgs are
   * NEVER appended after healthy routes — zero HTTP calls until reset.
   */
  isOrgBlocked?: (orgId: string) => boolean;
  /**
   * Optional per-route block predicate (e.g. a single dead key sharing a
   * quota-pool org label with healthy sibling keys).
   */
  isRouteBlocked?: (route: GeminiRoute) => boolean;
  /** Optional expiry lookup for routes blocked by isRouteBlocked (used when all routes are blocked). */
  blockedRouteRetryAt?: (route: GeminiRoute) => number | undefined;
  /** Optional metadata lookup for blocked orgs (used when all routes are blocked). */
  blockedOrgInfo?: (orgId: string) => { retryAt?: number | null; reasonCode?: string | null } | undefined;
  /**
   * Called immediately whenever a single route returns a confirmed permanent
   * PROVIDER_ROUTE_UNAUTHORIZED (401), even when other keys remain healthy.
   */
  onRouteUnauthorized?: (route: GeminiRoute, error: unknown) => Promise<void> | void;
  /** Caller cancellation: no route may start after this signal aborts. */
  signal?: AbortSignal;
  /**
   * Stable per-job key used to choose the first healthy account. Without it,
   * failover starts at the configured order (legacy behavior).
   */
  rotationKey?: string;
  /** Max route calls in this failover; defaults to the gateway attempt budget. */
  maxAttempts?: number;
  /** Shared global per-evaluation budget across providers; decremented per call. */
  budget?: SemanticAttemptBudget;
}

/** Deterministic spread across independent accounts for concurrent jobs. */
export function geminiRouteRotationStart(key: string | undefined, length: number): number {
  if (!key || length <= 1) return 0;
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return hash % length;
}

/** Attach failing route and org metadata so failover/retry scheduling targets the exact account. */
export function attachGeminiRouteErrorSidecar(error: unknown, route: GeminiRoute): void {
  if (error instanceof ProviderCallError && (error.errorClass === 'RATE_LIMIT' || error.routeScoped)) {
    (error as { geminiRoute?: string }).geminiRoute ??= route.id;
    (error as { geminiOrg?: string }).geminiOrg ??= geminiRouteOrg(route);
  }
}

export const GEMINI_UNAUTHORIZED_ROUTE_BLOCK_MS = 24 * 60 * 60_000;
const unauthorizedRouteState = new Map<string, { until: number; generation: number }>();
let unauthorizedRouteGenerationSeq = 0;

function unauthorizedRouteCacheKey(route: GeminiRoute): string {
  const fingerprint = createHash('sha256').update(route.key).digest('hex').slice(0, 16);
  return `${route.id}\u0000${fingerprint}`;
}

export function getGeminiRouteUnauthorizedExpiry(route: GeminiRoute, nowMs: number = Date.now()): number | undefined {
  const key = unauthorizedRouteCacheKey(route);
  const entry = unauthorizedRouteState.get(key);
  if (entry === undefined) return undefined;
  if (entry.until <= nowMs) {
    unauthorizedRouteState.delete(key);
    return undefined;
  }
  return entry.until;
}

export function getGeminiRouteUnauthorizedGeneration(route: GeminiRoute): number {
  return unauthorizedRouteState.get(unauthorizedRouteCacheKey(route))?.generation ?? 0;
}

export function isGeminiRouteUnauthorizedBlocked(route: GeminiRoute, nowMs: number = Date.now()): boolean {
  return getGeminiRouteUnauthorizedExpiry(route, nowMs) !== undefined;
}

export function markGeminiRouteUnauthorized(route: GeminiRoute, nowMs: number = Date.now()): number {
  const until = nowMs + GEMINI_UNAUTHORIZED_ROUTE_BLOCK_MS;
  unauthorizedRouteGenerationSeq += 1;
  unauthorizedRouteState.set(unauthorizedRouteCacheKey(route), {
    until,
    generation: unauthorizedRouteGenerationSeq,
  });
  return until;
}

export function clearGeminiRouteUnauthorized(route: GeminiRoute, expectedGeneration?: number): void {
  const key = unauthorizedRouteCacheKey(route);
  if (expectedGeneration !== undefined) {
    const current = unauthorizedRouteState.get(key);
    if (!current || current.generation !== expectedGeneration) return;
  }
  unauthorizedRouteState.delete(key);
}

export function resetGeminiUnauthorizedRouteCacheForTests(): void {
  unauthorizedRouteState.clear();
  unauthorizedRouteGenerationSeq = 0;
}

/**
 * Block a single unauthorized Gemini route immediately: marks its fingerprinted
 * entry blocked in-memory for 24h, and persists a `BLOCKED` row in
 * `provider_capacity_state` whenever it is the sole configured route in its
 * quota org (so sibling keys sharing an org label are never collateral damage).
 */
export async function persistUnauthorizedGeminiRoute(
  route: GeminiRoute,
  routes: GeminiRoute[],
  deps: {
    nowMs?: number;
    recordExhausted?: typeof recordProviderCapacityExhausted;
  } = {},
): Promise<void> {
  const nowMs = deps.nowMs ?? Date.now();
  const resumeAt = markGeminiRouteUnauthorized(route, nowMs);
  const org = geminiRouteOrg(route);
  const sameOrgCount = routes.filter(candidate => geminiRouteOrg(candidate) === org).length;
  if (sameOrgCount !== 1) return;
  const record = deps.recordExhausted ?? recordProviderCapacityExhausted;
  try {
    await record({
      provider: 'gemini',
      scopeKey: org,
      operation: '*',
      state: 'BLOCKED',
      reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
      resumeAt,
    });
  } catch {
    // In-memory block still protects this process until restart.
  }
}

/**
 * When every configured Gemini key returns 401/403, durably mark each unique
 * org BLOCKED (operation='*') in provider_capacity_state so no caller retries
 * dead credentials until reset or operator action.
 */
export async function persistAllRoutesUnauthorized(error: unknown, routes: GeminiRoute[]): Promise<void> {
  if ((error as { allRoutesUnauthorized?: unknown })?.allRoutesUnauthorized !== true) return;
  const carriedOrgs = (error as { unauthorizedOrgs?: unknown })?.unauthorizedOrgs;
  const allowedOrgs = Array.isArray(carriedOrgs)
    ? new Set(carriedOrgs.map(org => String(org || '').trim()).filter(Boolean))
    : null;
  const orgs = [...new Set(routes.map(geminiRouteOrg))].filter(org => !allowedOrgs || allowedOrgs.has(org));
  if (!orgs.length) return;
  const resumeAt = Date.now() + GEMINI_UNAUTHORIZED_ROUTE_BLOCK_MS;
  let persistedResumeAt = resumeAt;
  for (const org of orgs) {
    try {
      persistedResumeAt = Math.max(persistedResumeAt, await recordProviderCapacityExhausted({
        provider: 'gemini',
        scopeKey: org,
        operation: '*',
        state: 'BLOCKED',
        reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
        resumeAt,
      }));
    } catch {
      // The error marker below still parks the job if persistence fails.
    }
  }
  Object.assign(error as object, { retryAt: persistedResumeAt, providerCapacityExhausted: true });
}

/**
 * Read provider_capacity_state for the given routes and return the set of orgs
 * that are hard-blocked (BLOCKED, EXHAUSTED before resume_at, or PROBING with
 * an active lease held by another worker). Fails open only if the DB read fails.
 */
export async function resolveBlockedGeminiOrgs(
  routes: GeminiRoute[],
  operation: string,
  lookup?: (orgIds: string[], operation: string) => Promise<Map<string, { resumeAt: number | null; reasonCode: string | null; probeEligible: boolean }>>,
): Promise<Map<string, { resumeAt: number | null; reasonCode: string | null; probeEligible: boolean }>> {
  const orgIds = [...new Set(routes.map(geminiRouteOrg))];
  if (!orgIds.length) return new Map();
  try {
    if (lookup) return await lookup(orgIds, operation);
    const { getGeminiCapacityScopeBlocks } = await import('../../providerCapacityState');
    return await getGeminiCapacityScopeBlocks(orgIds, operation);
  } catch {
    return new Map();
  }
}

/**
 * Acquire and carry an atomic probe lease when invoking a reset-eligible
 * EXHAUSTED/PROBING/BLOCKED Gemini organization, settling it on success and
 * releasing it in finally if unsettled. Non-probe calls run directly.
 */
export interface GeminiProbeLeaseOptions {
  /** True when the failing route is the only configured key in its quota org. */
  isSoleOrgRoute?: boolean;
  acquireProbe?: (scopeKey: string, operation: string) => Promise<{ provider: 'gemini'; scopeKey: string; operation: string; leaseUntil: string } | null>;
  releaseProbe?: (probe: { provider: 'gemini'; scopeKey: string; operation: string; leaseUntil: string }) => Promise<void>;
  recordSuccess?: (input: { provider: 'gemini'; scopeKey: string; operation: string; observedAt: number; probeLeaseUntil?: string | null; probeOperation?: string | null }) => Promise<void>;
  recordExhausted?: (input: { provider: 'gemini'; scopeKey: string; operation: string; state: 'EXHAUSTED' | 'BLOCKED'; reasonCode: string; resumeAt: number }) => Promise<number>;
}

export async function withGeminiProbeLease<T>(
  orgId: string,
  operation: string,
  isProbeEligible: boolean,
  fn: (probe: { provider: 'gemini'; scopeKey: string; operation: string; leaseUntil: string } | null) => Promise<T>,
  opts?: GeminiProbeLeaseOptions,
): Promise<T> {
  if (!isProbeEligible) return fn(null);
  const mod = (!opts?.acquireProbe || !opts?.releaseProbe || !opts?.recordSuccess || !opts?.recordExhausted)
    ? await import('../../providerCapacityState')
    : null;
  const acquireProbe = opts?.acquireProbe ?? mod!.tryAcquireGeminiScopeProbe;
  const releaseProbe = opts?.releaseProbe ?? mod!.releaseProviderCapacityProbe;
  const recordSuccess = opts?.recordSuccess ?? mod!.recordProviderCapacitySuccess;
  const recordExhausted = opts?.recordExhausted ?? mod!.recordProviderCapacityExhausted;
  const isSoleOrgRoute = opts?.isSoleOrgRoute ?? true;
  const probe = await acquireProbe(orgId, operation).catch(() => null);
  if (!probe) {
    throw Object.assign(
      new ProviderCallError(`Gemini account ${orgId} probe lease is already held.`, 'RATE_LIMIT', true, {
        providerReasons: ['GEMINI_PROBE_LEASE_HELD'],
        retryAfterMs: 90_000,
      }),
      { geminiOrg: orgId, retryAt: Date.now() + 90_000, providerCapacityExhausted: true, localCapacityDeferral: true },
    );
  }
  const startedAt = Date.now();
  let settled = false;
  try {
    const result = await fn(probe);
    try {
      await recordSuccess({
        provider: 'gemini',
        scopeKey: orgId,
        operation: probe.operation,
        observedAt: startedAt,
        probeLeaseUntil: probe.leaseUntil,
        probeOperation: probe.operation,
      });
      settled = true;
    } catch {
      // Leave settled=false so finally releases the probe lease.
    }
    return result;
  } catch (error) {
    // Advance retry time on non-local probe failure so the expired row is not
    // immediately re-probed by the very next job. For shared-org pools, do NOT
    // re-block the org on a single route's 401/403 so healthy siblings can
    // acquire the probe lease and recover the org.
    if (!(error as { localCapacityDeferral?: boolean })?.localCapacityDeferral) {
      const reasons = (error as { providerReasons?: unknown })?.providerReasons;
      const status = (error as { status?: unknown })?.status;
      const isAuthFailure = Array.isArray(reasons) && reasons.map(String).includes('PROVIDER_ROUTE_UNAUTHORIZED');
      const isPermanent401 = isAuthFailure && status === 401;
      if (isAuthFailure && !isSoleOrgRoute) {
        // Leave settled=false so finally releases the probe lease cleanly.
      } else {
        try {
          await recordExhausted({
            provider: 'gemini',
            scopeKey: orgId,
            operation: probe.operation,
            state: isPermanent401 ? 'BLOCKED' : 'EXHAUSTED',
            reasonCode: isPermanent401 ? 'PROVIDER_ROUTE_UNAUTHORIZED' : 'GEMINI_PROBE_FAILED',
            resumeAt: Date.now() + (isPermanent401 ? GEMINI_UNAUTHORIZED_ROUTE_BLOCK_MS : 90_000),
          });
          settled = true;
        } catch {
          // Leave settled=false so finally releases the probe lease.
        }
      }
    }
    throw error;
  } finally {
    if (!settled) await releaseProbe(probe).catch(() => undefined);
  }
}

function failoverCancelled(signal?: AbortSignal): ProviderCallError {
  return new ProviderCallError('Provider failover cancelled by caller.', 'CANCELLED', true, { cause: signal?.reason });
}

function failedGeminiOrg(error: unknown, route: GeminiRoute): string {
  const carried = (error as { geminiOrg?: unknown }).geminiOrg;
  const label = String(carried || '').trim();
  return label || geminiRouteOrg(route);
}

export async function runGeminiRouteFailover<T>(
  routes: GeminiRoute[],
  call: (route: GeminiRoute) => Promise<T>,
  opts?: GeminiRouteFailoverOptions,
): Promise<T> {
  const isCooling = opts?.isOrgCooling ?? (() => false);
  const isBlocked = opts?.isOrgBlocked ?? (() => false);
  const isRouteBlocked = opts?.isRouteBlocked ?? (() => false);
  const orgBlockedRoutes = routes.filter(route => isBlocked(geminiRouteOrg(route)));
  const preBlockedUnauthorizedRoutes = routes.filter(route => !isBlocked(geminiRouteOrg(route)) && isRouteBlocked(route));
  const eligible = routes.filter(route => !isBlocked(geminiRouteOrg(route)) && !isRouteBlocked(route));
  if (routes.length > 0 && eligible.length === 0) {
    const blockedInfos = [...new Set(routes.map(geminiRouteOrg))]
      .map(orgId => opts?.blockedOrgInfo?.(orgId))
      .filter((info): info is { retryAt?: number | null; reasonCode?: string | null } => Boolean(info));
    const routeExpiries = preBlockedUnauthorizedRoutes
      .map(route => opts?.blockedRouteRetryAt?.(route) ?? getGeminiRouteUnauthorizedExpiry(route))
      .filter((ms): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms > Date.now());
    const futureTimes = [
      ...blockedInfos.map(info => Number(info.retryAt)).filter(ms => Number.isFinite(ms) && ms > Date.now()),
      ...routeExpiries,
    ];
    const retryAt = futureTimes.length ? Math.min(...futureTimes) : Date.now() + 90_000;
    const reasonCode = blockedInfos.find(info => info.reasonCode)?.reasonCode
      || (preBlockedUnauthorizedRoutes.length > 0 ? 'PROVIDER_ROUTE_UNAUTHORIZED' : 'GEMINI_CAPACITY_EXHAUSTED');
    throw Object.assign(
      new ProviderCallError(
        `All configured Gemini routes are blocked in provider_capacity_state (${reasonCode}).`,
        'RATE_LIMIT',
        true,
        {
          providerReasons: [reasonCode],
          retryAfterMs: Math.max(1, retryAt - Date.now()),
          cooldownUntilMs: futureTimes.length ? retryAt : undefined,
        },
      ),
      { retryAt, providerCapacityExhausted: true },
    );
  }
  let lastError: unknown;
  let unauthorizedFailures = 0;
  const unauthorizedOrgs = new Set<string>(preBlockedUnauthorizedRoutes.map(geminiRouteOrg));
  const preBlockedUnauthorizedCount = preBlockedUnauthorizedRoutes.length;
  const hasOrgBlockedRoutes = orgBlockedRoutes.length > 0;
  // Count tried routes by outcome instead of comparing cumulative credential
  // failures to the refunded attempt counter: a pool with dead keys plus
  // transient/timeout failures must not look "all unauthorized" just because
  // credential failures return their attempt slot.
  let nonUnauthorizedFailures = 0;
  const tried = new Set<GeminiRoute>();
  // Healthy accounts first; independent jobs start at different healthy
  // quota organizations so one project cannot absorb every call and hit the
  // semantic attempt deadline before failover reaches its siblings. Keys that
  // share an organization share one quota pool, so rotation counts orgs, not
  // configured key slots.
  const healthy = eligible.filter(route => !isCooling(geminiRouteOrg(route)));
  const cooling = eligible.filter(route => isCooling(geminiRouteOrg(route)));
  const healthyByOrg = new Map<string, GeminiRoute[]>();
  for (const route of healthy) {
    const org = geminiRouteOrg(route);
    healthyByOrg.set(org, [...(healthyByOrg.get(org) || []), route]);
  }
  const orgs = [...healthyByOrg.keys()];
  const start = geminiRouteRotationStart(opts?.rotationKey, orgs.length);
  const ordered = !opts?.rotationKey
    // Preserve the legacy configured order for callers without a rotation key.
    ? [...healthy, ...cooling]
    : [
        ...[...orgs.slice(start), ...orgs.slice(0, start)].flatMap(org => healthyByOrg.get(org) || []),
        ...cooling,
      ];
  const maxAttempts = opts?.maxAttempts ?? semanticRouteAttemptBudget();
  let attemptsMade = 0;
  for (const route of ordered) {
    if (tried.has(route)) continue;
    // Provider scope first: with equal defaults both caps trip together, and
    // the provider error is the one that can arm the brief credential park.
    if (attemptsMade >= maxAttempts || providerAttemptsUsed(opts?.budget, 'gemini') >= maxAttempts) {
      const globalExhausted = !!(opts?.budget && opts.budget.remaining <= 0);
      const budgetError = semanticAttemptBudgetError(globalExhausted ? 'global' : 'provider', lastError);
      // Every route actually tried was credential-rejected: park briefly for
      // retry scheduling. Mixed dead-key and transient/timeout failures are
      // ordinary provider exhaustion and must not arm the credential park.
      if (unauthorizedFailures > 0 && nonUnauthorizedFailures === 0) {
        Object.assign(budgetError, { providerCapacityExhausted: true, retryAt: Date.now() + 90_000 });
      }
      throw budgetError;
    }
    if (opts?.budget && opts.budget.remaining <= 0) throw semanticAttemptBudgetError('global', lastError);
    if (opts?.signal?.aborted) {
      if (abortedByDeadline(opts.signal)) {
        throw new ProviderCallError('Gemini route failover deadline exhausted.', 'TIMEOUT', true, { cause: opts.signal.reason });
      }
      throw failoverCancelled(opts.signal);
    }
    // A 429 marks its whole account tried (see catch below), so this
    // head-pick always lands on the next eligible independent account — a
    // same-account sibling of an exhausted account is never retried.
    if (tried.has(route)) continue;
    if (isRouteBlocked(route)) continue;
    tried.add(route);
    attemptsMade += 1;
    recordProviderAttempt(opts?.budget, 'gemini');
    if (opts?.budget) opts.budget.remaining -= 1;
    const authBlockGenBeforeCall = getGeminiRouteUnauthorizedGeneration(route);
    try {
      const value = await call(route);
      clearGeminiRouteUnauthorized(route, authBlockGenBeforeCall);
      return value;
    } catch (error) {
      lastError = error;
      const routeScopedReasons = error instanceof ProviderCallError && Array.isArray(error.providerReasons)
        ? error.providerReasons
        : [];
      const routeUnauthorized = error instanceof ProviderCallError
        && error.routeScoped === true
        && routeScopedReasons.includes('PROVIDER_ROUTE_UNAUTHORIZED');
      if (routeUnauthorized) {
        unauthorizedFailures += 1;
        unauthorizedOrgs.add(failedGeminiOrg(error, route));
        if (error.status === 401 && opts?.onRouteUnauthorized) {
          await Promise.resolve(opts.onRouteUnauthorized(route, error)).catch(() => undefined);
        }
      } else {
        nonUnauthorizedFailures += 1;
      }
      // Local deferrals never reached upstream: refund the attempt slot.
      if (isLocalProviderDeferral(error)) {
        attemptsMade -= 1;
        refundProviderAttempt(opts?.budget, 'gemini');
        if (opts?.budget) opts.budget.remaining += 1;
      }
      // The caller already abandoned this evaluation: retrying another route
      // would spend quota for a result nobody will read.
      if (opts?.signal?.aborted) throw error;
      if (error instanceof ProviderCallError && error.errorClass === 'RATE_LIMIT') {
        const failedOrg = failedGeminiOrg(error, route);
        // Same-account routes share one quota pool: mark them all tried so
        // the loop head selects the next independent account
        // (burst-multiplication protection). Different-account routes hold
        // independent quotas.
        for (const candidate of ordered) {
          if (geminiRouteOrg(candidate) === failedOrg) tried.add(candidate);
        }
        if (!ordered.some(candidate => !tried.has(candidate))) throw error;
        continue;
      }
      if (error instanceof ProviderCallError && error.routeScoped) {
        // A rejected credential belongs to one key/project, not to every key
        // that shares its quota label: sibling keys may still serve. Only the
        // failing route is marked tried.
        if (routeUnauthorized) {
          // Credential rejection never spent model/token capacity. Refund
          // the attempt slot so a pool with dead keys cannot exhaust the
          // small route budget before reaching a healthy key.
          attemptsMade -= 1;
          refundProviderAttempt(opts?.budget, 'gemini');
          if (opts?.budget) opts.budget.remaining += 1;
        }
        if (!ordered.some(candidate => !tried.has(candidate))) {
          // One rejected key must not block its siblings, but a pool where
          // every configured route rejected its credential (across this call
          // and earlier in-memory 401 blocks) cannot recover without rotation.
          const totalUnauthorized = unauthorizedFailures + preBlockedUnauthorizedCount;
          const allUnblockedRoutesUnauthorized = !hasOrgBlockedRoutes && totalUnauthorized >= routes.length;
          if (unauthorizedFailures >= ordered.length && (ordered.length === routes.length || allUnblockedRoutesUnauthorized)) {
            Object.assign(error, {
              allRoutesUnauthorized: true,
              unauthorizedOrgs: [...unauthorizedOrgs],
            });
          }
          throw error;
        }
        continue;
      }
      if (!(error instanceof ProviderCallError) || !error.retryable) throw error;
    }
  }
  throw lastError || new ProviderCallError('No configured Gemini route is available.','TRANSIENT',true,{providerReasons:['GEMINI_ROUTE_POOL_EXHAUSTED']});
}

const sdkByRoute = new Map<string, GoogleGenAI>();

/**
 * Persisted per-account cooling set for route selection. Reads each org's
 * ledger window in parallel; any read failure fails open to "not cooling"
 * for that org (the per-route capacity check inside each attempt still
 * guards). Pure apart from the injected reader, so unit-testable without a
 * database.
 */
export async function resolveCoolingGeminiOrgs(
  orgIds: string[],
  readExpiry: (orgId: string) => Promise<number | undefined>,
  nowMs: number = Date.now(),
): Promise<Set<string>> {
  const states = await Promise.all(orgIds.map(async orgId => {
    try {
      const expiry = await readExpiry(orgId);
      return { orgId, cooling: expiry !== undefined && expiry > nowMs };
    } catch {
      return { orgId, cooling: false };
    }
  }));
  return new Set(states.filter(state => state.cooling).map(state => state.orgId));
}
export function defaultClient(): SemanticModelClient | undefined {
  const routes = configuredGeminiRoutes();
  if (!routes.length) return undefined;
  const sdkFor = (route: GeminiRoute) => {
    const existing = sdkByRoute.get(route.id);
    if (existing) return existing;
    const created = new GoogleGenAI({ apiKey: route.key });
    sdkByRoute.set(route.id, created);
    return created;
  };
  return { batchGroup: 'gemini-semantic', classify: async (prompt, model, observability, signal, options) => {
    // Caller already aborted: do not read the per-org cooldown ledger (one
    // provider_call_events query per org) only to throw afterwards.
    if (signal?.aborted) {
      const reasonClass = (signal.reason as { errorClass?: string } | undefined)?.errorClass;
      if (reasonClass === 'TIMEOUT') {
        throw new ProviderCallError('Gemini semantic call exceeded its deadline.', 'TIMEOUT', true, { cause: signal.reason });
      }
      throw failoverCancelled(signal);
    }
    // Enter through a healthy account: accounts already cooling in the
    // persisted ledger are deprioritized before any API call path, so a
    // cooling account's sibling is never pointlessly deferred. Single-org
    // deployments skip the extra reads; ledger errors fail open (the
    // per-route capacity check inside each attempt still guards).
    const activeRoutes = configuredGeminiRoutes();
    if (!activeRoutes.length) {
      throw new ProviderCallError('No configured Gemini route is available.', 'TRANSIENT', true, { providerReasons: ['GEMINI_ROUTE_POOL_EXHAUSTED'] });
    }
    const orgIds = [...new Set(activeRoutes.map(route => geminiRouteOrg(route)))];
    const [coolingOrgs, blockedOrgs] = await Promise.all([
      orgIds.length > 1
        ? resolveCoolingGeminiOrgs(orgIds, orgId => getGeminiOrgSemanticCooldownExpiry(orgId))
        : Promise.resolve(new Set<string>()),
      resolveBlockedGeminiOrgs(activeRoutes, 'multilingual-semantic-classification'),
    ]);
    const response = await runGeminiRouteFailover(activeRoutes, async route => {
      const orgId = geminiRouteOrg(route);
      const isProbeEligible = blockedOrgs.get(orgId)?.probeEligible === true;
      const isSoleOrgRoute = activeRoutes.filter(candidate => geminiRouteOrg(candidate) === orgId).length === 1;
      try {
        return await withGeminiProbeLease(orgId, 'multilingual-semantic-classification', isProbeEligible, probe =>
          executeProviderCall({
            context: geminiSemanticProviderContext(observability, {
              geminiRoute: route.id,
              geminiOrg: orgId,
              ...(probe ? { capacityProbeOperation: probe.operation, capacityProbeLease: probe.leaseUntil } : {}),
            }),
            timeoutMs: Number(process.env.GEMINI_PROVIDER_TIMEOUT_MS || '135000'),
            enabled: process.env.PROVIDER_DEADLINES_ENABLED !== 'false', emit: appendProviderCallEvent, signal,
            call: (signal) => sdkFor(route).models.generateContent({ model, contents: prompt, config: { responseMimeType: 'application/json', temperature: 0, abortSignal: signal, ...geminiBatchOutputConfig(options?.batchSize) } })
          }),
        { isSoleOrgRoute });
      } catch (error) {
        attachGeminiRouteErrorSidecar(error, route);
        throw error;
      }
    }, {
      isOrgCooling: orgId => coolingOrgs.has(orgId),
      isOrgBlocked: orgId => {
        const block = blockedOrgs.get(orgId);
        return Boolean(block && !block.probeEligible);
      },
      isRouteBlocked: route => isGeminiRouteUnauthorizedBlocked(route),
      onRouteUnauthorized: route => persistUnauthorizedGeminiRoute(route, activeRoutes),
      blockedOrgInfo: orgId => {
        const block = blockedOrgs.get(orgId);
        return block ? { retryAt: block.resumeAt, reasonCode: block.reasonCode } : undefined;
      },
      signal,
      rotationKey: geminiRotationKey(observability),
      budget: observability?.attemptBudget,
    }).catch(async (error: unknown) => {
      await persistAllRoutesUnauthorized(error, activeRoutes);
      throw error;
    });
    return JSON.parse(response.text || '{}');
  }};
}

/** Shared creator-context gate (see buildSemanticPrompt). */
export function hasCreatorLevelSemanticContext(input: RawChannelInput): boolean {
  // search_match_context is retrieval provenance, never creator context. At
  // stage zero, retrieval-selected titles/descriptions are not creator-owned
  // evidence; only bio, links, playlists, transcripts or a real video object
  // can justify semantic spend. No arbitrary character threshold: a short
  // real bio is creator context, while YouTube boilerplate is not.
  const retrievalOnly = Boolean(input.search_match_context) && (input.enrichment_stage || 0) === 0;
  return hasMeaningfulCreatorFields(retrievalOnly
    ? { ...input, video_titles: [], video_descriptions: [], videos: [] }
    : input);
}

function prompt(input: RawChannelInput, tier: 'CANDIDATE' | 'ADJUDICATION') {
  return buildSemanticPrompt(input, tier);
}

/**
 * Shared production semantic prompt: the single construction both the Gemini
 * and Groq providers send, so prompt behavior can never drift between routes.
 */
export function buildSemanticPrompt(input: RawChannelInput, tier: 'CANDIDATE' | 'ADJUDICATION') {
  return JSON.stringify({
    task: tier, promptVersion: SEMANTIC_PROMPT_VERSION, closedTaxonomy: SEMANTIC_TAXONOMY,
    instructions: [
      'Infer meaning across languages, scripts, transliteration, loanwords, and code-switching.',
      'Classify creator focus, not isolated keywords. Cite only supplied field references. Platform topic metadata is routing context, never creator-owned evidence.',
      'Set supportedLanguage=false and label=AMBIGUOUS when meaning cannot be reliably interpreted.',
      'Distinguish active trading, trading education, investing education, financial news, personal finance, market institutions, hype, and unrelated content.',
      'Before choosing a label, determine the channel primary identity, primary commercial offer, and primary video content. Encode them in reasonCodes using only: PRIMARY_TRADER, PRIMARY_EDUCATOR, PRIMARY_ANALYST, PRIMARY_INSTITUTION, PRIMARY_VENDOR, PRIMARY_EDUCATION_BUSINESS, PRIMARY_NEWS_MEDIA, PRIMARY_HYPE, PRIMARY_UNRELATED; OFFER_NONE, OFFER_COURSE, OFFER_COMMUNITY, OFFER_SIGNALS, OFFER_SOFTWARE, OFFER_MANAGED_ACCOUNT, OFFER_BROKERAGE, OFFER_EVENTS, OFFER_NEWS; CONTENT_ANALYSIS, CONTENT_LIVE, CONTENT_RECAPS, CONTENT_LESSONS, CONTENT_NEWS, CONTENT_PROMO, CONTENT_ENTERTAINMENT, CONTENT_MIXED.',
      'Use TRADING_EDUCATION when the creator teaches trading method, psychology, platform use, or risk management, or primarily produces market or technical analysis intended to inform trading decisions: charts, price action, market structure, support and resistance, trends, scenarios, setups, or trade ideas. Analysis-only and forecast-style trading channels qualify; step-by-step lessons are not required.',
      'Use ACTIVE_TRADING when the creator primarily publishes live execution, trade recaps, or a documented trading journey. A free Discord, Telegram community, affiliate link, or side signal offer does not make an active trader HYPE when live execution/recaps are the primary content.',
      'Use INVESTING_EDUCATION only when the creator primarily produces actionable investment analysis or education: portfolio construction, stock/ETF analysis, valuation, company analysis, price targets, or a long-term investing process. Do not use it for general economics, venture-capital or business podcasts, wealth-management marketing, mutual-fund advertisements, or generic financial commentary; those belong to FINANCIAL_NEWS, PERSONAL_FINANCE, BANK_OR_NON_TRADING_INSTITUTION, or UNRELATED.',
      'Use FINANCIAL_NEWS only when the primary product is reporting market events, company announcements, economic developments, or financial headlines without primarily producing trading or investment analysis, trade ideas, or analysis intended to inform trading or investing decisions. General economics, business news, and venture-capital commentary are not investing education.',
      'Use TRADING_PLATFORM_OR_FIRM for a broker, exchange, prop firm, trading-software/data platform, scanner/terminal, stock-pick service, trading-robot vendor, or trading-education event business whose primary content is trading/investing analysis, education, execution, or platform use. An independent trader who uses or reviews a platform is not the platform.\nUse BANK_OR_NON_TRADING_INSTITUTION for a retail/corporate bank, insurer, payment provider, consumer-finance company, ordinary wealth-management firm, mutual-fund marketing, or other financial institution without primary trading/investing analysis. Official bank channels that only publish market insight, wealth products, or brand content are non-trading.',
      'Use HYPE only when signals, VIP/paid access, guaranteed returns, 100x/memecoin/presale promotion, or affiliate-first promotion is the primary offer. A channel that publishes original analysis, lessons, live execution, or trade recaps is not HYPE merely because it mentions signals, a free Discord, a VIP community, or a broker affiliate link.',
      'Use UNRELATED when the primary content is non-financial, even if finance appears in a minority of videos.',
      'Use PERSONAL_FINANCE for budgeting, banking, taxes, insurance, savings products and consumer finance.',
      'Return JSON with label, confidence 0..100, supportedLanguage, reasonCodes, explanation, concepts, languages, citations.'
    ],
    declaredCountry: input.country || null, declaredLanguageHints: input.detected_languages || [], platformTopics: input.topic_details || [], documents: semanticFieldDocuments(input)
  });
}

function parse(value: any): SemanticModelResult {
  return parseSemanticResult(value);
}

/** Shared production semantic-result parser (see buildSemanticPrompt). */
export function parseSemanticResult(value: any): SemanticModelResult {
  const label = SEMANTIC_TAXONOMY.includes(value?.label) ? value.label : 'AMBIGUOUS';
  const fields = SEMANTIC_RESULT_FIELD_NAMES;
  return {
    label, confidence: Math.max(0, Math.min(100, Number(value?.confidence) || 0)), supportedLanguage: value?.supportedLanguage === true,
    reasonCodes: Array.isArray(value?.reasonCodes) ? value.reasonCodes.map(String).slice(0, 8) : [],
    explanation: String(value?.explanation || 'Semantic model abstained.'), concepts: Array.isArray(value?.concepts) ? value.concepts.map(String).slice(0, 12) : [],
    languages: Array.isArray(value?.languages) ? value.languages.filter((x: any) => fields.has(x?.field)).map((x: any) => ({ language: String(x.language), script: String(x.script), confidence: Math.max(0, Math.min(100, Number(x.confidence) || 0)), field: x.field })) : [],
    citations: Array.isArray(value?.citations) ? value.citations.filter((x: any) => fields.has(x?.field)).map((x: any) => ({ field: x.field, index: Number.isInteger(x.index) ? x.index : undefined, sourceId: x.sourceId ? String(x.sourceId) : undefined })) : []
  };
}

async function classifyCandidateWith404Fallback(client: SemanticModelClient, candidatePrompt: string, candidateModel: string, fallbackModel: string, observability?: SemanticObservabilityContext, signal?: AbortSignal) {
  try {
    return { value: await classifySemanticPrompt({ client, prompt: candidatePrompt, model: candidateModel, observability, signal }), model: candidateModel, fallbackUsed: false };
  } catch (error) {
    const isModel404 = error instanceof ProviderCallError && error.errorClass === 'PERMANENT_INPUT' && error.status === 404;
    if (!isModel404 || candidateModel === fallbackModel) throw error;
    console.warn('[Gemini Semantic] Candidate model returned 404; retrying once with configured adjudicator model.', { candidateModel, fallbackModel });
    return { value: await classifySemanticPrompt({ client, prompt: candidatePrompt, model: fallbackModel, observability, signal }), model: fallbackModel, fallbackUsed: true };
  }
}

export class GeminiSemanticProvider implements EvidenceProvider {
  name = 'gemini_semantic' as const;
  constructor(
    private readonly injectedClient?: SemanticModelClient,
    private readonly cachePort?: SemanticResultCachePort,
  ) {}
  private client() { return this.injectedClient || defaultClient(); }
  private cache() { return this.cachePort || defaultSemanticResultCachePort; }
  private cacheAllowed() { return Boolean(this.cachePort) || !this.injectedClient; }
  availability(input: RawChannelInput) {
    if (!this.client()) return { availability: 'UNAVAILABLE' as const, reason: 'GEMINI_API_KEY is not configured.' };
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
    const candidateModel = process.env.MULTILINGUAL_CANDIDATE_MODEL || DEFAULT_MULTILINGUAL_CANDIDATE_MODEL;
    const adjudicatorModel = process.env.MULTILINGUAL_ADJUDICATOR_MODEL || DEFAULT_MULTILINGUAL_ADJUDICATOR_MODEL;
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
    if (cached) {
      result = cached.result;
      model = cached.modelVersion;
      fallbackReasonCodes = [
        ...(cached.fallbackUsed ? ['SEMANTIC_CANDIDATE_MODEL_404_FALLBACK'] : []),
        SEMANTIC_RESULT_CACHE_HIT_REASON,
      ];
    } else {
      const candidatePrompt = prompt(input, 'CANDIDATE');
      const candidate = await classifyCandidateWith404Fallback(client, candidatePrompt, candidateModel, adjudicatorModel, observability, signal);
      // A verdict produced inside a multi-channel batch saw sibling evidence
      // and a different completion allowance. It is not interchangeable with a
      // solo call for the same channel, so keeping it out of the cache avoids
      // replaying a result whose realized request cannot be keyed cheaply.
      let batchedOutput = semanticResultWasBatched(candidate.value);
      let rawCoreValid = hasSemanticVerdictCore(candidate.value);
      result = parse(candidate.value);
      model = candidate.model;
      fallbackReasonCodes = candidate.fallbackUsed ? ['SEMANTIC_CANDIDATE_MODEL_404_FALLBACK'] : [];
      // Second pass runs unless adjudication already occurred (candidate served
      // from the adjudicator model via 404 fallback). Gated on occurrence, not
      // on model-name inequality, so identical candidate/adjudicator defaults
      // still adjudicate low-confidence results.
      if (result.supportedLanguage && (result.label === 'AMBIGUOUS' || result.confidence < 70) && adjudicationEnabled && !candidate.fallbackUsed) {
        const adjudicatedValue = await classifySemanticPrompt({ client, prompt: prompt(input, 'ADJUDICATION'), model: adjudicatorModel, observability, signal });
        batchedOutput = batchedOutput || semanticResultWasBatched(adjudicatedValue);
        rawCoreValid = hasSemanticVerdictCore(adjudicatedValue);
        result = parse(adjudicatedValue); model = adjudicatorModel;
      }
      // Cache the parsed final (possibly adjudicated) verdict. A later recheck
      // of the same evidence under the same prompt/model versions replays this
      // result without spending provider quota. The parsed result is normalized
      // and re-validated against the supplied citations; a raw reply that
      // omitted optional nested fields is still cacheable when its parsed form
      // is complete and cited. Uncited abstentions stay out so a later attempt
      // can recover.
      result = { ...result, citations: result.citations.filter(ref => citationsReferenceSuppliedDocuments([ref], input)) };
      const cacheable = rawCoreValid && !batchedOutput && isCacheableSemanticResult(result, input);
      if (this.cacheAllowed() && cacheable) this.cache().scheduleWrite(cacheIdentity, { result, modelVersion: model, fallbackUsed: candidate.fallbackUsed }, process.env);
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
    const semantic = { modelVersion: model, promptVersion: SEMANTIC_PROMPT_VERSION, featureVersion: SEMANTIC_FEATURE_VERSION, calibrationVersion: SEMANTIC_CALIBRATION_VERSION, taxonomyLabel: result.label, rawConfidence: result.confidence, calibratedConfidence: calibrated, detectedLanguages: result.languages, reasonCodes: [...fallbackReasonCodes, ...result.reasonCodes, ...(abstained ? ['SEMANTIC_MODEL_ABSTAINED'] : [])] };
    const citations=result.citations.map(ref=>{const video=ref.field==='video_title'||ref.field==='video_description'?input.videos?.[ref.index||0]:undefined,family=video?.source_family_id||(ref.field==='channel_title'||ref.field==='channel_bio'?input.channel_source_family_id:undefined),entity=video?.source_entity_id||((video||ref.field==='channel_title'||ref.field==='channel_bio')?input.channel_entity_id:undefined);return {...ref,...(family?{sourceFamilyId:family}:{}),...(entity?{sourceEntityId:entity}:{})};});
    return [{
      id: `semantic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, source: this.name, polarity: positive || abstained ? 'POSITIVE' : 'NEGATIVE', category,
      fact: `Multilingual semantic evidence [${result.label}]: ${result.explanation}`, rawMatches: abstained ? [] : result.concepts,
      confidence: calibrated, reliability: abstained ? 'LOWER' : 'MEDIUM', reliabilityMultiplier: abstained ? .4 : .65, rawWeight, finalWeight,
      provenance: { provider: this.name, type: category, matchedTerm: result.concepts.join(', ') || result.label, sourceRef: `structured-semantic:${model}`, fields: citations, semantic }, timestamp: new Date().toISOString()
    }];
  }
}
