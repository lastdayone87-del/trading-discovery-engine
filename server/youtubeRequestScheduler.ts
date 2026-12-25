import { getYouTubeQuotaGroupForKey } from './youtubeKeyPool';
import { isProbeQuotaControlError } from './quotaKeyCapShadow';
import {
  currentOfficialYouTubeQuotaEntry,
  currentOfficialYouTubeQuotaOrigin,
  runWithExactOfficialYouTubeQuotaOrigin,
  type ResolvedQuotaOrigin,
} from './officialYouTubeQuotaFence';

export type YouTubeRequestPriority =
  | 'manual'
  | 'autonomous'
  | 'enrichment'
  | 'incident-recovery';

export interface YouTubeRequestSchedulerOptions {
  minIntervalMs: number;
  initialRateLimitBackoffMs: number;
  maxRateLimitBackoffMs: number;
  starvationMs?: number;
  runtimeRateLimitFloorMs?: number;
  maxAdaptiveIntervalMs?: number;
  maxRuntimeRateLimitRetries?: number;
  adaptiveRecoverySuccesses?: number;
  ratePressureWindowMs?: number;
  /**
   * When true, each independently rate-limited provider key runs concurrently
   * with inFlightPerKey = 1 and independent nextAllowedAtByKey pacing instead of
   * sharing one global serial queue.
   */
  perKeyConcurrency?: boolean;
  quotaGroupForProvider?: (providerKey: string) => string | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type YouTubeSchedulerKeyClaimResult =
  | { kind: 'claimed'; key: string }
  | { kind: 'busy'; retryAfterMs: number; allKeysBusy?: boolean }
  | { kind: 'cooling'; retryAfterMs: number; makeError?: () => Error }
  | { kind: 'none' };

export interface YouTubeSchedulerDispatchOptions {
  /**
   * Synchronously claim an eligible, non-in-flight provider key at dispatch
   * time. The scheduler guarantees inFlightPerKey = 1 and per-key minIntervalMs
   * pacing for every claimed key.
   */
  claimKey?: (isKeyAvailable: (key: string) => boolean, nowMs: number) => YouTubeSchedulerKeyClaimResult;
}

export function isYouTubeSchedulerPerKeyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.YOUTUBE_SCHEDULER_SERIAL_MODE ?? '').trim().toLowerCase() !== 'true';
}

const PRIORITY: Record<YouTubeRequestPriority, number> = {
  manual: 0,
  autonomous: 1,
  enrichment: 2,
  'incident-recovery': 3
};

interface QueuedRequest<T> {
  call: (claimedKey?: string) => Promise<T>;
  trace?: (stage: string) => void;
  priority: YouTubeRequestPriority;
  dispatch?: YouTubeSchedulerDispatchOptions;
  sequence: number;
  enqueuedAt: number;
  /** Provenance captured while enqueueing, restored exactly at dispatch. */
  quotaOrigin: ResolvedQuotaOrigin;
  quotaOriginEntry: string;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

interface RuntimeRateLimitObservation {
  at: number;
  providerFingerprint: string;
  quotaGroupFingerprint?: string;
}

const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * A dispatch that already holds a quota reservation must not be replayed by
 * the scheduler on a raw 429: every replay would reserve another full request
 * cost while the failed lease remains conservatively held until reset. Walk
 * the cause chain because executeProviderCall wraps the tagged provider error.
 */
function quotaReservationRetryBounded(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 4) return false;
  const candidate = error as { youtubeQuotaReservationRetryBounded?: unknown; cause?: unknown };
  return candidate.youtubeQuotaReservationRetryBounded === true
    || quotaReservationRetryBounded(candidate.cause, depth + 1);
}

/**
 * Probe allocation refusals are policy terminals, not provider rate limits.
 * executeProviderCall classifies the message ("quota") as RATE_LIMIT and wraps
 * the original error as cause, so the scheduler must inspect the chain before
 * pacing or retrying the shared queue.
 */
function probeQuotaControlInChain(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 4) return false;
  if (isProbeQuotaControlError(error)) return true;
  return probeQuotaControlInChain((error as { cause?: unknown }).cause, depth + 1);
}

