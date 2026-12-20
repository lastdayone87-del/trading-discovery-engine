/**
 * Lane-based provider routing for SEARCH_YOUTUBE discovery (metered
 * InnerTube ramp). RELEVANCE discovery sweeps progressively move to the
 * quota-free InnerTube provider; DATE ordering and publishedAfter/
 * publishedBefore windowed searches stay on the official API (InnerTube
 * cannot honor either — enforced fail-closed downstream as well). Two
 * safety overrides force the official provider for a run regardless of
 * share: the hourly guardrail (InnerTube transient error rate over the
 * last hour above the configured ceiling) and the per-query fallback
 * (the query's last two InnerTube runs failed or returned empty).
 *
 * Provider isolation is preserved: this module only *selects* a provider
 * at scheduling time. Continuation tokens are never reused across
 * providers, and no mid-run switching happens here.
 */

export const INNERTUBE_PROVIDER_KEY = 'youtube-innertube';
export const OFFICIAL_PROVIDER_KEY = 'youtube-search';

/** Default RELEVANCE share routed to InnerTube (full lane routing; DATE/windowed work always stays official). */
export const INNERTUBE_RELEVANCE_SHARE_DEFAULT = 1.0;
/** Hourly transient-error ceiling for the automatic guardrail. */
export const INNERTUBE_GUARDRAIL_TRANSIENT_RATE_DEFAULT = 0.1;
/** Minimum InnerTube calls in the trailing hour before the guardrail can trip. */
export const INNERTUBE_GUARDRAIL_MIN_SAMPLE = 20;

export interface LaneProviderDecision {
  providerKey: string;
  reason: 'DATE_OR_WINDOW_OFFICIAL' | 'QUOTA_FREE_REQUIRED' | 'GUARDRAIL_OFFICIAL' | 'QUERY_FALLBACK_OFFICIAL' | 'LANE_SHARE_INNERTUBE' | 'LANE_SHARE_OFFICIAL';
}

/**
 * FNV-1a stable hash — the same bucketing rotateActiveProviderRow uses, so
 * a query's lane assignment is deterministic and sticky across scheduling
 * cycles (stage changes only move the bucket boundary).
 */
export function stableRotationHash(key: string): number {
  let hash = 0x811c9dc5;
  const text = String(key || '');
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function resolveLaneProviderKey(input: {
  ordering?: string | null;
  hasSearchWindow?: boolean;
  quotaFreeRequired?: boolean;
  /** Share of RELEVANCE runs routed to InnerTube, clamped [0,1]. */
  innertubeShare: number;
  rotationKey: string;
  guardrailTripped: boolean;
  queryFallbackRequired: boolean;
}): LaneProviderDecision {
  if (input.ordering === 'DATE' || input.hasSearchWindow) {
    return { providerKey: OFFICIAL_PROVIDER_KEY, reason: 'DATE_OR_WINDOW_OFFICIAL' };
  }
  if (input.quotaFreeRequired) {
    return { providerKey: INNERTUBE_PROVIDER_KEY, reason: 'QUOTA_FREE_REQUIRED' };
  }
  if (input.guardrailTripped) {
    return { providerKey: OFFICIAL_PROVIDER_KEY, reason: 'GUARDRAIL_OFFICIAL' };
  }
  if (input.queryFallbackRequired) {
    return { providerKey: OFFICIAL_PROVIDER_KEY, reason: 'QUERY_FALLBACK_OFFICIAL' };
  }
  const share = Number.isFinite(input.innertubeShare)
    ? Math.min(1, Math.max(0, input.innertubeShare))
    : INNERTUBE_RELEVANCE_SHARE_DEFAULT;
  const bucket = stableRotationHash(input.rotationKey) % 1000;
  return bucket < share * 1000
    ? { providerKey: INNERTUBE_PROVIDER_KEY, reason: 'LANE_SHARE_INNERTUBE' }
    : { providerKey: OFFICIAL_PROVIDER_KEY, reason: 'LANE_SHARE_OFFICIAL' };
}

/** Guardrail evaluation over the trailing-hour InnerTube ledger. */
export function innertubeGuardrailTripped(input: {
  totalCalls: number;
  failureCalls: number;
  maxTransientRate?: number;
  minSample?: number;
}): boolean {
  const total = Math.max(0, Math.trunc(input.totalCalls) || 0);
  const failures = Math.max(0, Math.trunc(input.failureCalls) || 0);
  const minSample = Math.max(1, Math.trunc(input.minSample ?? INNERTUBE_GUARDRAIL_MIN_SAMPLE) || INNERTUBE_GUARDRAIL_MIN_SAMPLE);
  if (total < minSample) return false;
  const ceiling = Number.isFinite(input.maxTransientRate)
    ? Math.min(1, Math.max(0, input.maxTransientRate as number))
    : INNERTUBE_GUARDRAIL_TRANSIENT_RATE_DEFAULT;
  return failures / total > ceiling;
}

/**
 * Two-strike per-query fallback: only *provider/transient failures* count
 * as strikes — a FAILED run, or a run where every provider request failed
 * (no successful request at all). A completed run whose requests succeeded
 * but returned zero results is a genuine empty search, NOT a strike:
 * retrying it on the official API would burn quota re-asking a question
 * InnerTube already answered truthfully. Two consecutive strikes route
 * the query's next run to the official API.
 */
export function innertubeQueryFallbackRequired(
  recentRuns: Array<{ status?: string | null; providerRequestsSucceeded?: number | null; providerRequestsFailed?: number | null }>,
): boolean {
  if (recentRuns.length < 2) return false;
  const strike = (run: { status?: string | null; providerRequestsSucceeded?: number | null; providerRequestsFailed?: number | null }) =>
    run.status === 'FAILED'
    || (Number(run.providerRequestsFailed) > 0 && !(Number(run.providerRequestsSucceeded) > 0));
  return strike(recentRuns[0]) && strike(recentRuns[1]);
}

let lastGuardrailLogAtMs = 0;
/** Throttled structured log for guardrail trips (max once per minute). */
export function logInnertubeGuardrailTrip(input: {
  totalCalls: number;
  failureCalls: number;
  transientRate: number;
  nowMs?: number;
}): void {
  const now = input.nowMs ?? Date.now();
  if (now - lastGuardrailLogAtMs < 60_000) return;
  lastGuardrailLogAtMs = now;
  console.warn(JSON.stringify({
    event: 'innertube_lane_guardrail_tripped',
    totalCalls: input.totalCalls,
    failureCalls: input.failureCalls,
    transientRate: Number(input.transientRate.toFixed(4)),
    timestamp: new Date(now).toISOString(),
  }));
}
