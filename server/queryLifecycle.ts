/**
 * Query lifecycle policy (pure): coverage-complete evidence gates,
 * lifecycle tier classification for selection, and reprobe outcomes.
 *
 * Evidence is denominated in RESULTS explored (provider-invariant:
 * official pages carry 50 results, InnerTube 20), never raw page counts,
 * so the same thresholds mean the same evidence on either provider.
 */

export type QueryLifecycleState =
  | 'NEVER_RUN'
  | 'EXPLORING'
  | 'MATURE_PRODUCTIVE'
  | 'MATURE_WEAK'
  | 'DORMANT'
  | 'REPROBE'
  | 'RETIRED_EXHAUSTED';

export type LifecycleTier = 'NEVER_RUN' | 'EXPLORING' | 'REPROBE' | 'MATURE_PRODUCTIVE' | 'MATURE_WEAK';

export interface ArmEvidence {
  lane: string;
  ordering: string;
  runs: number;
  results: number;
}

/** Arms planned for every query. CHANNEL/DATE is not a planned arm (no prod evidence it exists). */
export const DEFAULT_PLANNED_ARMS: ReadonlyArray<{ lane: string; ordering: string }> = [
  { lane: 'VIDEO', ordering: 'RELEVANCE' },
  { lane: 'CHANNEL', ordering: 'RELEVANCE' },
  { lane: 'VIDEO', ordering: 'DATE' },
];

export const ARM_MIN_RUNS = 2;
export const ARM_MIN_RESULTS = 200;
export const REPROBE_BASE_DORMANCY_DAYS = 14;
export const REPROBE_MAX_FAILURES = 3;

function armKey(lane: string, ordering: string): string {
  return `${String(lane).toUpperCase()}|${String(ordering).toUpperCase()}`;
}

/** Planned arms = defaults ∪ any arm actually present in evidence for this query. */
export function plannedArmsFor(arms: ArmEvidence[]): Array<{ lane: string; ordering: string }> {
  const planned = new Map<string, { lane: string; ordering: string }>();
  for (const arm of DEFAULT_PLANNED_ARMS) planned.set(armKey(arm.lane, arm.ordering), arm);
  for (const arm of arms) planned.set(armKey(arm.lane, arm.ordering), { lane: arm.lane, ordering: arm.ordering });
  return [...planned.values()];
}

export function armCoverageComplete(
  arm: ArmEvidence | undefined,
  minRuns: number = ARM_MIN_RUNS,
  minResults: number = ARM_MIN_RESULTS,
): boolean {
  return !!arm && arm.runs >= minRuns && arm.results >= minResults;
}

/** Every planned arm has ≥minRuns completed runs AND ≥minResults explored. */
export function coverageComplete(
  arms: ArmEvidence[],
  minRuns: number = ARM_MIN_RUNS,
  minResults: number = ARM_MIN_RESULTS,
): boolean {
  if (!arms.length) return false;
  const byKey = new Map(arms.map(a => [armKey(a.lane, a.ordering), a]));
  return plannedArmsFor(arms).every(planned =>
    armCoverageComplete(byKey.get(armKey(planned.lane, planned.ordering)), minRuns, minResults));
}

/** 0 = fully covered; higher = more coverage debt. Used to order EXPLORING candidates. */
export function coverageDeficit(
  arms: ArmEvidence[],
  minRuns: number = ARM_MIN_RUNS,
  minResults: number = ARM_MIN_RESULTS,
): number {
  const byKey = new Map(arms.map(a => [armKey(a.lane, a.ordering), a]));
  let deficit = 0;
  for (const planned of plannedArmsFor(arms)) {
    const arm = byKey.get(armKey(planned.lane, planned.ordering));
    const runs = arm?.runs ?? 0;
    const results = arm?.results ?? 0;
    deficit += Math.max(0, (minRuns - runs) / Math.max(1, minRuns));
    deficit += Math.max(0, (minResults - results) / Math.max(1, minResults));
  }
  return deficit;
}

export interface LifecycleTierInput {
  state: QueryLifecycleState | string | null | undefined;
  timesExecuted: number;
  arms: ArmEvidence[];
  /** Decayed fresh-confirmed creators per run (selector posterior counts). */
  decayedFreshPerRun: number;
  /** Productive threshold: coverage-complete queries at/above this fresh/run stay in exploitation rotation. */
  productiveFreshPerRun?: number;
  dormancyExpired?: boolean;
  reprobeCount?: number;
}

export const PRODUCTIVE_FRESH_PER_RUN_DEFAULT = 0.25;

export function classifyLifecycleTier(input: LifecycleTierInput): LifecycleTier {
  const state = String(input.state || 'EXPLORING');
  const covered = coverageComplete(input.arms);
  if (state === 'NEVER_RUN' || !(input.timesExecuted > 0)) return 'NEVER_RUN';
  if (state === 'DORMANT' && input.dormancyExpired) return 'REPROBE';
  if (!covered) return 'EXPLORING';
  const threshold = Number.isFinite(input.productiveFreshPerRun)
    ? (input.productiveFreshPerRun as number)
    : PRODUCTIVE_FRESH_PER_RUN_DEFAULT;
  return input.decayedFreshPerRun >= threshold ? 'MATURE_PRODUCTIVE' : 'MATURE_WEAK';
}

export type ReprobeOutcome =
  | { action: 'REACTIVATE' }
  | { action: 'EXTEND_DORMANCY'; nextDormancyDays: number }
  | { action: 'RETIRE' };

/**
 * Reprobe outcome after a DATE-window check: any brand-new creator
 * reactivates exploration; a zero-yield reprobe doubles dormancy
 * (14d → 28d → 56d) and the third failure retires the query.
 */
export function reprobeOutcome(input: {
  brandNewCreators: number;
  reprobeCount: number;
  dormancyCycles: number;
}): ReprobeOutcome {
  if (input.brandNewCreators > 0) return { action: 'REACTIVATE' };
  const failures = Math.max(0, Math.trunc(input.reprobeCount) || 0) + 1;
  if (failures >= REPROBE_MAX_FAILURES) return { action: 'RETIRE' };
  const cycles = Math.max(0, Math.trunc(input.dormancyCycles) || 0);
  return {
    action: 'EXTEND_DORMANCY',
    nextDormancyDays: REPROBE_BASE_DORMANCY_DAYS * 2 ** cycles,
  };
}

/** Dormancy length after the n-th dormancy entry (0-based cycles already served). */
export function dormancyDaysForCycle(cyclesAlreadyServed: number): number {
  const cycles = Math.max(0, Math.trunc(cyclesAlreadyServed) || 0);
  return REPROBE_BASE_DORMANCY_DAYS * 2 ** cycles;
}
