/**
 * Stage 1 retry-attempt budget, durable legacy slice resumption, and
 * lightweight per-attempt stage timing telemetry for RETRY_COMMUNITY_ACQUISITION.
 *
 * Pure helpers + non-invasive node:perf_hooks event-loop delay sampling so
 * unbounded legacy retries (which bypass the 8-URL ledger slice) stay strictly
 * bounded in URL count, page count, and wall-clock time without silently
 * dropping unfinished URLs.
 */
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { normalizeVisitUrl } from './visitUrl';

export const DEFAULT_LEGACY_RETRY_MAX_URLS = 6;
export const DEFAULT_LEGACY_RETRY_MAX_PAGES = 18;
export const DEFAULT_LEGACY_RETRY_WALL_CLOCK_MS = 60_000;
export const DEFAULT_LEGACY_RETRY_MAX_SLICES = 20;
export const MAX_LEGACY_RETRY_TRACKED_URLS = 1000;

export interface LegacyRetryState {
  completedUrls: string[];
  deferredUrls: string[];
  sliceCount: number;
}

export interface LegacyRetryBudget {
  maxUrls: number;
  maxPages: number;
  wallClockMs: number;
  deadlineAt: number;
  maxSlices: number;
  state: LegacyRetryState;
}

export interface LegacyRetryProgress {
  completedUrls: string[];
  deferredUrls: string[];
  seedsAttempted: number;
  pagesInspected: number;
  budgetHit: boolean;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function legacyUrlKey(raw: string): string {
  return normalizeVisitUrl(raw) || raw.trim();
}

function uniqueBoundedUrls(items: unknown, max: number): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = legacyUrlKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

export function resolveLegacyRetryState(raw: unknown): LegacyRetryState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { completedUrls: [], deferredUrls: [], sliceCount: 0 };
  }
  const obj = raw as Record<string, unknown>;
  const sliceCount = clampInt(obj.sliceCount, 0, 0, 1000);
  return {
    completedUrls: uniqueBoundedUrls(obj.completedUrls, MAX_LEGACY_RETRY_TRACKED_URLS),
    deferredUrls: uniqueBoundedUrls(obj.deferredUrls, MAX_LEGACY_RETRY_TRACKED_URLS),
    sliceCount,
  };
}

export function resolveLegacyRetryBudget(
  env: NodeJS.ProcessEnv = process.env,
  state?: LegacyRetryState,
  nowMs: number = Date.now(),
): LegacyRetryBudget {
  const maxUrls = clampInt(env.LEGACY_RETRY_MAX_URLS_PER_ATTEMPT, DEFAULT_LEGACY_RETRY_MAX_URLS, 1, 20);
  const maxPages = clampInt(env.LEGACY_RETRY_MAX_PAGES_PER_ATTEMPT, DEFAULT_LEGACY_RETRY_MAX_PAGES, 1, 100);
  const wallClockMs = clampInt(env.LEGACY_RETRY_WALL_CLOCK_BUDGET_MS, DEFAULT_LEGACY_RETRY_WALL_CLOCK_MS, 10_000, 180_000);
  const maxSlices = clampInt(env.LEGACY_RETRY_MAX_SLICES, DEFAULT_LEGACY_RETRY_MAX_SLICES, 1, 100);
  return {
    maxUrls,
    maxPages,
    wallClockMs,
    deadlineAt: nowMs + wallClockMs,
    maxSlices,
    state: state ? resolveLegacyRetryState(state) : { completedUrls: [], deferredUrls: [], sliceCount: 0 },
  };
}

/**
 * Merges per-slice progress monotonically: URLs completed in this slice leave
 * `deferredUrls` and join `completedUrls` (compared by normalized visit key);
 * unfinished URLs remain deferred for resumption on the next attempt. Keeps
 * total stored arrays bounded.
 */
export function mergeLegacyRetryState(
  prev: LegacyRetryState,
  completedThisSlice: readonly string[],
  deferredThisSlice: readonly string[],
  incrementSliceCount = true,
): LegacyRetryState {
  const completed = uniqueBoundedUrls([...prev.completedUrls, ...completedThisSlice], MAX_LEGACY_RETRY_TRACKED_URLS);
  const completedKeys = new Set(completed.map(legacyUrlKey));
  const deferred = uniqueBoundedUrls(
    [...deferredThisSlice, ...prev.deferredUrls].filter(url => !completedKeys.has(legacyUrlKey(url))),
    MAX_LEGACY_RETRY_TRACKED_URLS,
  );
  return {
    completedUrls: completed,
    deferredUrls: deferred,
    sliceCount: prev.sliceCount + (incrementSliceCount ? 1 : 0),
  };
}

/**
 * Only reschedule attempt-free when unfinished URLs remain, this slice made
 * durable progress (completed >= 1 URL), and the slice cap has not been hit.
 * Zero-progress timeouts fall through to the normal attempt-consuming failure
 * path so a single stuck URL cannot loop indefinitely.
 */
export function shouldDeferLegacyRetrySlice(
  budget: LegacyRetryBudget,
  progress: LegacyRetryProgress,
  nextState: LegacyRetryState,
): boolean {
  if (!progress.budgetHit || nextState.deferredUrls.length === 0) return false;
  if (progress.completedUrls.length === 0) return false;
  return nextState.sliceCount < budget.maxSlices;
}

