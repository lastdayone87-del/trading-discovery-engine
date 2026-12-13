/**
 * Deterministic scheduling-failure guard for the autonomous producer.
 *
 * A candidate whose scheduling transaction fails with a lineage mismatch
 * (frontier allocation neighborhood lineage, Phase9 treatment lineage)
 * will fail identically every time it is re-selected, because selection
 * is eligibility-based and the failure does not change eligibility. The
 * producer loop used to re-select the same candidate every rotation,
 * burning ~2 minutes per doomed scheduling transaction and stalling
 * fresh scheduling for hours.
 *
 * Two reversible layers prevent that without permanently excluding a
 * candidate that may become eligible later:
 *  1. Per-cycle exclusion: the producer keeps a cycle-local set of
 *     query ids that failed deterministically this cycle and never
 *     re-offers them within the same cycle.
 *  2. Cross-cycle dormancy: after deterministic failures in 3 distinct
 *     cycles, the query gets a 6-hour `next_eligible_at` dormancy (the
 *     existing reversible eligibility gate also used by the saturation
 *     sweep). It is never collection-REJECTED by this path, and a
 *     successful schedule resets the failure counter.
 */

export function isDeterministicLineageFailure(message: string): boolean {
  return /FRONTIER_ALLOCATION_NEIGHBORHOOD_LINEAGE_MISMATCH|PHASE9_TREATMENT_CHANGED_PHASE8_NEIGHBORHOOD|LINEAGE_MISMATCH/.test(message || '');
}

export interface LineageFailureState {
  /** Number of distinct scheduling cycles with a deterministic failure. */
  distinctCycles: number;
  lastCycleId?: string;
  lastAt?: string;
  errorCode?: string;
}

export const LINEAGE_DORMANCY_FAILURE_THRESHOLD = 3;
export const LINEAGE_DORMANCY_HOURS = 6;

export function parseLineageFailureState(metadata: unknown): LineageFailureState | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const raw = (metadata as Record<string, unknown>).lineageFailure;
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const distinctCycles = Number(record.distinctCycles);
  if (!Number.isFinite(distinctCycles) || distinctCycles < 0) return undefined;
  return {
    distinctCycles: Math.floor(distinctCycles),
    ...(typeof record.lastCycleId === 'string' ? { lastCycleId: record.lastCycleId } : {}),
    ...(typeof record.lastAt === 'string' ? { lastAt: record.lastAt } : {}),
    ...(typeof record.errorCode === 'string' ? { errorCode: record.errorCode } : {}),
  };
}

export interface LineageFailureNextState {
  state: LineageFailureState;
  /** True when this failure reaches the dormancy threshold. */
  applyDormancy: boolean;
  dormancyUntilIso?: string;
}

/**
 * Pure state transition for one deterministic failure. Repeated failures
 * inside the same cycle do not inflate the distinct-cycle count. When
 * the threshold is reached, dormancy applies and the counter resets, so
 * the candidate gets a fresh evaluation window after dormancy expires.
 */
export function nextLineageFailureState(
  previous: LineageFailureState | undefined,
  cycleId: string,
  now: Date,
  errorCode?: string,
): LineageFailureNextState {
  // A zero-count state (post-dormancy reset or post-success clear) with
  // this cycle's id is a new window, not a same-cycle repeat: a failure
  // later in the cycle that cleared it must count as the first failure.
  const sameCycle = previous?.lastCycleId === cycleId && previous.distinctCycles > 0;
  const distinctCycles = previous
    ? (sameCycle ? previous.distinctCycles : previous.distinctCycles + 1)
    : 1;
  const base: LineageFailureState = {
    distinctCycles,
    lastCycleId: cycleId,
    lastAt: now.toISOString(),
    ...(errorCode ? { errorCode } : previous?.errorCode ? { errorCode: previous.errorCode } : {}),
  };
  if (distinctCycles >= LINEAGE_DORMANCY_FAILURE_THRESHOLD) {
    const dormancyUntil = new Date(now.getTime() + LINEAGE_DORMANCY_HOURS * 3600_000);
    return {
      state: { ...base, distinctCycles: 0 },
      applyDormancy: true,
      dormancyUntilIso: dormancyUntil.toISOString(),
    };
  }
  return { state: base, applyDormancy: false };
}

/** Cleared state recorded after a successful schedule. */
export function clearedLineageFailureState(cycleId: string, now: Date): LineageFailureState {
  return { distinctCycles: 0, lastCycleId: cycleId, lastAt: now.toISOString() };
}

/**
 * Route-scoped exclusion key. A lineage failure is a property of the
 * (query, allocation origin, lane, ordering) combination validated by
 * the scheduling transaction — not of the query alone. Excluding by
 * this key suppresses only the route that actually failed within the
 * cycle; the same query under a different valid route still gets its
 * attempt. Cross-cycle dormancy remains query-level (3 distinct
 * cycles, 6h, reversible) as designed.
 */
export function lineageExclusionKey(
  queryId: number,
  route: { allocationOrigin?: string; lane?: string | null; ordering?: string | null },
): string {
  return `${queryId}|${route.allocationOrigin || 'LEGACY'}|${route.lane || ''}|${route.ordering || ''}`;
}
