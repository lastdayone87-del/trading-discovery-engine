export const DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS = 5_000;
export const DEFAULT_DIAGNOSTICS_FAILURE_BACKOFF_MS = 30_000;

export interface SingleFlightCacheOptions {
  ttlMs: number;
  failureBackoffMs?: number;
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
 * Lightweight in-process TTL cache with single-flight promise coalescing,
 * stale-on-error fallback, and failure backoff for read-only operator dashboards.
 *
 * - Concurrent callers for the same key share one in-flight loader invocation.
 * - Failed loads never overwrite or poison the cache.
 * - When a refresh fails and a prior successful value exists, the prior value
 *   is returned marked `{ stale: true, staleSince, staleReason }` and subsequent
 *   callers stay on that stale snapshot for `failureBackoffMs` (default 30s)
 *   without re-triggering the failing loader or mutating `staleSince`.
 * - A monotonic generation counter ensures `reset()` invalidates any in-flight
 *   load and clears failure backoff so stale completions cannot repopulate the
 *   cache or delete newer flights.
 * - When `DIAGNOSTICS_CACHE_DISABLED=true`, reads/writes/backoff bypass the cache.
 */
export function createSingleFlightCache<T>(options: SingleFlightCacheOptions): SingleFlightCache<T> {
  const ttlMs = Math.max(0, options.ttlMs);
  const failureBackoffMs = Math.max(0, options.failureBackoffMs ?? DEFAULT_DIAGNOSTICS_FAILURE_BACKOFF_MS);
  const now = options.now || Date.now;
  const getEnv = options.env || (() => process.env);
  const entries = new Map<string, { value: T; cachedAtMs: number }>();
  const failureBackoffs = new Map<string, { failedAtMs: number; error: unknown }>();
  const inFlight = new Map<string, { generation: number; promise: Promise<T> }>();
  let generation = 0;

  return {
    async getOrLoad(key: string, loader: () => Promise<T>): Promise<T> {
      const disabled = diagnosticsCacheDisabled(getEnv());
      const currentMs = now();
      const cached = entries.get(key);

      if (!disabled && cached && currentMs - cached.cachedAtMs >= 0 && currentMs - cached.cachedAtMs < ttlMs) {
        return cached.value;
      }

      if (!disabled && cached && failureBackoffMs > 0) {
        const backoff = failureBackoffs.get(key);
        if (backoff && currentMs - backoff.failedAtMs >= 0 && currentMs - backoff.failedAtMs < failureBackoffMs) {
          return attachStaleMetadata(cached.value, cached.cachedAtMs, backoff.error);
        }
      }

      if (!disabled) {
        const pending = inFlight.get(key);
        if (pending && pending.generation === generation) return pending.promise;
      }

      const loadGeneration = generation;
      const promise = (async () => {
        try {
          const fresh = await loader();
          if (!disabled && generation === loadGeneration) {
            entries.set(key, { value: fresh, cachedAtMs: now() });
            failureBackoffs.delete(key);
          }
          return fresh;
        } catch (error) {
          if (!disabled && cached && generation === loadGeneration) {
            if (failureBackoffMs > 0) {
              failureBackoffs.set(key, { failedAtMs: now(), error });
            }
            return attachStaleMetadata(cached.value, cached.cachedAtMs, error);
          }
          throw error;
        } finally {
          if (!disabled) {
            const currentFlight = inFlight.get(key);
            if (currentFlight && currentFlight.generation === loadGeneration && currentFlight.promise === promise) {
              inFlight.delete(key);
            }
          }
        }
      })();

      if (!disabled) {
        inFlight.set(key, { generation: loadGeneration, promise });
      }
      return promise;
    },

    reset(): void {
      generation += 1;
      entries.clear();
      failureBackoffs.clear();
      inFlight.clear();
    },
  };
}

/**
 * Reusable semaphore ensuring at most `maxConcurrent` async operations run
 * simultaneously (even when nested helpers fire multiple queries via Promise.all).
 */
export function createConcurrencyLimiter(maxConcurrent: number): <T>(fn: () => Promise<T>) => Promise<T> {
  const limit = Math.max(1, Math.trunc(maxConcurrent));
  let active = 0;
  const waiters: Array<() => void> = [];

  return async function runLimited<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => { waiters.push(resolve); });
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

/**
 * Execute async task factories with at most `maxConcurrent` active at once,
 * preserving result array ordering regardless of completion order.
 * On the first rejection, stops scheduling new tasks and waits for all
 * already-started workers to settle before rethrowing the first error.
 */
export async function runWithConcurrencyLimit<T>(
  tasks: Array<() => Promise<T>>,
  maxConcurrent: number,
): Promise<T[]> {
  if (tasks.length === 0) return [];
  const limit = Math.max(1, Math.trunc(maxConcurrent));
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;

  async function worker(): Promise<void> {
    for (;;) {
      if (hasError) return;
      const idx = nextIndex++;
      if (idx >= tasks.length) return;
      try {
        results[idx] = await tasks[idx]();
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  if (hasError) throw firstError;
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
 * Run a single read-only SQL statement under a bounded deadline covering both
 * connection acquisition (`db.connect()`) and PostgreSQL `statement_timeout`.
 * If `db.connect()` resolves after the deadline expires, the late client is
 * immediately released so pool connections never leak.
 */
export async function runReadOnlyQueryWithTimeout(
  db: TimeoutQueryable,
  sql: string,
  values?: unknown[],
  timeoutMs: number = DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS,
): Promise<{ rows: any[]; rowCount?: number | null }> {
  const boundedMs = Math.max(100, Math.trunc(timeoutMs));
  if (typeof db.connect === 'function') {
    const deadlineAt = Date.now() + boundedMs;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connectPromise = db.connect();
    let client: {
      query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
      release: (err?: boolean | Error) => void;
    };
    try {
      client = await Promise.race([
        connectPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`Diagnostics connection acquisition timed out after ${boundedMs}ms`));
          }, boundedMs);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if (timedOut) {
        void connectPromise.then((lateClient) => {
          try { lateClient.release(); } catch { /* ignore */ }
        }, () => undefined);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }

    const runWithDeadline = <T>(startWork: () => Promise<T>, label: string): Promise<T> => {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        return Promise.reject(new Error(`Diagnostics ${label} exceeded deadline of ${boundedMs}ms`));
      }
      const work = startWork();
      work.catch(() => undefined);
      let stepTimer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        work,
        new Promise<never>((_, reject) => {
          stepTimer = setTimeout(() => {
            reject(new Error(`Diagnostics ${label} exceeded deadline of ${boundedMs}ms`));
          }, remainingMs);
          stepTimer.unref?.();
        }),
      ]).finally(() => {
        if (stepTimer) clearTimeout(stepTimer);
      });
    };

    const remainingBeforeSetup = deadlineAt - Date.now();
    if (remainingBeforeSetup <= 0) {
      client.release();
      throw new Error(`Diagnostics transaction exceeded deadline of ${boundedMs}ms`);
    }

    let broken = false;
    try {
      await runWithDeadline(() => client.query('BEGIN READ ONLY'), 'transaction begin');
      await runWithDeadline(
        () => {
          const statementBudgetMs = Math.max(1, deadlineAt - Date.now());
          return client.query(`SET LOCAL statement_timeout = '${statementBudgetMs}ms'`);
        },
        'statement_timeout setup',
      );
      const result = await runWithDeadline(
        () => (values === undefined ? client.query(sql) : client.query(sql, values)),
        'query execution',
      );
      await runWithDeadline(() => client.query('COMMIT'), 'transaction commit');
      return result;
    } catch (error) {
      if (Date.now() >= deadlineAt) {
        broken = true;
      } else {
        await runWithDeadline(() => client.query('ROLLBACK'), 'transaction rollback').catch(() => { broken = true; });
      }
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