function sharedRuntimeCoolingDelayMs(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as { code?: unknown; retryable?: unknown; retryAfterMs?: unknown };
  if (candidate.code !== 'YOUTUBE_PROVIDERS_COOLING_DOWN' || candidate.retryable !== true) return null;
  const retryAfterMs = Number(candidate.retryAfterMs);
  if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) return null;
  return retryAfterMs;
}

interface RuntimeRateLimitDetails {
  providerKey?: string;
  providerReasons: string[];
  status?: number;
}

function runtimeRateLimitDetails(error: unknown, depth = 0): RuntimeRateLimitDetails | null {
  if (!error || typeof error !== 'object' || depth > 4) return null;
  const candidate = error as {
    status?: unknown;
    quotaExceeded?: unknown;
    errorClass?: unknown;
    providerReasons?: unknown;
    providerKey?: unknown;
    cause?: unknown;
  };
  const reasons = Array.isArray(candidate.providerReasons)
    ? candidate.providerReasons.map(reason => String(reason))
    : [];
  const normalizedReasons = reasons.map(reason => reason.toLowerCase());
  const rateLimited = candidate.errorClass === 'RATE_LIMIT'
    || Number(candidate.status) === 429
    || normalizedReasons.some(reason => reason.includes('ratelimit'));
  const nested = runtimeRateLimitDetails(candidate.cause, depth + 1);
  if (rateLimited && candidate.quotaExceeded !== true) {
    return {
      providerKey: typeof candidate.providerKey === 'string' ? candidate.providerKey : nested?.providerKey,
      providerReasons: reasons.length ? reasons : (nested?.providerReasons ?? []),
      status: Number.isFinite(Number(candidate.status)) ? Number(candidate.status) : nested?.status
    };
  }
  return nested;
}

