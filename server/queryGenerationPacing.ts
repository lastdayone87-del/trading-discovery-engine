/**
 * Shared pacing for provider-backed query generation.
 *
 * The old fixed six-hour per-country throttle suppressed cached-batch
 * rotation and kept generation concentrated in a handful of countries. Pacing
 * is now configurable per generator (in minutes) so the background cycle can
 * serve every scope country while still bounding provider traffic.
 */

export const DEFAULT_QUERY_GENERATION_INTERVAL_MINUTES = 240;
export const MAX_QUERY_GENERATION_INTERVAL_MINUTES = 1440;

export function resolveQueryGenerationIntervalMs(
  rawMinutes: string | number | null | undefined,
  defaultMinutes = DEFAULT_QUERY_GENERATION_INTERVAL_MINUTES,
): number {
  const parsed = typeof rawMinutes === 'number' ? rawMinutes : Number(String(rawMinutes ?? '').trim());
  const minutes = Number.isFinite(parsed) && parsed > 0
    ? Math.min(MAX_QUERY_GENERATION_INTERVAL_MINUTES, Math.max(1, parsed))
    : defaultMinutes;
  const bounded = Number.isFinite(minutes) && minutes > 0
    ? Math.min(MAX_QUERY_GENERATION_INTERVAL_MINUTES, Math.max(1, minutes))
    : DEFAULT_QUERY_GENERATION_INTERVAL_MINUTES;
  return Math.round(bounded * 60_000);
}

export function queryGenerationIntervalDue(
  lastAttemptAt: string | number | Date | null | undefined,
  nowMs: number,
  intervalMs: number,
): boolean {
  if (lastAttemptAt === null || lastAttemptAt === undefined || lastAttemptAt === '') return true;
  const attemptedAt = lastAttemptAt instanceof Date
    ? lastAttemptAt.getTime()
    : typeof lastAttemptAt === 'number'
      ? lastAttemptAt
      : Date.parse(String(lastAttemptAt));
  if (!Number.isFinite(attemptedAt)) return true;
  return attemptedAt <= nowMs - Math.max(0, intervalMs);
}
