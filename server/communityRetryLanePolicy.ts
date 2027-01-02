/**
 * Demand-responsive fresh-first lane policy for RETRY_COMMUNITY_ACQUISITION.
 *
 * Pure policy helpers — no DB or worker runtime coupling. Starting thresholds
 * are intentionally conservative and tunable from PR A queue-age telemetry:
 *
 * - No claimable fresh rows -> 100% backlog
 * - Oldest claimable fresh row < 2h -> up to 1 in 4 backlog
 * - Oldest claimable fresh row 2-6h -> 1 in 10 backlog
 * - Oldest claimable fresh row >= 6h -> 1 in 20 floor (never zero while fresh work exists)
 *
 * Freshness is defined from `channels.admitted_at >= now() - 24 hours` (not
 * job `created_at`). Existing lease, ownership, heartbeat, attempt, and
 * recovery safeguards stay in `claimNextJob` untouched.
 */

export const COMMUNITY_RETRY_FRESH_WINDOW_HOURS = 24;
export const COMMUNITY_RETRY_AGE_TIER_MODERATE_MS = 2 * 60 * 60_000;
export const COMMUNITY_RETRY_AGE_TIER_HIGH_MS = 6 * 60 * 60_000;

export const COMMUNITY_RETRY_BACKLOG_INTERVAL_NORMAL = 4;
export const COMMUNITY_RETRY_BACKLOG_INTERVAL_MODERATE = 10;
export const COMMUNITY_RETRY_BACKLOG_INTERVAL_FLOOR = 20;

export type CommunityRetryLane = 'fresh' | 'backlog';

export interface CommunityRetryLanePlan {
  primary: CommunityRetryLane;
  fallback: CommunityRetryLane | null;
  backlogInterval: number | null;
  reservedBacklogTurn: boolean;
  preferFreshRetry?: boolean;
}

/**
 * Returns the 1-in-N backlog reservation interval for the given oldest
 * claimable fresh-row age in milliseconds, or `null` when no fresh work exists.
 */
export function resolveBacklogIntervalForFreshAge(oldestFreshAgeMs: number | null): number | null {
  if (oldestFreshAgeMs === null || !Number.isFinite(oldestFreshAgeMs)) return null;
  const ageMs = Math.max(0, oldestFreshAgeMs);
  if (ageMs < COMMUNITY_RETRY_AGE_TIER_MODERATE_MS) return COMMUNITY_RETRY_BACKLOG_INTERVAL_NORMAL;
  if (ageMs < COMMUNITY_RETRY_AGE_TIER_HIGH_MS) return COMMUNITY_RETRY_BACKLOG_INTERVAL_MODERATE;
  return COMMUNITY_RETRY_BACKLOG_INTERVAL_FLOOR;
}

/**
 * Computes the ordered primary/fallback lanes for the next retry claim.
 * `claimSeq` is the zero-based count of previously succeeded retry claims, so
 * across every N claims `(claimSeq + 1) % N === 0` yields exactly 1 backlog
 * turn and N-1 fresh turns. On 1-in-4 non-backlog turns (`seq % 4 === 1`),
 * `preferFreshRetry` lets attempted/deferred fresh jobs advance even under
 * sustained untouched arrivals.
 */
export function chooseCommunityRetryLane(input: {
  oldestFreshAgeMs: number | null;
  claimSeq: number;
}): CommunityRetryLanePlan {
  const backlogInterval = resolveBacklogIntervalForFreshAge(input.oldestFreshAgeMs);
  if (backlogInterval === null) {
    return {
      primary: 'backlog',
      fallback: null,
      backlogInterval: null,
      reservedBacklogTurn: false,
    };
  }
  const seq = Number.isFinite(input.claimSeq) && input.claimSeq >= 0 ? Math.floor(input.claimSeq) : 0;
  const reservedBacklogTurn = ((seq + 1) % backlogInterval) === 0;
  if (reservedBacklogTurn) {
    return { primary: 'backlog', fallback: 'fresh', backlogInterval, reservedBacklogTurn: true, preferFreshRetry: false };
  }
  return {
    primary: 'fresh',
    fallback: 'backlog',
    backlogInterval,
    reservedBacklogTurn: false,
    preferFreshRetry: (seq % 4) === 1,
  };
}

export interface CommunityRetryLaneScheduler {
  plan(oldestFreshAgeMs: number | null): CommunityRetryLanePlan;
  reserve(oldestFreshAgeMs: number | null): CommunityRetryLanePlan;
  release(plan: CommunityRetryLanePlan): void;
  recordClaim(): void;
  getClaimSeq(): number;
  reset(): void;
}

export const COMMUNITY_RETRY_MAX_BACKLOG_DEBT = 5;

export function createCommunityRetryLaneScheduler(): CommunityRetryLaneScheduler {
  let claimSeq = 0;
  let pendingBacklogDebt = 0;
  const releasedPlans = new WeakSet<CommunityRetryLanePlan>();
  return {
    plan(oldestFreshAgeMs) {
      const backlogInterval = resolveBacklogIntervalForFreshAge(oldestFreshAgeMs);
      if (backlogInterval !== null && pendingBacklogDebt > 0) {
        return { primary: 'backlog', fallback: 'fresh', backlogInterval, reservedBacklogTurn: true };
      }
      return chooseCommunityRetryLane({ oldestFreshAgeMs, claimSeq });
    },
    reserve(oldestFreshAgeMs) {
      const backlogInterval = resolveBacklogIntervalForFreshAge(oldestFreshAgeMs);
      if (backlogInterval === null) {
        return { primary: 'backlog', fallback: null, backlogInterval: null, reservedBacklogTurn: false };
      }
      if (pendingBacklogDebt > 0) {
        pendingBacklogDebt -= 1;
        return { primary: 'backlog', fallback: 'fresh', backlogInterval, reservedBacklogTurn: true };
      }
      // Advance synchronously before any awaited DB work so concurrent workers
      // receive distinct turns and preserve the 1-in-N allocation.
      const decision = chooseCommunityRetryLane({ oldestFreshAgeMs, claimSeq });
      claimSeq += 1;
      return decision;
    },
    release(plan) {
      if (plan.backlogInterval === null) return;
      if (releasedPlans.has(plan)) return;
      releasedPlans.add(plan);
      if (plan.reservedBacklogTurn) {
        // Bound debt to worker concurrency so overlapping rollbacks never lose a turn
        // and an empty queue cannot trigger a long backlog burst.
        pendingBacklogDebt = Math.min(COMMUNITY_RETRY_MAX_BACKLOG_DEBT, pendingBacklogDebt + 1);
        return;
      }
      // Only step back non-backlog turns so releasing never skips a backlog slot.
      if (claimSeq > 0 && (claimSeq % plan.backlogInterval) !== 0) {
        claimSeq -= 1;
      }
    },
    recordClaim() {
      claimSeq += 1;
    },
    getClaimSeq() {
      return claimSeq;
    },
    reset() {
      claimSeq = 0;
      pendingBacklogDebt = 0;
    },
  };
}

/**
 * SQL EXISTS predicate identifying retry jobs whose channel was admitted in
 * the last 24 hours. Uses `channels.channel_id` primary-key lookup.
 */
export function communityRetryFreshExistsSql(alias = 'jobs'): string {
  return `EXISTS (SELECT 1 FROM channels c WHERE c.channel_id = ${alias}.payload->>'channelId' AND c.admitted_at >= now() - interval '${COMMUNITY_RETRY_FRESH_WINDOW_HOURS} hours')`;
}
