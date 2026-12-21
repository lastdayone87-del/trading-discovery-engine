/**
 * Lane-based provider routing for SEARCH_YOUTUBE discovery (metered
 * InnerTube ramp). RELEVANCE discovery sweeps progressively move to the
 * quota-free InnerTube provider; DATE ordering and publishedAfter/
 * publishedBefore windowed searches stay on the official API (InnerTube
 * cannot honor either — enforced fail-closed downstream as well). Two
 * safety overrides force the official provider for a run regardless of
 * share: the hourly guardrail (InnerTube transient error rate over the
 * last hour above the configured ceiling) and the per-query fallback
 * (the query's last two InnerTube runs failed with zero successful
 * requests — status FAILED or provider/transient errors; genuine empty
 * results never strike).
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
  // Quota-free-required first: those candidates are pinned to RELEVANCE
  // downstream and fail closed if they cannot be served quota-free, so the
  // DATE/window guard must not divert them to the official provider.
  if (input.quotaFreeRequired) {
    return { providerKey: INNERTUBE_PROVIDER_KEY, reason: 'QUOTA_FREE_REQUIRED' };
  }
  if (String(input.ordering || '').toUpperCase() === 'DATE' || input.hasSearchWindow) {
    return { providerKey: OFFICIAL_PROVIDER_KEY, reason: 'DATE_OR_WINDOW_OFFICIAL' };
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
 * Parse the innertube_relevance_share setting. PERCENT convention (0–100),
 * matching sibling lane settings (discovery_*_percent): '85' → 0.85,
 * '1' → 0.01, '100' → 1. Missing/empty values fall back to the default
 * (100%). Malformed values fail CLOSED to official-only (0) with a warning
 * naming the rejected value — never silently to full InnerTube routing.
 */
export function parseInnertubeShare(raw: unknown): number {
  if (raw === null || raw === undefined) return INNERTUBE_RELEVANCE_SHARE_DEFAULT;
  const text = String(raw).trim();
  if (!text) return INNERTUBE_RELEVANCE_SHARE_DEFAULT;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    console.warn(JSON.stringify({ event: 'innertube_lane_share_invalid', rejectedValue: text, timestamp: new Date().toISOString() }));
    return 0;
  }
  return value / 100;
}

/**
 * Two-strike per-query fallback: only *provider/transient failures* count
 * as strikes — a run with zero successful provider requests that failed,
 * was rate-limited, or errored. A run with any successful request (even a
 * genuine zero-result empty, or a FAILED finalization after successes) is
 * not a strike: retrying it on the official API would burn quota
 * re-asking a question InnerTube already answered. Callers must scope the
 * window to InnerTube runs after the query's last official run, so an
 * intervening official run resets the strikes (no permanent exile).
 */
export function innertubeQueryFallbackRequired(
  recentRuns: Array<{ status?: string | null; providerRequestsSucceeded?: number | null; providerRequestsFailed?: number | null; providerRateLimited?: number | null }>,
): boolean {
  if (recentRuns.length < 2) return false;
  const strike = (run: { status?: string | null; providerRequestsSucceeded?: number | null; providerRequestsFailed?: number | null; providerRateLimited?: number | null }) =>
    !(Number(run.providerRequestsSucceeded) > 0)
    && (run.status === 'FAILED'
      || Number(run.providerRequestsFailed) > 0
      || Number(run.providerRateLimited) > 0);
  return strike(recentRuns[0]) && strike(recentRuns[1]);
}

export interface LaneRoutingContext {
  share: number;
  guardrailTripped: boolean;
  guardTotal: number;
  guardFailures: number;
  /** True when either backing read failed; callers must not apply lane routing on a degraded context. */
  degraded: boolean;
}

type LaneContextDb = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

let laneContextCache: { atMs: number; context: LaneRoutingContext } | null = null;
const LANE_CONTEXT_TTL_MS = 60_000;

/**
 * Load the shared lane-routing context (share setting + hourly guardrail
 * evaluation) with a 60s process-local cache, so per-candidate scheduling
 * does not re-run the ledger aggregate for every candidate. Failures are
 * not cached and fail closed: a ledger-read failure trips the guardrail
 * (official), a share-read failure degrades the context without claiming a
 * guardrail trip (see loadLaneRoutingContext body); callers invoke this on
 * a pool connection, never inside the scheduling transaction, so a read
 * failure cannot poison the candidate transaction.
 */
export async function loadLaneRoutingContext(db: LaneContextDb): Promise<LaneRoutingContext> {
  const now = Date.now();
  if (laneContextCache && now - laneContextCache.atMs < LANE_CONTEXT_TTL_MS) {
    return laneContextCache.context;
  }
  try {
    let shareFailed = false;
    let guardFailed = false;
    const [shareRes, guardRes] = await Promise.all([
      db.query(`SELECT setting_value FROM app_settings WHERE setting_key='innertube_relevance_share' LIMIT 1`).catch(() => { shareFailed = true; return { rows: [] as any[] }; }),
      // Numerator is TRANSIENT_ERROR only: RATE_LIMITED events are pressure
      // signals handled by cooling exclusions, not transient failures.
      db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status='TRANSIENT_ERROR')::int AS failures FROM provider_call_events WHERE provider='youtube-innertube' AND operation='search' AND occurred_at > now() - interval '1 hour'`).catch(() => { guardFailed = true; return { rows: [] as any[] }; }),
    ]);
    const failed = shareFailed || guardFailed;
    const guardRow = (guardRes.rows?.[0] || {}) as any;
    const guardTotal = Number(guardRow.total || 0);
    const guardFailures = Number(guardRow.failures || 0);
    const context: LaneRoutingContext = {
      share: parseInnertubeShare((shareRes.rows?.[0] as any)?.setting_value),
      // Fail closed on LEDGER-read failure only: an unreadable share row
      // degrades the context (discretionary picks suppressed by callers)
      // without masquerading as a 0/0 transient-error guardrail trip.
      guardrailTripped: guardFailed || innertubeGuardrailTripped({ totalCalls: guardTotal, failureCalls: guardFailures }),
      guardTotal,
      guardFailures,
      degraded: failed,
    };
    if (failed) {
      console.warn(JSON.stringify({ event: 'innertube_lane_context_degraded', timestamp: new Date(now).toISOString() }));
    }
    // Never cache a failure-derived context: defaulted share/guardrail
    // values cached for a minute would misroute RELEVANCE work.
    if (!failed) laneContextCache = { atMs: now, context };
    return context;
  } catch {
    // Fail closed: an unreadable ledger must trip the guardrail (official),
    // never silently route RELEVANCE work to InnerTube at default share.
    return { share: INNERTUBE_RELEVANCE_SHARE_DEFAULT, guardrailTripped: true, guardTotal: 0, guardFailures: 0, degraded: true };
  }
}

/** Test seam: drop the cached lane context. */
export function resetLaneRoutingContextCacheForTests(): void {
  laneContextCache = null;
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
