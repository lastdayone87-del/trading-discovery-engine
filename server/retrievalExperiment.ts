/**
 * P2 retrieval experiment harness (EXPERIMENTAL testability, no promotion).
 * Pure, deterministic, DB-free. Provides:
 *  - windowed search params (publishedAfter/Before slicing) as opt-in treatment
 *  - hash-based ordering experiment arm assignment with propensity
 * Serving path is UNCHANGED: callers must explicitly opt into treatment with
 * experiment metadata (experimentId, caps). All numeric values here are
 * B (experiment design params) or E (temporary pilot values), never A.
 * UCB1 remains the control; Thompson/contextual challengers arrive in P4.
 */
import { createHash } from 'node:crypto';

export const RETRIEVAL_EXPERIMENT_VERSION = 'retrieval-experiment-v1';

export interface SearchWindow {
  publishedAfter?: string;
  publishedBefore?: string;
}

export interface WindowedSearchParams {
  params: Record<string, string | number>;
  windowApplied: boolean;
  experimentId: string | null;
}

/**
 * Full-datetime RFC3339 (YouTube publishedAfter/Before contract).
 * Date-only values such as 2026-01-01 are rejected even though Date.parse
 * accepts them: the API requires a complete timestamp with timezone.
 */
const RFC3339_FULL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function requireRfc3339(value: string, code: string): void {
  if (!RFC3339_FULL_DATETIME.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(code);
}

/**
 * Build windowed search params. Control (no window, empty window, or no
 * experimentId) returns base params unchanged with windowApplied:false.
 * Treatment requires at least one valid RFC3339 bound AND an experimentId
 * so replay can attribute the extra page cost. Invalid window throws
 * (fail-closed, no fetch).
 */
export function buildWindowedSearchParams(
  base: Record<string, string | number>,
  window: SearchWindow | null,
  experimentId: string | null,
): WindowedSearchParams {
  if (!window || !experimentId?.trim()) return { params: { ...base }, windowApplied: false, experimentId: null };
  const { publishedAfter, publishedBefore } = window;
  if (publishedAfter === undefined && publishedBefore === undefined) {
    return { params: { ...base }, windowApplied: false, experimentId: null };
  }
  if (publishedAfter !== undefined) requireRfc3339(publishedAfter, 'INVALID_WINDOW_PUBLISHED_AFTER');
  if (publishedBefore !== undefined) requireRfc3339(publishedBefore, 'INVALID_WINDOW_PUBLISHED_BEFORE');
  if (
    publishedAfter !== undefined &&
    publishedBefore !== undefined &&
    Date.parse(publishedAfter) >= Date.parse(publishedBefore)
  ) {
    throw new Error('INVALID_WINDOW_EMPTY_RANGE');
  }
  return {
    params: {
      ...base,
      ...(publishedAfter !== undefined ? { publishedAfter } : {}),
      ...(publishedBefore !== undefined ? { publishedBefore } : {}),
    },
    windowApplied: true,
    experimentId: experimentId.trim(),
  };
}

export type OrderingExperimentArm = 'CONTROL' | 'TREATMENT';

export interface ExecutionSearchWindow {
  publishedAfter?: string;
  publishedBefore?: string;
}

/**
 * Resolves a recorded job-payload search window for execution. Re-validates
 * through buildWindowedSearchParams (fail-closed): malformed or experiment-
 * less windows resolve to null and the fetch proceeds unwindowed — with one
 * exception: lifecycle reprobe windows (`lifecycleReprobe: true`, no
 * experimentId) validate against the same bounds standard and apply.
 * Pure.
 */
export function resolveExecutionSearchWindow(input: unknown): ExecutionSearchWindow | null {
  if (!input || typeof input !== 'object') return null;
  const recorded = input as { publishedAfter?: unknown; publishedBefore?: unknown; experimentId?: unknown; lifecycleReprobe?: unknown };
  const bounds: SearchWindow = {};
  if (typeof recorded.publishedAfter === 'string') bounds.publishedAfter = recorded.publishedAfter;
  if (typeof recorded.publishedBefore === 'string') bounds.publishedBefore = recorded.publishedBefore;
  if (bounds.publishedAfter === undefined && bounds.publishedBefore === undefined) return null;
  // Lifecycle reprobe windows are operational (not experiment) windows: they
  // carry no experimentId, but are validated to the same bounds standard.
  if (recorded.lifecycleReprobe === true) {
    try {
      const applied = buildWindowedSearchParams({}, bounds, 'lifecycle-reprobe');
      if (!applied.windowApplied) return null;
      const resolved: ExecutionSearchWindow = {};
      if (typeof applied.params.publishedAfter === 'string') resolved.publishedAfter = applied.params.publishedAfter;
      if (typeof applied.params.publishedBefore === 'string') resolved.publishedBefore = applied.params.publishedBefore;
      return resolved.publishedAfter === undefined && resolved.publishedBefore === undefined ? null : resolved;
    } catch {
      return null;
    }
  }
  const experimentId = typeof recorded.experimentId === 'string' ? recorded.experimentId : '';
  try {
    const applied = buildWindowedSearchParams({}, bounds, experimentId);
    if (!applied.windowApplied) return null;
    const resolved: ExecutionSearchWindow = {};
    if (typeof applied.params.publishedAfter === 'string') resolved.publishedAfter = applied.params.publishedAfter;
    if (typeof applied.params.publishedBefore === 'string') resolved.publishedBefore = applied.params.publishedBefore;
    return resolved.publishedAfter === undefined && resolved.publishedBefore === undefined ? null : resolved;
  } catch {
    return null;
  }
}

export interface OrderingExperimentAssignment {
  arm: OrderingExperimentArm;
  /** Propensity in basis points, compatible with outcomeFeedback allocationProbability = bp/10000. */
  propensityBasisPoints: number;
  bucket: number;
  policyVersion: string;
}

function bucketFor(key: string): number {
  const digest = createHash('sha256').update(key).digest('hex');
  return Number.parseInt(digest.slice(0, 8), 16) % 10000;
}

/**
 * Deterministic ordering experiment assignment (replay-safe, no Math.random).
 * Disabled by default: treatmentBasisPoints=0 forces CONTROL with propensity
 * 10000. Callers pass treatmentBasisPoints as B (experiment metadata).
 * Frozen-pool rule: compare arms only on identical candidate pools.
 */
export function selectOrderingExperimentArm(
  opportunityKey: string,
  treatmentBasisPoints = 0,
): OrderingExperimentAssignment {
  if (!opportunityKey.trim()) throw new Error('OPPORTUNITY_KEY_REQUIRED');
  if (!Number.isInteger(treatmentBasisPoints) || treatmentBasisPoints < 0 || treatmentBasisPoints > 10000) {
    throw new Error('INVALID_TREATMENT_BASIS_POINTS');
  }
  if (treatmentBasisPoints === 0) {
    return { arm: 'CONTROL', propensityBasisPoints: 10000, bucket: bucketFor(opportunityKey), policyVersion: RETRIEVAL_EXPERIMENT_VERSION };
  }
  const bucket = bucketFor(`${RETRIEVAL_EXPERIMENT_VERSION}:${opportunityKey}`);
  const arm: OrderingExperimentArm = bucket < treatmentBasisPoints ? 'TREATMENT' : 'CONTROL';
  return {
    arm,
    propensityBasisPoints: arm === 'TREATMENT' ? treatmentBasisPoints : 10000 - treatmentBasisPoints,
    bucket,
    policyVersion: RETRIEVAL_EXPERIMENT_VERSION,
  };
}