export type RetryExecutionMode = 'pending' | 'ledger' | 'legacy';

export interface RetryStageTimings {
  event: 'community_retry_stage_timing';
  jobId: string;
  channelId: string;
  mode: RetryExecutionMode;
  ledgerPrepMs: number;
  youtubeAboutMs: number;
  aboutPacerWaitMs: number;
  aboutFetchMs: number;
  youtubeApiDescsMs: number;
  innertubeMs: number;
  videosScrapeMs: number;
  staticWebsiteMs: number;
  eventLoopLagMaxMs: number;
  totalMs: number;
  seedsAttempted: number;
  seedsDeferred: number;
  pagesInspected: number;
  budgetHit: boolean;
}

type RetryStageKey = keyof Pick<
  RetryStageTimings,
  | 'ledgerPrepMs'
  | 'youtubeAboutMs'
  | 'aboutPacerWaitMs'
  | 'aboutFetchMs'
  | 'youtubeApiDescsMs'
  | 'innertubeMs'
  | 'videosScrapeMs'
  | 'staticWebsiteMs'
>;

export interface RetryStageTimer {
  setMode(mode: RetryExecutionMode): void;
  add(stage: RetryStageKey, ms: number): void;
  measure<T>(stage: RetryStageKey, fn: () => Promise<T>): Promise<T>;
  recordCounts(counts: Partial<Pick<RetryStageTimings, 'seedsAttempted' | 'seedsDeferred' | 'pagesInspected' | 'budgetHit'>>): void;
  finish(): RetryStageTimings;
}

export function createRetryStageTimer(
  initialMode: RetryExecutionMode,
  meta: { jobId: string; channelId: string },
  nowMs: () => number = Date.now,
): RetryStageTimer {
  const startedAt = nowMs();
  let mode: RetryExecutionMode = initialMode;
  const durations = {
    ledgerPrepMs: 0,
    youtubeAboutMs: 0,
    aboutPacerWaitMs: 0,
    aboutFetchMs: 0,
    youtubeApiDescsMs: 0,
    innertubeMs: 0,
    videosScrapeMs: 0,
    staticWebsiteMs: 0,
  };
  const counts = {
    seedsAttempted: 0,
    seedsDeferred: 0,
    pagesInspected: 0,
    budgetHit: false,
  };
  let histogram: IntervalHistogram | null = null;
  let stopped = false;
  try {
    histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
  } catch {
    histogram = null;
  }

  const timer: RetryStageTimer = {
    setMode(next) {
      mode = next;
    },
    add(stage, ms) {
      if (Number.isFinite(ms) && ms > 0) {
        durations[stage] += ms;
      }
    },
    async measure(stage, fn) {
      const t0 = nowMs();
      try {
        return await fn();
      } finally {
        timer.add(stage, Math.max(0, nowMs() - t0));
      }
    },
    recordCounts(next) {
      if (typeof next.seedsAttempted === 'number' && Number.isFinite(next.seedsAttempted)) {
        counts.seedsAttempted = next.seedsAttempted;
      }
      if (typeof next.seedsDeferred === 'number' && Number.isFinite(next.seedsDeferred)) {
        counts.seedsDeferred = next.seedsDeferred;
      }
      if (typeof next.pagesInspected === 'number' && Number.isFinite(next.pagesInspected)) {
        counts.pagesInspected = next.pagesInspected;
      }
      if (typeof next.budgetHit === 'boolean') {
        counts.budgetHit = next.budgetHit;
      }
    },
    finish() {
      let eventLoopLagMaxMs = 0;
      if (histogram && !stopped) {
        stopped = true;
        try {
          histogram.disable();
          const maxNs = Number(histogram.max || 0);
          if (Number.isFinite(maxNs) && maxNs > 0) {
            eventLoopLagMaxMs = Math.round(maxNs / 1e6);
          }
        } catch {
          eventLoopLagMaxMs = 0;
        }
      }
      return {
        event: 'community_retry_stage_timing',
        jobId: meta.jobId,
        channelId: meta.channelId,
        mode,
        ledgerPrepMs: Math.round(durations.ledgerPrepMs),
        youtubeAboutMs: Math.round(durations.youtubeAboutMs),
        aboutPacerWaitMs: Math.round(durations.aboutPacerWaitMs),
        aboutFetchMs: Math.round(durations.aboutFetchMs),
        youtubeApiDescsMs: Math.round(durations.youtubeApiDescsMs),
        innertubeMs: Math.round(durations.innertubeMs),
        videosScrapeMs: Math.round(durations.videosScrapeMs),
        staticWebsiteMs: Math.round(durations.staticWebsiteMs),
        eventLoopLagMaxMs,
        totalMs: Math.max(0, Math.round(nowMs() - startedAt)),
        seedsAttempted: counts.seedsAttempted,
        seedsDeferred: counts.seedsDeferred,
        pagesInspected: counts.pagesInspected,
        budgetHit: counts.budgetHit,
      };
    },
  };
  return timer;
}

export function emitRetryStageTiming(timings: RetryStageTimings): void {
  try {
    console.log(JSON.stringify(timings));
  } catch {
    // Telemetry must never interrupt worker execution.
  }
}
