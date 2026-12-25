export const DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS = 5_000;

export interface SingleFlightCacheOptions {
  ttlMs: number;
  now?: () => number;
  env?: () => NodeJS.ProcessEnv;
}

export interface SingleFlightCache<T> {
  getOrLoad(key: string, loader: () => Promise<T>): Promise<T>;
  reset(): void;
}

/**
 * Kill switch for in-process diagnostics caching. Reads the env dynamically
 * when not overridden so runtime tests and hot env updates behave predictably.
 */
export function diagnosticsCacheDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.DIAGNOSTICS_CACHE_DISABLED || '').trim().toLowerCase() === 'true';
}

function attachStaleMetadata<T>(value: T, cachedAtMs: number, error: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...(value as Record<string, unknown>),
    stale: true,
    staleSince: new Date(cachedAtMs).toISOString(),
    staleReason: message,
  } as T;
}

/**
 * Lightweight in-process TTL cache with single-flight promise coalescing and
 * stale-on-error fallback for read-only operator dashboards.
 *
 * - Concurrent callers for the same key share one in-flight loader invocation.
 * - Failed loads never overwrite or poison the cache.
 * - When a refresh fails and a prior successful value exists, the prior value
 *   is returned marked `{ stale: true, staleSince, staleReason }`.
 * - When `DIAGNOSTICS_CACHE_DISABLED=true`, reads/writes bypass the TTL cache.
 */
export function createSingleFlightCache<T>(options: SingleFlightCacheOptions): SingleFlightCache<T> {
  const ttlMs = Math.max(0, options.ttlMs);
  const now = options.now || Date.now;
  const getEnv = options.env || (() => process.env);
  const entries = new Map<string, { value: T; cachedAtMs: number }>();
  const inFlight = new Map<string, Promise<T>>();

  return {
    async getOrLoad(key: string, loader: () => Promise<T>): Promise<T> {
      const disabled = diagnosticsCacheDisabled(getEnv());
      const currentMs = now();
      const cached = entries.get(key);

      if (!disabled && cached && currentMs - cached.cachedAtMs >= 0 && currentMs - cached.cachedAtMs < ttlMs) {
        return cached.value;
      }

      if (!disabled) {
        const pending = inFlight.get(key);
        if (pending) return pending;
      }

      const promise = (async () => {
        try {
          const fresh = await loader();
          if (!disabled) {
            entries.set(key, { value: fresh, cachedAtMs: now() });
          }
          return fresh;
        } catch (error) {
          if (!disabled && cached) {
            return attachStaleMetadata(cached.value, cached.cachedAtMs, error);
          }
          throw error;
        } finally {
          if (!disabled) {
            inFlight.delete(key);
          }
        }
      })();

      if (!disabled) {
        inFlight.set(key, promise);
      }
      return promise;
    },

    reset(): void {
      entries.clear();
      inFlight.clear();
    },
  };
}

/**
 * Execute async task factories with at most `maxConcurrent` active at once,
 * preserving result array ordering regardless of completion order.
 */
export async function runWithConcurrencyLimit<T>(
  tasks: Array<() => Promise<T>>,
  maxConcurrent: number,
): Promise<T[]> {
  if (tasks.length === 0) return [];
  const limit = Math.max(1, Math.trunc(maxConcurrent));
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= tasks.length) return;
      results[idx] = await tasks[idx]();
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export interface TimeoutQueryable {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
  connect?: () => Promise<{
    query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
    release: (err?: boolean | Error) => void;
  }>;
}

/**
 * Run a single read-only SQL statement under a bounded PostgreSQL
 * `statement_timeout`. For full pools (`connect()`), wraps execution in
 * `BEGIN READ ONLY; SET LOCAL statement_timeout = ...`. For query-only test
 * doubles, calls `query(sql, values)` directly with a non-leaking timer race.
 */
export async function runReadOnlyQueryWithTimeout(
  db: TimeoutQueryable,
  sql: string,
  values?: unknown[],
  timeoutMs: number = DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS,
): Promise<{ rows: any[]; rowCount?: number | null }> {
  const boundedMs = Math.max(100, Math.trunc(timeoutMs));
  if (typeof db.connect === 'function') {
    const client = await db.connect();
    let broken = false;
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = '${boundedMs}ms'`);
      const result = values === undefined ? await client.query(sql) : await client.query(sql, values);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { broken = true; });
      throw error;
    } finally {
      client.release(broken ? true : undefined);
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      values === undefined ? db.query(sql) : db.query(sql, values),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Diagnostics query timed out after ${boundedMs}ms`)), boundedMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