function stableFingerprint(value: string, prefix: 'ytp' | 'ytq'): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${prefix}-${hash.toString(16).padStart(8, '0')}`;
}

function providerFingerprint(providerKey: string | undefined): string {
  return providerKey ? stableFingerprint(providerKey, 'ytp') : 'unknown';
}

function sanitizeProviderReasons(reasons: string[]): string {
  if (!reasons.length) return 'unknown';
  return [...new Set(reasons.map(reason => reason.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48)).filter(Boolean))]
    .slice(0, 4)
    .join(',') || 'unknown';
}

export class YouTubeRequestScheduler {
  private readonly queue: QueuedRequest<unknown>[] = [];
  private processing = false;
  private sequence = 0;
  private nextStartAt = 0;
  private adaptiveIntervalMs = 0;
  private successfulCallsUnderPressure = 0;
  private lastDispatchAt: number | null = null;
  private lastSuccessfulCallAt: number | null = null;
  private readonly recentRuntimeRateLimits: RuntimeRateLimitObservation[] = [];
  private readonly inFlightKeys = new Set<string>();
  private readonly nextAllowedAtByKey = new Map<string, number>();
  private readonly lastDispatchAtByKey = new Map<string, number>();
  private runtimeCoolingUntilMs = 0;
  private wakeTimer: ReturnType<typeof setTimeout> | undefined;
  private wakeAtMs = 0;
  private wakePending = false;
  private wakeGeneration = 0;
  private readonly releaseWaiters: Array<() => void> = [];

  constructor(private readonly options: YouTubeRequestSchedulerOptions) {}

  run<T>(
    call: (claimedKey?: string) => Promise<T>,
    trace?: (stage: string) => void,
    priority: YouTubeRequestPriority = 'enrichment',
    dispatch?: YouTubeSchedulerDispatchOptions,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        call,
        trace,
        priority,
        dispatch,
        sequence: this.sequence++,
        enqueuedAt: (this.options.now ?? Date.now)(),
        // Capture here, not at drain time: the shared queue is drained by
        // whichever caller happens to be active, so an inherited PROBE context
        // could otherwise charge NORMAL work to the probe bucket (or vice
        // versa) across async boundaries.
        quotaOrigin: currentOfficialYouTubeQuotaOrigin(),
        quotaOriginEntry: currentOfficialYouTubeQuotaEntry() ?? 'youtubeRequestScheduler',
        resolve,
        reject,
      });
      if (this.options.perKeyConcurrency) {
        this.dispatchAvailable();
      } else {
        void this.processQueue();
      }
    });
  }

  getInFlightCount(): number { return this.inFlightKeys.size; }
  isKeyInFlight(key: string): boolean { return this.inFlightKeys.has(key); }
  getKeyNextAllowedAt(key: string): number { return this.nextAllowedAtByKey.get(key) ?? 0; }

  isRateLimited(): boolean { return false; }
  getCooldownUntil(): number | null { return null; }

  getRatePressureSnapshot(): {
    adaptiveIntervalMs: number;
    recent429s: number;
    affectedProviders: number;
    affectedQuotaGroups: number;
    unattributedProviderObservations: number;
    lastSuccessfulCallAt: number | null;
    lastDispatchAt: number | null;
  } {
    const now = (this.options.now ?? Date.now)();
    this.trimRuntimeRateLimits(now);
    return {
      adaptiveIntervalMs: this.currentIntervalMs(),
      recent429s: this.recentRuntimeRateLimits.length,
      affectedProviders: new Set(this.recentRuntimeRateLimits.map(item => item.providerFingerprint)).size,
      affectedQuotaGroups: new Set(this.recentRuntimeRateLimits.map(item => item.quotaGroupFingerprint).filter((value): value is string => Boolean(value))).size,
      unattributedProviderObservations: this.recentRuntimeRateLimits.filter(item => !item.quotaGroupFingerprint).length,
      lastSuccessfulCallAt: this.lastSuccessfulCallAt,
      lastDispatchAt: this.lastDispatchAt
    };
  }

  private baseIntervalMs(): number { return Math.max(0, this.options.minIntervalMs); }
  private currentIntervalMs(): number { return Math.max(this.baseIntervalMs(), this.adaptiveIntervalMs); }
  private pressureWindowMs(): number { return Math.max(1_000, this.options.ratePressureWindowMs ?? 60_000); }
  private runtimeRetryLimit(): number { return Math.max(0, Math.floor(this.options.maxRuntimeRateLimitRetries ?? 0)); }
  private sharedCoolingAbsorbLimitMs(): number {
    return Math.max(1_000, this.options.runtimeRateLimitFloorMs ?? 1_000, this.options.initialRateLimitBackoffMs);
  }

  private trimRuntimeRateLimits(now: number): void {
    const cutoff = now - this.pressureWindowMs();
    while (this.recentRuntimeRateLimits.length && this.recentRuntimeRateLimits[0].at < cutoff) this.recentRuntimeRateLimits.shift();
  }

  private noteRuntimeRateLimit(details: RuntimeRateLimitDetails, actualSpacingMs: number | null, priority: YouTubeRequestPriority, trace?: (stage: string) => void): void {
    // A first raw provider 429 is not proof of shared runtime pressure. Keep the
    // diagnostic observation, but do not raise global adaptive spacing here.
    // Provider cooldown/reselection decides whether a distinct provider can
    // serve the same logical request; only confirmed all-provider cooling uses
    // the bounded sharedRuntimeCoolingDelayMs path below.
    const now = (this.options.now ?? Date.now)();
    const fingerprint = providerFingerprint(details.providerKey);
    const quotaGroup = details.providerKey
      ? (this.options.quotaGroupForProvider ?? getYouTubeQuotaGroupForKey)(details.providerKey)
      : undefined;
    const quotaGroupFingerprint = quotaGroup ? stableFingerprint(quotaGroup, 'ytq') : undefined;
    this.recentRuntimeRateLimits.push({ at: now, providerFingerprint: fingerprint, quotaGroupFingerprint });
    this.trimRuntimeRateLimits(now);
    const snapshot = this.getRatePressureSnapshot();
    trace?.(
      `runtime-rate-pressure-diagnostic status=${details.status ?? 429} quota=false provider=${fingerprint}`
      + ` quota-group=${quotaGroupFingerprint ?? 'unconfigured'}`
      + ` reasons=${sanitizeProviderReasons(details.providerReasons)}`
      + ` actual-spacing-ms=${actualSpacingMs ?? 'first'}`
      + ` target-spacing-ms=${this.currentIntervalMs()}`
      + ` recent-429s-${Math.round(this.pressureWindowMs() / 1000)}s=${snapshot.recent429s}`
      + ` affected-providers=${snapshot.affectedProviders}`
      + ` affected-quota-groups=${snapshot.affectedQuotaGroups}`
      + ` unattributed-provider-observations=${snapshot.unattributedProviderObservations}`
      + ` priority=${priority}`
    );
  }

  private noteSuccessfulCall(trace?: (stage: string) => void): void {
    const now = (this.options.now ?? Date.now)();
    this.lastSuccessfulCallAt = now;
    const base = this.baseIntervalMs();
    if (this.adaptiveIntervalMs <= base) {
      this.adaptiveIntervalMs = 0;
      this.successfulCallsUnderPressure = 0;
      return;
    }
    this.successfulCallsUnderPressure += 1;
    const requiredSuccesses = Math.max(1, Math.floor(this.options.adaptiveRecoverySuccesses ?? 4));
    if (this.successfulCallsUnderPressure < requiredSuccesses) return;
    this.successfulCallsUnderPressure = 0;
    const reduced = Math.floor(this.adaptiveIntervalMs / 2);
    this.adaptiveIntervalMs = reduced <= base ? 0 : Math.max(base, reduced);
    trace?.(`adaptive-rate-recovery ${this.currentIntervalMs()}ms`);
  }

  private takeNextRequest(): QueuedRequest<unknown> | undefined {
    if (!this.queue.length) return undefined;
    const now = (this.options.now ?? Date.now)();
    const starvationMs = Math.max(0, this.options.starvationMs ?? 2_000);
    const manual = this.queue.filter(request => request.priority === 'manual').sort((left, right) => left.sequence - right.sequence)[0];
    if (manual) { this.queue.splice(this.queue.indexOf(manual), 1); return manual; }
    const starved = this.queue.filter(request => now - request.enqueuedAt >= starvationMs).sort((left, right) => left.sequence - right.sequence)[0];
    if (starved) { this.queue.splice(this.queue.indexOf(starved), 1); return starved; }
    const prioritized = [...this.queue].sort((left, right) => PRIORITY[left.priority] - PRIORITY[right.priority] || left.sequence - right.sequence)[0];
    this.queue.splice(this.queue.indexOf(prioritized), 1);
    return prioritized;
  }

  private async wait(ms: number): Promise<void> {
    if (ms <= 0) return;
    await (this.options.sleep ?? sleepFor)(ms);
  }

  private async runSelectedRequest(request: QueuedRequest<unknown>): Promise<void> {
    let runtimeRateLimitRetries = 0;
    for (;;) {
      request.trace?.('before scheduled-call at server/youtubeRequestScheduler.ts:166');
      const dispatchAt = (this.options.now ?? Date.now)();
      const actualSpacingMs = this.lastDispatchAt === null ? null : Math.max(0, dispatchAt - this.lastDispatchAt);
      this.lastDispatchAt = dispatchAt;
      try {
        const value = await runWithExactOfficialYouTubeQuotaOrigin(
          request.quotaOrigin,
          request.quotaOriginEntry,
          () => request.call(),
        );
        this.noteSuccessfulCall(request.trace);
        request.trace?.('after scheduled-call at server/youtubeRequestScheduler.ts:166');
        request.resolve(value);
        return;
      } catch (error) {
        if (probeQuotaControlInChain(error)) {
          request.trace?.('probe-quota-control-no-retry');
          request.reject(error);
          return;
        }
        const coolingDelayMs = sharedRuntimeCoolingDelayMs(error);
        if (coolingDelayMs !== null) {
          // Only absorb the short corroborated shared-runtime pause. If every
          // distinct provider is now under its longer provider-local quarantine,
          // surface that state immediately to the durable job instead of sleeping
          // the scheduler for tens of seconds or minutes.
          if (coolingDelayMs > this.sharedCoolingAbsorbLimitMs()) {
            request.trace?.(`provider-cooling-surfaced ${coolingDelayMs}ms`);
            request.reject(error);
            return;
          }
          const now = (this.options.now ?? Date.now)();
          const pacingDelayMs = Math.max(0, this.nextStartAt - now);
          const waitMs = Math.max(coolingDelayMs, pacingDelayMs);
          request.trace?.(`shared-runtime-cooling-wait ${waitMs}ms`);
          await this.wait(waitMs);
          this.nextStartAt = (this.options.now ?? Date.now)() + this.currentIntervalMs();
          request.trace?.('shared-runtime-cooling-retry');
          continue;
        }

        const details = runtimeRateLimitDetails(error);
        if (!details) {
          request.reject(error);
          return;
        }

        this.noteRuntimeRateLimit(details, actualSpacingMs, request.priority, request.trace);
        if (quotaReservationRetryBounded(error)) {
          request.trace?.('quota-reserved-runtime-rate-limit-no-retry');
          request.reject(error);
          return;
        }
        const maxRetries = this.runtimeRetryLimit();
        if (runtimeRateLimitRetries >= maxRetries) {
          if (error && typeof error === 'object') Object.assign(error, { code: 'YOUTUBE_RUNTIME_RATE_PRESSURE', retryable: true });
          request.trace?.(`runtime-rate-limit-failover-exhausted ${runtimeRateLimitRetries}/${maxRetries}`);
          request.reject(error);
          return;
        }

        runtimeRateLimitRetries += 1;
        // Do not sleep or increase global pacing for a raw provider-local 429.
        // The retried closure re-runs dispatch selection, so a cooled provider
        // is skipped immediately in favor of a distinct eligible provider. If
        // a second provider corroborates the 429, the short shared pause is
        // absorbed above and the acquisition then continues to the next key.
        request.trace?.(`runtime-rate-limit-provider-failover ${runtimeRateLimitRetries}/${maxRetries}`);
      }
    }
  }

  private releaseKey(key: string | undefined): void {
    if (!key) return;
    if (this.inFlightKeys.delete(key)) {
      this.notifyKeyReleased();
    }
  }

  private notifyKeyReleased(): void {
    const waiters = this.releaseWaiters.splice(0);
    for (const resolve of waiters) resolve();
    if (this.queue.length && this.options.perKeyConcurrency) {
      if (this.wakeTimer) {
        clearTimeout(this.wakeTimer);
        this.wakeTimer = undefined;
      }
      this.wakeAtMs = 0;
      this.wakeGeneration += 1;
      this.wakePending = false;
      this.dispatchAvailable();
    }
  }

  private scheduleWake(delayMs: number): void {
    const boundedMs = Math.max(1, Math.ceil(delayMs));
    const now = (this.options.now ?? Date.now)();
    const targetAtMs = now + boundedMs;
    if (this.options.sleep) {
      if (this.wakePending && this.wakeAtMs > 0 && this.wakeAtMs <= targetAtMs) return;
      const gen = ++this.wakeGeneration;
      this.wakePending = true;
      this.wakeAtMs = targetAtMs;
      void this.wait(boundedMs).then(() => {
        if (this.wakeGeneration !== gen) return;
        this.wakePending = false;
        this.wakeAtMs = 0;
        this.dispatchAvailable();
      });
      return;
    }
    if (this.wakeTimer && this.wakeAtMs > 0 && this.wakeAtMs <= targetAtMs) return;
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
    }
    this.wakeAtMs = targetAtMs;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      this.wakeAtMs = 0;
      this.dispatchAvailable();
    }, boundedMs);
    this.wakeTimer.unref?.();
  }

  private waitForKeyReleaseOrDelay(delayMs: number): Promise<void> {
    const boundedMs = Math.max(1, Math.ceil(delayMs));
    return new Promise<void>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const idx = this.releaseWaiters.indexOf(done);
        if (idx >= 0) this.releaseWaiters.splice(idx, 1);
        resolve();
      };
      this.releaseWaiters.push(done);
      if (this.options.sleep) {
        void this.wait(boundedMs).then(done);
      } else {
        timer = setTimeout(done, boundedMs);
        timer.unref?.();
      }
    });
  }

  private tryClaimKey(request: QueuedRequest<unknown>, now: number): YouTubeSchedulerKeyClaimResult {
    const claimKey = request.dispatch?.claimKey;
    if (!claimKey) {
      const defaultKey = '__default__';
      const nextAllowedAt = this.nextAllowedAtByKey.get(defaultKey) ?? 0;
      if (!this.inFlightKeys.has(defaultKey) && now >= nextAllowedAt) {
        return { kind: 'claimed', key: defaultKey };
      }
      const remainingMs = nextAllowedAt - now;
      return {
        kind: 'busy',
        retryAfterMs: remainingMs > 0 ? remainingMs : Math.max(1, this.currentIntervalMs() || 1),
      };
    }
    return claimKey(
      key => !this.inFlightKeys.has(key) && now >= (this.nextAllowedAtByKey.get(key) ?? 0),
      now,
    );
  }

  private reserveKey(key: string, now: number): void {
    this.inFlightKeys.add(key);
    const nextAllowed = now + this.currentIntervalMs();
    const existing = this.nextAllowedAtByKey.get(key) ?? 0;
    this.nextAllowedAtByKey.set(key, Math.max(existing, nextAllowed));
  }

  private async claimKeyForRetry(request: QueuedRequest<unknown>): Promise<string | undefined> {
    for (;;) {
      const now = (this.options.now ?? Date.now)();
      const sharedWaitMs = this.runtimeCoolingUntilMs - now;
      if (sharedWaitMs > 0) {
        await this.wait(sharedWaitMs);
        continue;
      }
      const claim = this.tryClaimKey(request, now);
      if (claim.kind === 'claimed') {
        this.reserveKey(claim.key, now);
        return claim.key;
      }
      if (claim.kind === 'cooling') {
        if (claim.retryAfterMs > this.sharedCoolingAbsorbLimitMs()) {
          throw claim.makeError?.() ?? Object.assign(new Error('Every configured YouTube provider is cooling down'), {
            code: 'YOUTUBE_PROVIDERS_COOLING_DOWN',
            retryable: true,
            retryAfterMs: claim.retryAfterMs,
          });
        }
        this.runtimeCoolingUntilMs = Math.max(this.runtimeCoolingUntilMs, now + claim.retryAfterMs);
        await this.wait(claim.retryAfterMs);
        continue;
      }
      if (claim.kind === 'none') {
        return undefined;
      }
      await this.waitForKeyReleaseOrDelay(claim.retryAfterMs);
    }
  }

  private async runPerKeyRequest(request: QueuedRequest<unknown>, initialKey: string | undefined): Promise<void> {
    let currentKey = initialKey;
    let runtimeRateLimitRetries = 0;
    try {
      for (;;) {
        request.trace?.('before scheduled-call at server/youtubeRequestScheduler.ts:166');
        const dispatchAt = (this.options.now ?? Date.now)();
        const previousDispatchAt = currentKey
          ? (this.lastDispatchAtByKey.get(currentKey) ?? null)
          : this.lastDispatchAt;
        const actualSpacingMs = previousDispatchAt === null ? null : Math.max(0, dispatchAt - previousDispatchAt);
        this.lastDispatchAt = dispatchAt;
        if (currentKey) this.lastDispatchAtByKey.set(currentKey, dispatchAt);
        try {
          const value = await runWithExactOfficialYouTubeQuotaOrigin(
            request.quotaOrigin,
            request.quotaOriginEntry,
            () => request.call(currentKey),
          );
          this.noteSuccessfulCall(request.trace);
          request.trace?.('after scheduled-call at server/youtubeRequestScheduler.ts:166');
          request.resolve(value);
          return;
        } catch (error) {
          if (probeQuotaControlInChain(error)) {
            request.trace?.('probe-quota-control-no-retry');
            request.reject(error);
            return;
          }
          const coolingDelayMs = sharedRuntimeCoolingDelayMs(error);
          if (coolingDelayMs !== null) {
            if (coolingDelayMs > this.sharedCoolingAbsorbLimitMs()) {
              request.trace?.(`provider-cooling-surfaced ${coolingDelayMs}ms`);
              request.reject(error);
              return;
            }
            const now = (this.options.now ?? Date.now)();
            const sharedRemainingMs = Math.max(0, this.runtimeCoolingUntilMs - now);
            const waitMs = Math.max(coolingDelayMs, sharedRemainingMs);
            this.runtimeCoolingUntilMs = Math.max(this.runtimeCoolingUntilMs, now + waitMs);
            this.releaseKey(currentKey);
            currentKey = undefined;
            request.trace?.(`shared-runtime-cooling-wait ${waitMs}ms`);
            await this.wait(waitMs);
            request.trace?.('shared-runtime-cooling-retry');
            currentKey = await this.claimKeyForRetry(request);
            continue;
          }

          const details = runtimeRateLimitDetails(error);
          if (!details) {
            request.reject(error);
            return;
          }

          this.noteRuntimeRateLimit(details, actualSpacingMs, request.priority, request.trace);
          if (quotaReservationRetryBounded(error)) {
            request.trace?.('quota-reserved-runtime-rate-limit-no-retry');
            request.reject(error);
            return;
          }
          const maxRetries = this.runtimeRetryLimit();
          if (runtimeRateLimitRetries >= maxRetries) {
            if (error && typeof error === 'object') Object.assign(error, { code: 'YOUTUBE_RUNTIME_RATE_PRESSURE', retryable: true });
            request.trace?.(`runtime-rate-limit-failover-exhausted ${runtimeRateLimitRetries}/${maxRetries}`);
            request.reject(error);
            return;
          }

          runtimeRateLimitRetries += 1;
          this.releaseKey(currentKey);
          currentKey = undefined;
          request.trace?.(`runtime-rate-limit-provider-failover ${runtimeRateLimitRetries}/${maxRetries}`);
          currentKey = await this.claimKeyForRetry(request);
        }
      }
    } catch (error) {
      request.reject(error);
    } finally {
      this.releaseKey(currentKey);
    }
  }

  private orderQueueForDispatch(now: number): QueuedRequest<unknown>[] {
    const starvationMs = Math.max(0, this.options.starvationMs ?? 2_000);
    const tier = (request: QueuedRequest<unknown>): number => {
      if (request.priority === 'manual') return 0;
      if (now - request.enqueuedAt >= starvationMs) return 1;
      return 2;
    };
    return [...this.queue].sort((left, right) => {
      const tierDiff = tier(left) - tier(right);
      if (tierDiff !== 0) return tierDiff;
      if (tier(left) === 2) {
        const priorityDiff = PRIORITY[left.priority] - PRIORITY[right.priority];
        if (priorityDiff !== 0) return priorityDiff;
      }
      return left.sequence - right.sequence;
    });
  }

  private dispatching = false;

  private dispatchAvailable(): void {
    if (this.dispatching || !this.queue.length) return;
    this.dispatching = true;
    try {
      for (;;) {
        if (!this.queue.length) break;
        const now = (this.options.now ?? Date.now)();
        const sharedWaitMs = this.runtimeCoolingUntilMs - now;
        if (sharedWaitMs > 0) {
          this.scheduleWake(sharedWaitMs);
          break;
        }

        const ordered = this.orderQueueForDispatch(now);
        this.queue.length = 0;
        const remaining: QueuedRequest<unknown>[] = [];
        let earliestRetryMs = Number.POSITIVE_INFINITY;
        let poolSaturated = false;
        let nextIndex = 0;

        try {
          for (; nextIndex < ordered.length; nextIndex += 1) {
            const request = ordered[nextIndex];
            if (poolSaturated) {
              remaining.push(request);
              continue;
            }
            let claim: YouTubeSchedulerKeyClaimResult;
            try {
              claim = this.tryClaimKey(request, now);
            } catch (error) {
              request.reject(error);
              continue;
            }
            if (claim.kind === 'claimed') {
              this.reserveKey(claim.key, now);
              try { request.trace?.('scheduler-tail-released'); } catch { /* trace must never block dispatch */ }
              void this.runPerKeyRequest(request, claim.key);
              continue;
            }
            if (claim.kind === 'cooling') {
              if (claim.retryAfterMs > this.sharedCoolingAbsorbLimitMs()) {
                try { request.trace?.(`provider-cooling-surfaced ${claim.retryAfterMs}ms`); } catch { /* trace must never block dispatch */ }
                let coolingError: unknown;
                try {
                  coolingError = claim.makeError?.() ?? Object.assign(new Error('Every configured YouTube provider is cooling down'), {
                    code: 'YOUTUBE_PROVIDERS_COOLING_DOWN',
                    retryable: true,
                    retryAfterMs: claim.retryAfterMs,
                  });
                } catch (err) {
                  coolingError = err;
                }
                request.reject(coolingError);
                continue;
              }
              const waitMs = Math.max(1, claim.retryAfterMs);
              this.runtimeCoolingUntilMs = Math.max(this.runtimeCoolingUntilMs, now + waitMs);
              earliestRetryMs = Math.min(earliestRetryMs, waitMs);
              remaining.push(request);
              poolSaturated = true;
              continue;
            }
            if (claim.kind === 'none') {
              try { request.trace?.('scheduler-tail-released'); } catch { /* trace must never block dispatch */ }
              void this.runPerKeyRequest(request, undefined);
              continue;
            }
            remaining.push(request);
            if (Number.isFinite(claim.retryAfterMs)) {
              earliestRetryMs = Math.min(earliestRetryMs, Math.max(1, claim.retryAfterMs));
            }
            if (claim.allKeysBusy) {
              poolSaturated = true;
            }
          }
        } finally {
          const unvisited = nextIndex < ordered.length ? ordered.slice(nextIndex) : [];
          if (remaining.length || unvisited.length) {
            this.queue.unshift(...remaining, ...unvisited);
          }
        }

        const nestedAdded = this.queue.length > remaining.length;
        if (poolSaturated || !nestedAdded) {
          if (remaining.length && Number.isFinite(earliestRetryMs)) {
            this.scheduleWake(earliestRetryMs);
          }
          break;
        }
      }
    } finally {
      this.dispatching = false;
    }
  }

  private async processQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length) {
        const now = (this.options.now ?? Date.now)();
        const waitMs = Math.max(0, this.nextStartAt - now);
        let request: QueuedRequest<unknown> | undefined;
        if (waitMs > 0) { await this.wait(waitMs); request = this.takeNextRequest(); }
        else request = this.takeNextRequest();
        if (!request) break;
        request.trace?.('scheduler-tail-released');
        this.nextStartAt = (this.options.now ?? Date.now)() + this.currentIntervalMs();
        await this.runSelectedRequest(request);
      }
    } finally {
      this.processing = false;
      if (this.queue.length) void this.processQueue();
    }
  }
}

const nonNegativeNumber = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export const youtubeRequestScheduler = new YouTubeRequestScheduler({
  minIntervalMs: nonNegativeNumber(process.env.YOUTUBE_MIN_REQUEST_INTERVAL_MS, 250),
  initialRateLimitBackoffMs: nonNegativeNumber(process.env.YOUTUBE_RATE_LIMIT_BACKOFF_MS, 5_000),
  maxRateLimitBackoffMs: nonNegativeNumber(process.env.YOUTUBE_RATE_LIMIT_MAX_BACKOFF_MS, 5 * 60_000),
  runtimeRateLimitFloorMs: nonNegativeNumber(process.env.YOUTUBE_RUNTIME_RATE_LIMIT_FLOOR_MS, 1_000),
  maxAdaptiveIntervalMs: nonNegativeNumber(process.env.YOUTUBE_MAX_ADAPTIVE_REQUEST_INTERVAL_MS, 30_000),
  maxRuntimeRateLimitRetries: nonNegativeNumber(process.env.YOUTUBE_RUNTIME_RATE_LIMIT_RETRIES, 30),
  adaptiveRecoverySuccesses: nonNegativeNumber(process.env.YOUTUBE_ADAPTIVE_RECOVERY_SUCCESSES, 4),
  ratePressureWindowMs: nonNegativeNumber(process.env.YOUTUBE_RATE_PRESSURE_WINDOW_MS, 60_000),
  starvationMs: nonNegativeNumber(process.env.YOUTUBE_SCHEDULER_STARVATION_MS, 2_000),
  perKeyConcurrency: isYouTubeSchedulerPerKeyEnabled(),
});