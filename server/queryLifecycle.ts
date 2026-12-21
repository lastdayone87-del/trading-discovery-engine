/**
 * Query lifecycle policy (pure): coverage-complete evidence gates,
 * lifecycle tier classification for selection, and reprobe outcomes.
 *
 * Evidence is denominated in RESULTS explored (provider-invariant:
 * official pages carry 50 results, InnerTube 20), never raw page counts,
 * so the same thresholds mean the same evidence on either provider.
 */

import type { QueryLifecycleState } from '../src/types';

export type { QueryLifecycleState };

export type LifecycleTier = 'NEVER_RUN' | 'EXPLORING' | 'REPROBE' | 'MATURE_PRODUCTIVE' | 'MATURE_WEAK';

export interface ArmEvidence {
  lane: string;
  ordering: string;
  runs: number;
  results: number;
  /** Cumulative fresh-confirmed creators recorded on this arm (provider-inclusive). */
  freshConfirmed?: number;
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

/**
 * Shape-aware planned arms: LONG_TAIL queries that are not channel-viable
 * never plan a CHANNEL arm (discoveryArmPlan), so requiring CHANNEL
 * coverage-complete for them would make dormancy unattainable forever.
 * Callers with a shape-aware plan pass it explicitly; the default union
 * above remains for legacy callers.
 */
export function shapePlannedArms(
  planned: ReadonlyArray<{ lane: string; ordering: string }>,
  present: ArmEvidence[],
): Array<{ lane: string; ordering: string }> {
  // An explicit shape-aware plan is authoritative: arms the plan never
  // schedules (e.g. CHANNEL for non-channel-viable LONG_TAIL queries) must
  // not re-enter the requirement via stray legacy arm rows, or coverage
  // becomes permanently unattainable for that cohort.
  if (planned.length > 0) return [...planned];
  void present;
  return plannedArmsFor(present);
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
  plannedOverride?: ReadonlyArray<{ lane: string; ordering: string }>,
): boolean {
  if (!arms.length) return false;
  const byKey = new Map(arms.map(a => [armKey(a.lane, a.ordering), a]));
  const planned = plannedOverride ? shapePlannedArms(plannedOverride, arms) : plannedArmsFor(arms);
  return planned.every(plannedArm =>
    armCoverageComplete(byKey.get(armKey(plannedArm.lane, plannedArm.ordering)), minRuns, minResults));
}

/** 0 = fully covered; higher = more coverage debt. Used to order EXPLORING candidates. */
export function coverageDeficit(
  arms: ArmEvidence[],
  minRuns: number = ARM_MIN_RUNS,
  minResults: number = ARM_MIN_RESULTS,
  plannedOverride?: ReadonlyArray<{ lane: string; ordering: string }>,
): number {
  const byKey = new Map(arms.map(a => [armKey(a.lane, a.ordering), a]));
  let deficit = 0;
  const plannedList = plannedOverride ? shapePlannedArms(plannedOverride, arms) : plannedArmsFor(arms);
  for (const planned of plannedList) {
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
  /** Shape-aware planned arms (discoveryArmPlan output) when available. */
  plannedArms?: ReadonlyArray<{ lane: string; ordering: string }>;
}

export const PRODUCTIVE_FRESH_PER_RUN_DEFAULT = 0.25;

export function classifyLifecycleTier(input: LifecycleTierInput): LifecycleTier {
  const state = String(input.state || 'EXPLORING');
  // NEVER_RUN is an execution fact, not a persisted label: a query that has
  // executed (timesExecuted>0) is never tiered NEVER_RUN again, whatever its
  // stored state says (the state column transitions on first completion).
  if (!(input.timesExecuted > 0)) return 'NEVER_RUN';
  const covered = coverageComplete(input.arms, ARM_MIN_RUNS, ARM_MIN_RESULTS, input.plannedArms);
  // Reprobe is a post-coverage lifecycle step: a dormant query that has not
  // completed exploration returns to EXPLORING, never enters the
  // reprobe→retire sequence without satisfying the coverage gate.
  if (state === 'DORMANT' && input.dormancyExpired && covered) return 'REPROBE';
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
 * reactivates the query (stored state returns to EXPLORING, but tiering is
 * evidence-derived — retained covered arm evidence tiers it MATURE_*
 * directly, it does not re-enter the EXPLORING tier); a zero-yield reprobe
 * doubles dormancy from the configured base (baseDormancyDays: first
 * failure 2x, second 4x, capped; at the default base 14 that is the
 * familiar 28d → 56d ladder) and the third failure retires the query.
 * Extension length derives from the failed-reprobe count, NOT
 * dormancyCycles: saturation sweeps also increment cycles on re-dormancy,
 * which would otherwise inflate later reprobe intervals past the cap.
 */
export function reprobeOutcome(input: {
  brandNewCreators: number;
  reprobeCount: number;
  dormancyCycles: number;
  /** Configured initial-dormancy base (query_saturation_dormancy_days); extensions double from it. */
  baseDormancyDays?: number;
}): ReprobeOutcome {
  if (input.brandNewCreators > 0) return { action: 'REACTIVATE' };
  const failures = Math.max(0, Math.trunc(input.reprobeCount) || 0) + 1;
  if (failures >= REPROBE_MAX_FAILURES) return { action: 'RETIRE' };
  void input.dormancyCycles;
  const base = Number.isFinite(input.baseDormancyDays) && (input.baseDormancyDays as number) > 0
    ? Math.trunc(input.baseDormancyDays as number)
    : REPROBE_BASE_DORMANCY_DAYS;
  // Extensions grow from the configured dormancy base (first failure 2x,
  // second 4x, capped): exponent comes from the failed-reprobe count only.
  return {
    action: 'EXTEND_DORMANCY',
    nextDormancyDays: Math.min(base * 4, base * 2 ** failures),
  };
}
