/**
 * Public YouTube channel About retrieval (no Data API keys).
 * Shared by Gate 1 country validation fallback and channel inspection.
 */
import { decodeEmbeddedMarkup, detachPageSlice, extractEmbeddedUrls } from './crawlerExtraction';
import { readBoundedResponseText } from './crawlResponseBounds';
import { isPageAssetInfrastructureUrl } from './communitySurfacePolicy';
import { parseSubscriberCountNumber, sanitizeSubscriberCountText } from './lowAudienceGate';

/** Local unions avoid coupling this helper to the full app types module. */
export type PublicAboutCountryStatus = 'CONFIRMED' | 'LIKELY' | 'UNCERTAIN' | 'REJECTED';
export type PublicAboutMetadataStatus =
  | 'NOT_REQUESTED'
  | 'AVAILABLE_DECLARED'
  | 'AVAILABLE_NOT_DECLARED'
  | 'UNAVAILABLE';

export interface PublicYouTubeChannelAbout {
  bio?: string;
  channelLinks?: string[];
  thumbnailUrl?: string;
  /** Public subscriber text (e.g. "5 subscribers"), validated as a count. */
  subscriberCountText?: string;
  rawHtml?: string;
  fetchLog?: string;
  /** True when the source page exceeded the bounded-response cap. */
  truncated?: boolean;
  /**
   * External links may be missing because the About surface (the only
   * carrier of channelExternalLinkViewModel links) was unavailable or a
   * page was truncated. Callers must not treat zero links as authoritative
   * empty evidence while this is set.
   */
  externalLinksIncomplete?: boolean;
  /** True when the independent root fetch was skipped because deadlineAt elapsed. */
  rootSkippedByDeadline?: boolean;
  /**
   * True ONLY when every required distinct surface (/about and root, unless
   * identical URL) was conclusively acquired or definitively absent (404/410),
   * untruncated, and not deadline-skipped. Callers must require this positive
   * signal before persisting About evidence as authoritative.
   */
  aboutSurfaceComplete?: boolean;
  /** Both surfaces definitively absent (HTTP 404/410): authoritative empty. */
  aboutDefinitiveNotFound?: boolean;
}

export type PublicAboutCallerClass = 'retry' | 'admission' | 'enrichment' | 'search' | 'other';

export interface PublicAboutTimingSample {
  callerClass: PublicAboutCallerClass;
  pacerWaitMs: number;
  fetchMs: number;
  status: PublicAboutAcquisitionStatus;
}

export interface PublicAboutRequestOptions {
  deadlineAt?: number;
  callerClass?: PublicAboutCallerClass;
  onTiming?: (sample: PublicAboutTimingSample) => void;
}

interface PacerClassCounters {
  requestsGranted: number;
  requestsCompleted: number;
  requestsDeadlineRejected: number;
  waitMsTotal: number;
  waitMsMax: number;
  fetchMsTotal: number;
  rateLimitedCount: number;
  cooldownBlockedCount: number;
  consentBlockedCount: number;
  waitSamplesMs: number[];
}

export interface PublicAboutPacerTelemetrySnapshot {
  event: 'youtube_about_pacer_telemetry';
  windowMs: number;
  minIntervalMs: number;
  unusedSlotsApprox: number;
  byCallerClass: Record<PublicAboutCallerClass, {
    requestsGranted: number;
    requestsCompleted: number;
    requestsDeadlineRejected: number;
    waitMsAvg: number;
    waitMsP50: number;
    waitMsP90: number;
    waitMsMax: number;
    fetchMsAvg: number;
    rateLimitedCount: number;
    cooldownBlockedCount: number;
    consentBlockedCount: number;
  }>;
}

const MAX_PACER_WAIT_SAMPLES = 200;
const PACER_EMIT_INTERVAL_MS = 60_000;
const PACER_CALLER_CLASSES: readonly PublicAboutCallerClass[] = ['retry', 'admission', 'enrichment', 'search', 'other'];

function emptyClassCounters(): PacerClassCounters {
  return {
    requestsGranted: 0,
    requestsCompleted: 0,
    requestsDeadlineRejected: 0,
    waitMsTotal: 0,
    waitMsMax: 0,
    fetchMsTotal: 0,
    rateLimitedCount: 0,
    cooldownBlockedCount: 0,
    consentBlockedCount: 0,
    waitSamplesMs: [],
  };
}

function createPacerTelemetryState(nowMs: number = Date.now()) {
  return {
    windowStartedAtMs: nowMs,
    lastEmittedAtMs: nowMs,
    unusedSlotMsTotal: 0,
    byClass: {
      retry: emptyClassCounters(),
      admission: emptyClassCounters(),
      enrichment: emptyClassCounters(),
      search: emptyClassCounters(),
      other: emptyClassCounters(),
    } as Record<PublicAboutCallerClass, PacerClassCounters>,
  };
}

let publicAboutCooldownUntilMs = 0;
let nextPublicAboutRequestAtMs = 0;
let pacerTelemetry = createPacerTelemetryState();
const PUBLIC_ABOUT_MIN_INTERVAL_MS = 1_000;
const PUBLIC_ABOUT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const PUBLIC_ABOUT_CONSENT_COOLDOWN_MS = 5 * 60_000;

let pacerEmitTimer: ReturnType<typeof setTimeout> | null = null;

function clearPacerEmitTimer(): void {
  if (pacerEmitTimer) {
    clearTimeout(pacerEmitTimer);
    pacerEmitTimer = null;
  }
}

function scheduleNextPacerEmit(): void {
  clearPacerEmitTimer();
  pacerEmitTimer = setTimeout(() => {
    pacerEmitTimer = null;
    maybeEmitPublicAboutPacerTelemetry(Date.now(), PACER_EMIT_INTERVAL_MS, true);
  }, PACER_EMIT_INTERVAL_MS);
  if (typeof pacerEmitTimer.unref === 'function') pacerEmitTimer.unref();
}

function ensurePacerEmitTimer(): void {
  if (pacerEmitTimer) return;
  scheduleNextPacerEmit();
}

type PacerPriorityLane = 'high' | 'normal';

interface PacerWaiter {
  lane: PacerPriorityLane;
  callerClass: PublicAboutCallerClass;
  enqueuedAtMs: number;
  deadlineAt?: number;
  settled: boolean;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  resolve: (value: { allowed: boolean; waitMs: number }) => void;
}

const PACER_HIGH_PRIORITY_CLASSES = new Set<PublicAboutCallerClass>(['admission', 'search']);
const PACER_MAX_CONSECUTIVE_HIGH = 4;

const pacerHighQueue: PacerWaiter[] = [];
const pacerNormalQueue: PacerWaiter[] = [];
let pacerSlotTimer: ReturnType<typeof setTimeout> | null = null;
let pacerConsecutiveHighGrants = 0;

function pacerLaneForCaller(callerClass: PublicAboutCallerClass): PacerPriorityLane {
  return PACER_HIGH_PRIORITY_CLASSES.has(callerClass) ? 'high' : 'normal';
}

function clearPacerQueues(): void {
  if (pacerSlotTimer) {
    clearTimeout(pacerSlotTimer);
    pacerSlotTimer = null;
  }
  for (const queue of [pacerHighQueue, pacerNormalQueue]) {
    while (queue.length > 0) {
      const waiter = queue.shift()!;
      if (waiter.deadlineTimer) clearTimeout(waiter.deadlineTimer);
      if (!waiter.settled) {
        waiter.settled = true;
        waiter.resolve({ allowed: false, waitMs: 0 });
      }
    }
  }
  pacerConsecutiveHighGrants = 0;
}

function cancelPacerSlotTimerIfIdle(): void {
  if (pacerHighQueue.length === 0 && pacerNormalQueue.length === 0 && pacerSlotTimer) {
    clearTimeout(pacerSlotTimer);
    pacerSlotTimer = null;
  }
}

function purgeExpiredPacerWaiters(nowMs: number): void {
  for (const queue of [pacerHighQueue, pacerNormalQueue]) {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const w = queue[i];
      if (w.settled || (typeof w.deadlineAt === 'number' && Number.isFinite(w.deadlineAt) && nowMs >= w.deadlineAt)) {
        queue.splice(i, 1);
        if (w.deadlineTimer) clearTimeout(w.deadlineTimer);
        if (!w.settled) {
          w.settled = true;
          recordPacerDeadlineRejected(w.callerClass, nowMs);
          w.resolve({ allowed: false, waitMs: Math.max(0, nowMs - w.enqueuedAtMs) });
        }
      }
    }
  }
  cancelPacerSlotTimerIfIdle();
}

function estimateEarliestPacerStartMs(nowMs: number, targetLane: PacerPriorityLane): number {
  const highDeadlines = pacerHighQueue.map(w => w.deadlineAt);
  const normalDeadlines = pacerNormalQueue.map(w => w.deadlineAt);
  let highIdx = 0;
  let normalIdx = 0;
  let slotMs = Math.max(nowMs, nextPublicAboutRequestAtMs);
  let consecutiveHigh = pacerConsecutiveHighGrants;
  const skipExpired = (arr: Array<number | undefined>, idx: number): number => {
    while (idx < arr.length) {
      const d = arr[idx];
      if (typeof d === 'number' && Number.isFinite(d) && slotMs >= d) idx += 1;
      else break;
    }
    return idx;
  };
  while (true) {
    highIdx = skipExpired(highDeadlines, highIdx);
    normalIdx = skipExpired(normalDeadlines, normalIdx);
    const hasHighAhead = highIdx < highDeadlines.length;
    const hasNormalAhead = normalIdx < normalDeadlines.length;
    const hasHigh = hasHighAhead || targetLane === 'high';
    const hasNormal = hasNormalAhead || targetLane === 'normal';
    const pickHigh = hasHigh && (!hasNormal || consecutiveHigh < PACER_MAX_CONSECUTIVE_HIGH);
    if (pickHigh) {
      if (!hasHighAhead && targetLane === 'high') return slotMs;
      highIdx += 1;
      consecutiveHigh += 1;
    } else {
      if (!hasNormalAhead && targetLane === 'normal') return slotMs;
      normalIdx += 1;
      consecutiveHigh = 0;
    }
    slotMs += PUBLIC_ABOUT_MIN_INTERVAL_MS;
  }
}

function pickNextPacerWaiter(): PacerWaiter | undefined {
  const hasHigh = pacerHighQueue.length > 0;
  const hasNormal = pacerNormalQueue.length > 0;
  if (!hasHigh && !hasNormal) return undefined;
  if (hasHigh && (!hasNormal || pacerConsecutiveHighGrants < PACER_MAX_CONSECUTIVE_HIGH)) {
    pacerConsecutiveHighGrants += 1;
    return pacerHighQueue.shift();
  }
  pacerConsecutiveHighGrants = 0;
  return pacerNormalQueue.shift();
}

function schedulePacerSlotTimer(): void {
  if (pacerSlotTimer) return;
  if (pacerHighQueue.length === 0 && pacerNormalQueue.length === 0) return;
  const delayMs = Math.max(0, nextPublicAboutRequestAtMs - Date.now());
  pacerSlotTimer = setTimeout(() => {
    pacerSlotTimer = null;
    const now = Date.now();
    purgeExpiredPacerWaiters(now);
    const next = pickNextPacerWaiter();
    if (!next) return;
    if (next.deadlineTimer) clearTimeout(next.deadlineTimer);
    next.settled = true;
    flushUnusedSlotMs(now);
    // Strict global 1 req/s spacing regardless of lane priority.
    nextPublicAboutRequestAtMs = now + PUBLIC_ABOUT_MIN_INTERVAL_MS;
    next.resolve({ allowed: true, waitMs: Math.max(0, now - next.enqueuedAtMs) });
    schedulePacerSlotTimer();
  }, delayMs);
}

export function resetPublicAboutPacingForTests(): void {
  clearPacerEmitTimer();
  clearPacerQueues();
  publicAboutCooldownUntilMs = 0;
  nextPublicAboutRequestAtMs = 0;
  pacerTelemetry = createPacerTelemetryState();
}

export function hasActivePacerSlotTimerForTests(): boolean {
  return pacerSlotTimer !== null;
}

export function publicAboutCooldownRemainingMs(now: number = Date.now()): number {
  return Math.max(0, publicAboutCooldownUntilMs - now);
}

function pacerPercentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx]);
}

export function publicAboutPacerTelemetrySnapshot(nowMs: number = Date.now()): PublicAboutPacerTelemetrySnapshot {
  const byCallerClass = {} as PublicAboutPacerTelemetrySnapshot['byCallerClass'];
  for (const cls of PACER_CALLER_CLASSES) {
    const c = pacerTelemetry.byClass[cls];
    const sorted = [...c.waitSamplesMs].sort((a, b) => a - b);
    byCallerClass[cls] = {
      requestsGranted: c.requestsGranted,
      requestsCompleted: c.requestsCompleted,
      requestsDeadlineRejected: c.requestsDeadlineRejected,
      waitMsAvg: c.requestsGranted > 0 ? Math.round(c.waitMsTotal / c.requestsGranted) : 0,
      waitMsP50: pacerPercentile(sorted, 0.5),
      waitMsP90: pacerPercentile(sorted, 0.9),
      waitMsMax: Math.round(c.waitMsMax),
      fetchMsAvg: c.requestsCompleted > 0 ? Math.round(c.fetchMsTotal / c.requestsCompleted) : 0,
      rateLimitedCount: c.rateLimitedCount,
      cooldownBlockedCount: c.cooldownBlockedCount,
      consentBlockedCount: c.consentBlockedCount,
    };
  }
  return {
    event: 'youtube_about_pacer_telemetry',
    windowMs: Math.max(0, nowMs - pacerTelemetry.windowStartedAtMs),
    minIntervalMs: PUBLIC_ABOUT_MIN_INTERVAL_MS,
    unusedSlotsApprox: Math.floor(pacerTelemetry.unusedSlotMsTotal / PUBLIC_ABOUT_MIN_INTERVAL_MS),
    byCallerClass,
  };
}

export function maybeEmitPublicAboutPacerTelemetry(
  nowMs: number = Date.now(),
  emitIntervalMs: number = PACER_EMIT_INTERVAL_MS,
  emitWhenIdle: boolean = false,
): PublicAboutPacerTelemetrySnapshot | null {
  if (nowMs - pacerTelemetry.lastEmittedAtMs < emitIntervalMs) return null;
  const hasActivity = PACER_CALLER_CLASSES.some(
    cls => pacerTelemetry.byClass[cls].requestsGranted > 0
      || pacerTelemetry.byClass[cls].requestsDeadlineRejected > 0
      || pacerTelemetry.byClass[cls].cooldownBlockedCount > 0,
  );
  if (!hasActivity && !emitWhenIdle) {
    pacerTelemetry.lastEmittedAtMs = nowMs;
    return null;
  }
  flushUnusedSlotMs(nowMs);
  const snapshot = publicAboutPacerTelemetrySnapshot(nowMs);
  pacerTelemetry = createPacerTelemetryState(nowMs);
  scheduleNextPacerEmit();
  try {
    console.log(JSON.stringify(snapshot));
  } catch {
    // Telemetry must never interrupt fetch execution.
  }
  return snapshot;
}

function flushUnusedSlotMs(nowMs: number): void {
  if (nextPublicAboutRequestAtMs <= 0) return;
  const idleFloor = Math.max(nextPublicAboutRequestAtMs, pacerTelemetry.windowStartedAtMs);
  if (nowMs > idleFloor) {
    pacerTelemetry.unusedSlotMsTotal += nowMs - idleFloor;
  }
}

function recordPacerOutcome(
  callerClass: PublicAboutCallerClass,
  pacerWaitMs: number,
  fetchMs: number,
  status: PublicAboutAcquisitionStatus,
  nowMs: number,
  options?: { granted?: boolean; didFetch?: boolean; cooldownBlocked?: boolean },
): void {
  ensurePacerEmitTimer();
  // Record grant + wait + completion atomically on the active window bucket so
  // window rotations mid-fetch never split or drop an in-flight request.
  const bucket = pacerTelemetry.byClass[callerClass];
  if (options?.granted) {
    bucket.requestsGranted += 1;
    const wait = Math.max(0, pacerWaitMs);
    bucket.waitMsTotal += wait;
    if (wait > bucket.waitMsMax) bucket.waitMsMax = wait;
    if (bucket.waitSamplesMs.length >= MAX_PACER_WAIT_SAMPLES) bucket.waitSamplesMs.shift();
    bucket.waitSamplesMs.push(wait);
  }
  if (options?.didFetch) {
    bucket.requestsCompleted += 1;
    bucket.fetchMsTotal += Math.max(0, fetchMs);
  }
  if (options?.cooldownBlocked) bucket.cooldownBlockedCount += 1;
  else if (status === 'RATE_LIMITED') bucket.rateLimitedCount += 1;
  if (status === 'CONSENT_BLOCKED') bucket.consentBlockedCount += 1;
  maybeEmitPublicAboutPacerTelemetry(nowMs);
}

function recordPacerDeadlineRejected(callerClass: PublicAboutCallerClass, nowMs: number = Date.now()): void {
  ensurePacerEmitTimer();
  pacerTelemetry.byClass[callerClass].requestsDeadlineRejected += 1;
  maybeEmitPublicAboutPacerTelemetry(nowMs);
}

async function pacePublicAboutRequest(
  deadlineAt?: number,
  callerClass: PublicAboutCallerClass = 'other',
): Promise<{ allowed: boolean; waitMs: number }> {
  const now = Date.now();
  purgeExpiredPacerWaiters(now);
  const hasDeadline = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt);
  const lane = pacerLaneForCaller(callerClass);
  const earliestStartMs = estimateEarliestPacerStartMs(now, lane);
  if (hasDeadline && earliestStartMs >= deadlineAt) {
    recordPacerDeadlineRejected(callerClass, now);
    return { allowed: false, waitMs: 0 };
  }
  if (
    !pacerSlotTimer
    && pacerHighQueue.length === 0
    && pacerNormalQueue.length === 0
    && now >= nextPublicAboutRequestAtMs
  ) {
    flushUnusedSlotMs(now);
    nextPublicAboutRequestAtMs = now + PUBLIC_ABOUT_MIN_INTERVAL_MS;
    if (lane === 'high') pacerConsecutiveHighGrants = Math.min(PACER_MAX_CONSECUTIVE_HIGH, pacerConsecutiveHighGrants + 1);
    else pacerConsecutiveHighGrants = 0;
    return { allowed: true, waitMs: 0 };
  }
  return new Promise<{ allowed: boolean; waitMs: number }>((resolve) => {
    const queue = lane === 'high' ? pacerHighQueue : pacerNormalQueue;
    const waiter: PacerWaiter = {
      lane,
      callerClass,
      enqueuedAtMs: now,
      deadlineAt: hasDeadline ? deadlineAt : undefined,
      settled: false,
      resolve,
    };
    if (hasDeadline) {
      const remainingMs = Math.max(1, deadlineAt - now);
      waiter.deadlineTimer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        cancelPacerSlotTimerIfIdle();
        recordPacerDeadlineRejected(callerClass, Date.now());
        resolve({ allowed: false, waitMs: Math.max(0, Date.now() - waiter.enqueuedAtMs) });
      }, remainingMs);
      if (typeof waiter.deadlineTimer.unref === 'function') waiter.deadlineTimer.unref();
    }
    queue.push(waiter);
    schedulePacerSlotTimer();
  });
}

/** Match inspection short-bio threshold: treat under 20 chars as insufficient About text. */
export const INSUFFICIENT_DESCRIPTION_MAX_LEN = 20;

export function isChannelDescriptionInsufficient(description: string | undefined | null): boolean {
  return (description || '').trim().length < INSUFFICIENT_DESCRIPTION_MAX_LEN;
}

/**
 * Whether Gate 1 should attempt a public channel-page About fetch.
 * Does not change country policy — only decides whether to gather more text evidence.
 */
export function shouldAttemptPublicAboutCountryFallback(input: {
  countryStatus: PublicAboutCountryStatus | string;
  countryMetadataStatus?: PublicAboutMetadataStatus | string | null;
  description?: string | null;
  publicAboutStatus?: string | null;
  publicAboutAttempts?: number | null;
  publicAboutAttempted?: boolean;
  maxAttempts?: number;
}): boolean {
  if (input.publicAboutAttempted === true) return false;
  const status = input.publicAboutStatus || 'NOT_ATTEMPTED';
  const attempts = Number(input.publicAboutAttempts || 0);
  const maxAttempts = input.maxAttempts ?? 2;

  // Explicit state machine check:
  // 1. If public About page was already successfully fetched or returned no bio (ATTEMPTED_SUCCEEDED / ATTEMPTED_EMPTY), do NOT re-fetch.
  if (status === 'ATTEMPTED_SUCCEEDED' || status === 'ATTEMPTED_EMPTY') return false;
  // 2. If public About page fetch failed and reached max attempts, do NOT re-fetch.
  if (status === 'ATTEMPTED_FAILED' && attempts >= maxAttempts) return false;

  // 3. Country attribution must be unresolved (UNCERTAIN).
  if (input.countryStatus !== 'UNCERTAIN') return false;

  // 4. Data API metadata must be UNAVAILABLE or AVAILABLE_NOT_DECLARED.
  if (input.countryMetadataStatus !== 'UNAVAILABLE' && input.countryMetadataStatus !== 'AVAILABLE_NOT_DECLARED') return false;

  // 5. Must still lack usable About text.
  return isChannelDescriptionInsufficient(input.description);
}

function extractExternalUrlsFromHtmlText(text: string): string[] {
  if (!text) return [];
  const clean = decodeEmbeddedMarkup(text);
  const matches = extractEmbeddedUrls(clean);
  const results: string[] = [];
  for (let m of matches) {
    m = m.replace(/[\.,\)\;\:\>\<"]+$/, '');
    const lowerM = m.toLowerCase();
    if (
      !lowerM.includes('youtube.com') &&
      !lowerM.includes('youtu.be') &&
      !lowerM.includes('google.com') &&
      !lowerM.includes('googleusercontent.com') &&
      !lowerM.includes('ggpht.com') &&
      !lowerM.includes('gstatic.com') &&
      !lowerM.includes('doubleclick.net') &&
      !lowerM.includes('googlesyndication.com') &&
      (lowerM.startsWith('http://') || lowerM.startsWith('https://'))
    ) {
      results.push(m);
    }
  }
  return Array.from(new Set(results));
}

/**
 * Soft-failing HTTP GET used for public YouTube pages.
 * Returns null on timeout, non-OK status, network error, or non-HTML body.
 */
export type PublicAboutAcquisitionStatus =
  | 'AVAILABLE'
  | 'AUTHORITATIVE_EMPTY'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'CONSENT_BLOCKED'
  | 'TEMPORARY_FAILURE'
  | 'INCOMPLETE_RESPONSE';

export interface PublicAboutPageFetch {
  status: Exclude<PublicAboutAcquisitionStatus, 'AVAILABLE' | 'AUTHORITATIVE_EMPTY'> | 'AVAILABLE';
  html?: string;
  finalUrl?: string;
  truncated?: boolean;
  httpStatus?: number;
  reason?: string;
}

/**
 * Detailed public-page fetch. Unlike the legacy wrapper this distinguishes an
 * authoritative 404 from a timeout, rate limit, consent wall, or truncated
 * response so callers can defer instead of declaring evidence exhausted.
 */
export async function fetchPublicYouTubePageDetailed(
  url: string,
  depth = 0,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
  deadlineAt?: number,
  options?: Pick<PublicAboutRequestOptions, 'callerClass' | 'onTiming'>,
): Promise<PublicAboutPageFetch> {
  const callerClass: PublicAboutCallerClass = options?.callerClass ?? 'other';
  const emitTiming = (
    pacerWaitMs: number,
    fetchMs: number,
    status: PublicAboutAcquisitionStatus,
    flags?: { granted?: boolean; didFetch?: boolean; cooldownBlocked?: boolean },
  ) => {
    recordPacerOutcome(callerClass, pacerWaitMs, fetchMs, status, Date.now(), {
      granted: flags?.granted ?? true,
      didFetch: flags?.didFetch ?? true,
      cooldownBlocked: flags?.cooldownBlocked ?? false,
    });
    try {
      options?.onTiming?.({ callerClass, pacerWaitMs, fetchMs, status });
    } catch {
      // Telemetry callbacks must never interrupt fetch execution.
    }
  };
  if (depth > 2) return { status: 'TEMPORARY_FAILURE', reason: 'REDIRECT_DEPTH' };
  const hasDeadline = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt);
  if (hasDeadline && Date.now() >= deadlineAt) {
    recordPacerDeadlineRejected(callerClass);
    return { status: 'TEMPORARY_FAILURE', reason: 'DEADLINE_EXCEEDED' };
  }
  const pace = await pacePublicAboutRequest(deadlineAt, callerClass);
  if (!pace.allowed) {
    return { status: 'TEMPORARY_FAILURE', reason: 'DEADLINE_EXCEEDED' };
  }
  const pacerWaitMs = pace.waitMs;
  // Check again after pacing: a companion request may have hit 429/consent
  // while this request was waiting, and legacy callers use this fetcher
  // directly without the outer admission cooldown guard.
  if (hasDeadline && Date.now() >= deadlineAt) {
    emitTiming(pacerWaitMs, 0, 'TEMPORARY_FAILURE', { granted: true, didFetch: false });
    return { status: 'TEMPORARY_FAILURE', reason: 'DEADLINE_EXCEEDED' };
  }
  const cooldownRemaining = publicAboutCooldownRemainingMs();
  if (cooldownRemaining > 0) {
    emitTiming(pacerWaitMs, 0, 'RATE_LIMITED', { granted: true, didFetch: false, cooldownBlocked: true });
    return { status: 'RATE_LIMITED', reason: `COOLDOWN_${cooldownRemaining}MS` };
  }
  const remainingMs = hasDeadline ? deadlineAt - Date.now() : timeoutMs;
  if (hasDeadline && remainingMs <= 0) {
    emitTiming(pacerWaitMs, 0, 'TEMPORARY_FAILURE', { granted: true, didFetch: false });
    return { status: 'TEMPORARY_FAILURE', reason: 'DEADLINE_EXCEEDED' };
  }
  const effectiveTimeoutMs = hasDeadline ? Math.max(1, Math.min(timeoutMs, remainingMs)) : Math.max(1_000, timeoutMs);
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  const fetchStartedAt = Date.now();
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      redirect: 'follow'
    });
    const fetchMs = Math.max(0, Date.now() - fetchStartedAt);
    if (!res.ok) {
      if (res.status === 404 || res.status === 410) {
        emitTiming(pacerWaitMs, fetchMs, 'NOT_FOUND');
        return { status: 'NOT_FOUND', httpStatus: res.status, reason: `HTTP_${res.status}` };
      }
      if (res.status === 429) {
        publicAboutCooldownUntilMs = Math.max(publicAboutCooldownUntilMs, Date.now() + PUBLIC_ABOUT_RATE_LIMIT_COOLDOWN_MS);
        emitTiming(pacerWaitMs, fetchMs, 'RATE_LIMITED');
        return { status: 'RATE_LIMITED', httpStatus: res.status, reason: 'HTTP_429' };
      }
      emitTiming(pacerWaitMs, fetchMs, 'TEMPORARY_FAILURE');
      return { status: 'TEMPORARY_FAILURE', httpStatus: res.status, reason: `HTTP_${res.status}` };
    }
    const contentType = res.headers.get('content-type') || '';
    if (
      !contentType.includes('text/html') &&
      !contentType.includes('json') &&
      !contentType.includes('plain')
    ) {
      emitTiming(pacerWaitMs, fetchMs, 'TEMPORARY_FAILURE');
      return { status: 'TEMPORARY_FAILURE', httpStatus: res.status, reason: 'NON_HTML_CONTENT' };
    }
    const bounded = await readBoundedResponseText(res);
    const totalFetchMs = Math.max(0, Date.now() - fetchStartedAt);
    const consentBlocked = /consent\.youtube\.com|Before you continue to YouTube|We use cookies and data/i.test(bounded.text.slice(0, 20_000));
    if (consentBlocked) {
      publicAboutCooldownUntilMs = Math.max(publicAboutCooldownUntilMs, Date.now() + PUBLIC_ABOUT_CONSENT_COOLDOWN_MS);
      emitTiming(pacerWaitMs, totalFetchMs, 'CONSENT_BLOCKED');
      return { status: 'CONSENT_BLOCKED', httpStatus: res.status, reason: 'CONSENT_WALL' };
    }
    if (!bounded.text.trim()) {
      emitTiming(pacerWaitMs, totalFetchMs, 'INCOMPLETE_RESPONSE');
      return { status: 'INCOMPLETE_RESPONSE', httpStatus: res.status, reason: 'EMPTY_BODY' };
    }
    emitTiming(pacerWaitMs, totalFetchMs, 'AVAILABLE');
    return {
      status: 'AVAILABLE',
      html: bounded.text,
      finalUrl: res.url,
      truncated: bounded.truncated,
      httpStatus: res.status,
    };
  } catch (error) {
    const totalFetchMs = Math.max(0, Date.now() - fetchStartedAt);
    emitTiming(pacerWaitMs, totalFetchMs, 'TEMPORARY_FAILURE');
    const message = String((error as Error)?.message || error || '');
    if (/abort|timeout|timed out/i.test(message)) {
      return { status: 'TEMPORARY_FAILURE', reason: 'TIMEOUT' };
    }
    return { status: 'TEMPORARY_FAILURE', reason: 'NETWORK_FAILURE' };
  } finally {
    clearTimeout(id);
  }
}

export async function fetchPublicYouTubePage(
  url: string,
  depth = 0,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000
): Promise<{ html: string; finalUrl: string; truncated: boolean } | null> {
  const fetched = await fetchPublicYouTubePageDetailed(url, depth, fetchImpl, timeoutMs);
  if (fetched.status !== 'AVAILABLE' || !fetched.html) return null;
  return { html: fetched.html, finalUrl: fetched.finalUrl || url, truncated: Boolean(fetched.truncated) };
}

/**
 * Parse About-page metadata: ytInitialData credentials plus og/description
 * fallbacks. Single shared implementation for the Gate 1 public-About
 * country fallback and channel inspection, so retention or schema fixes
 * cannot diverge between the two callers. og/meta captures are regexp slices
 * of the full page and are detached before they escape; ytInitialData values
 * come from JSON.parse and are already independent strings.
 */
/**
 * Extract the ytInitialData JSON object with a balanced-brace scan that
 * respects JSON strings. The previous lazy regex stopped at the first
 * `;</script>` even when that sequence appeared inside a string value,
 * silently losing every channelExternalLinkViewModel link after it.
 */
function extractYtInitialDataJson(html: string): string | null {
  // Require a script assignment context: earlier page text (meta tags,
  // descriptions) can contain assignment-like substrings that are not the
  // payload. A candidate counts only when the nearest preceding tag open
  // is an unclosed <script>.
  const assignmentPattern = /ytInitialData\s*=\s*\{/g;
  let braceStart = -1;
  let match: RegExpExecArray | null;
  while ((match = assignmentPattern.exec(html)) !== null) {
    // Whole-prefix scan (not a fixed window): a valid payload can sit deep
    // inside a long inline script, well past any lookback window.
    const lastScriptOpen = html.lastIndexOf('<script', match.index);
    const lastScriptClose = html.lastIndexOf('</script', match.index);
    if (lastScriptOpen > lastScriptClose) {
      braceStart = match.index + match[0].length - 1;
      break;
    }
  }
  if (braceStart < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceStart; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return html.slice(braceStart, i + 1);
    }
  }
  return null;
}

export function parseAboutPageMetadataFromHtml(html: string): {
  bio?: string;
  thumbnailUrl?: string;
  explicitLinks: string[];
  subscriberCountText?: string;
} {
  let thumbnailUrl: string | undefined;
  let bio: string | undefined;
  let subscriberCountText: string | undefined;
  const explicitLinks: string[] = [];

  const jsonText = extractYtInitialDataJson(html) || html.match(/ytInitialData\s*=\s*({.*?});<\/script>/)?.[1];
  if (jsonText) {
    try {
      const ytData = JSON.parse(jsonText);
      if (ytData.metadata?.channelMetadataRenderer?.description) {
        bio = ytData.metadata.channelMetadataRenderer.description;
      }
      if (ytData.metadata?.channelMetadataRenderer?.avatar?.thumbnails?.[0]?.url) {
        thumbnailUrl = ytData.metadata.channelMetadataRenderer.avatar.thumbnails[0].url;
      }
      const recordSubscriberText = (value: unknown): void => {
        if (subscriberCountText !== undefined) return;
        const text = typeof value === 'string'
          ? value
          : typeof value === 'object' && value !== null
            ? ((value as { content?: unknown }).content ?? (value as { simpleText?: unknown }).simpleText)
            : undefined;
        if (typeof text !== 'string') return;
        subscriberCountText = sanitizeSubscriberCountText(text);
      };
      function extractLinks(obj: unknown): void {
        if (typeof obj !== 'object' || obj === null) return;
        const record = obj as Record<string, unknown>;
        if (record.subscriberCountText !== undefined) recordSubscriberText(record.subscriberCountText);
        // Channel-root headers have no subscriberCountText field; the count is
        // one of the metadataParts ("5 subscribers", "11 videos").
        const metadataParts = record.metadataParts;
        if (Array.isArray(metadataParts)) {
          for (const part of metadataParts) {
            if (typeof part !== 'object' || part === null) continue;
            const textOfPart = (part as { text?: { content?: unknown; simpleText?: unknown } }).text;
            const text = textOfPart?.content ?? textOfPart?.simpleText;
            if (typeof text === 'string' && /subscribers?$/i.test(text.trim())) recordSubscriberText(text);
          }
        }
        const viewModel = record.channelExternalLinkViewModel as
          | { link?: { content?: string } }
          | undefined;
        if (viewModel?.link?.content) explicitLinks.push(viewModel.link.content);
        const urlEndpoint = record.urlEndpoint as { url?: string } | undefined;
        if (urlEndpoint?.url) {
          const url = urlEndpoint.url;
          if (
            typeof url === 'string' &&
            url.startsWith('http') &&
            !url.includes('youtube.com/watch') &&
            !url.includes('youtube.com/channel')
          ) {
            explicitLinks.push(url);
          }
        }
        for (const key of Object.keys(record)) extractLinks(record[key]);
      }
      extractLinks(ytData);
    } catch (e) {
      console.warn('Failed to parse ytInitialData', e);
    }
  }

  if (!subscriberCountText) {
    // Some surfaces render ytInitialData in a shape the JSON walk cannot
    // reach; the decoded page still carries the same field as a literal.
    const subscriberMatch = decodeEmbeddedMarkup(html).match(
      /"subscriberCountText"\s*:\s*"((?:[^"\\]|\\.)+)"/
    );
    if (subscriberMatch) {
      const literal = detachPageSlice(subscriberMatch[1])
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
      subscriberCountText = sanitizeSubscriberCountText(literal);
    }
  }

  if (!thumbnailUrl) {
    const ogImg =
      html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i) ||
      html.match(/<link\s+rel="image_src"\s+href="([^"]+)"/i);
    if (ogImg?.[1]) thumbnailUrl = detachPageSlice(ogImg[1]);
  }

  if (!bio) {
    const ogDesc =
      html.match(/<meta\s+name="description"\s+content="([^"]+)"/i) ||
      html.match(/<meta\s+property="og:description"\s+content="([^"]+)"/i);
    if (ogDesc?.[1]) bio = detachPageSlice(ogDesc[1]);
  }

  return {
    bio,
    thumbnailUrl,
    explicitLinks,
    ...(subscriberCountText ? { subscriberCountText } : {}),
  };
}

/**
 * Parse channel About/bio and links from a public channel page HTML body.
 * Prefer ytInitialData channelMetadataRenderer.description; fall back to og/name description.
 * Metadata parsing is shared with channel inspection through
 * parseAboutPageMetadataFromHtml so the two callers cannot diverge.
 */
export function parseYouTubeChannelAboutFromHtml(
  html: string,
  options?: { enableDebug?: boolean; finalUrl?: string }
): PublicYouTubeChannelAbout {
  const cleanHtml = decodeEmbeddedMarkup(html);
  const { bio, thumbnailUrl, explicitLinks, subscriberCountText } = parseAboutPageMetadataFromHtml(html);

  // Page-asset infrastructure endpoints (thumbnails, playback, telemetry,
  // schema, fonts) captured by the indiscriminate scrape above can never be
  // creator sites, so they are filtered here and never become crawl seeds.
  // The predicate applies the normalizer's https fallback internally, so
  // scheme-less creator links survive; youtube/redirect wrappers keep their
  // wrapper host here and are unwrapped-then-filtered at the normalize-first
  // seed boundary downstream.
  const extractedUrls = Array.from(
    new Set([...explicitLinks, ...extractExternalUrlsFromHtmlText(cleanHtml)])
  ).filter(url => !isPageAssetInfrastructureUrl(url));

  return {
    bio,
    channelLinks: extractedUrls,
    thumbnailUrl,
    ...(subscriberCountText ? { subscriberCountText } : {}),
    rawHtml: options?.enableDebug ? cleanHtml : undefined,
    fetchLog:
      options?.enableDebug && options.finalUrl
        ? `Fetched ${options.finalUrl} (${html.length} bytes)`
        : undefined
  };
}

/**
 * Canonical public About-tab URL. YouTube's channelExternalLinkViewModel links
 * are rendered on /about, not on the channel root, so "About" acquisition must
 * request the tab. Append to the pathname (never after a query/fragment) and
 * leave already-tabbed URLs untouched.
 */
export function youtubeChannelAboutUrl(youtubeUrl: string): string {
  try {
    const parsed = new URL(youtubeUrl);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (!/\/about$/i.test(pathname)) parsed.pathname = `${pathname}/about`;
    return parsed.toString();
  } catch {
    const trimmed = youtubeUrl.replace(/\/+$/, '');
    return /\/about$/i.test(trimmed) ? trimmed : `${trimmed}/about`;
  }
}

/**
 * Fetch public channel About without YouTube Data API keys.
 * Soft-fails to null on any network/parse/consent failure.
 *
 * Both surfaces are fetched and merged: /about carries
 * channelExternalLinkViewModel links, while the channel root can carry a
 * header-only CTA. The About bio is preferred when both are present.
 */
export async function fetchLiveYouTubeChannelData(
  youtubeUrl: string,
  enableDebug?: boolean,
  fetchImpl: typeof fetch = fetch,
  options?: PublicAboutRequestOptions,
): Promise<PublicYouTubeChannelAbout | null> {
  if (!youtubeUrl || !youtubeUrl.startsWith('http')) return null;
  try {
    const deadlineAt = typeof options?.deadlineAt === 'number' && Number.isFinite(options.deadlineAt)
      ? options.deadlineAt
      : undefined;
    const pacingOpts = options?.callerClass || options?.onTiming
      ? { callerClass: options?.callerClass, onTiming: options?.onTiming }
      : undefined;
    const remainingTimeoutMs = (): number => deadlineAt === undefined
      ? 20_000
      : Math.max(1, Math.min(20_000, deadlineAt - Date.now()));
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) return null;
    const aboutUrl = youtubeChannelAboutUrl(youtubeUrl);
    // Sequential About-then-root (never parallel): About carries the
    // external links, root is an independent evidence surface (header CTA,
    // root bio) that must not be skipped when About happens to be usable.
    // Sequencing removes the doubled concurrent timeout exposure under load
    // while preserving the full merged evidence. About pages are ~1.8MB,
    // so the timeout is 20s rather than the generic 10s page budget.
    // Detailed fetches distinguish definitive 404/410 (authoritative empty)
    // from transient failures (retryable), which the null-returning wrapper
    // cannot express.
    const aboutFetch = await fetchPublicYouTubePageDetailed(aboutUrl, 0, fetchImpl, remainingTimeoutMs(), deadlineAt, pacingOpts);
    const rootSkippedBeforeFetch = aboutUrl !== youtubeUrl && deadlineAt !== undefined && Date.now() >= deadlineAt;
    const rootFetch = aboutUrl === youtubeUrl || rootSkippedBeforeFetch
      ? null
      : await fetchPublicYouTubePageDetailed(youtubeUrl, 0, fetchImpl, remainingTimeoutMs(), deadlineAt, pacingOpts);
    const rootSkippedByDeadline = rootSkippedBeforeFetch
      || (rootFetch?.status === 'TEMPORARY_FAILURE'
        && (rootFetch.reason === 'DEADLINE_EXCEEDED'
          || (rootFetch.reason === 'TIMEOUT' && deadlineAt !== undefined && Date.now() >= deadlineAt)));
    const aboutPage = aboutFetch.status === 'AVAILABLE' && aboutFetch.html
      ? { html: aboutFetch.html, finalUrl: aboutFetch.finalUrl || aboutUrl, truncated: Boolean(aboutFetch.truncated) }
      : null;
    const rootPage = rootFetch?.status === 'AVAILABLE' && rootFetch.html
      ? { html: rootFetch.html, finalUrl: rootFetch.finalUrl || youtubeUrl, truncated: Boolean(rootFetch.truncated) }
      : null;
    if (!aboutPage && !rootPage) {
      const bothNotFound = !rootSkippedByDeadline
        && aboutFetch.status === 'NOT_FOUND'
        && (rootFetch === null || rootFetch.status === 'NOT_FOUND');
      return bothNotFound ? { aboutDefinitiveNotFound: true } : null;
    }
    const aboutParsed = aboutPage
      ? parseYouTubeChannelAboutFromHtml(aboutPage.html, { enableDebug, finalUrl: aboutPage.finalUrl })
      : null;
    const rootParsed = rootPage
      ? parseYouTubeChannelAboutFromHtml(rootPage.html, { enableDebug, finalUrl: rootPage.finalUrl })
      : null;
    const bioSource = aboutParsed?.bio?.trim() ? aboutParsed : rootParsed;
    const bio = bioSource?.bio;
    const subscriberCountText = aboutParsed?.subscriberCountText || rootParsed?.subscriberCountText;
    const channelLinks = Array.from(
      new Set([...(aboutParsed?.channelLinks || []), ...(rootParsed?.channelLinks || [])])
    );
    // A truncated page may hide links even when the other page produced a bio.
    const truncated = Boolean(aboutPage?.truncated || rootPage?.truncated);
    // A truncated prefix with no usable evidence is an incomplete fetch, not
    // a definitive empty About page: return null so callers record
    // ATTEMPTED_FAILED (retryable) instead of ATTEMPTED_EMPTY (terminal).
    if (truncated && !bio?.trim() && channelLinks.length === 0) return null;
    const aboutUnavailable = !aboutPage && aboutFetch.status !== 'NOT_FOUND';
    const externalLinksIncomplete = ((aboutUnavailable || truncated) && channelLinks.length === 0) || rootSkippedByDeadline;
    const aboutSurfaceConclusive = aboutFetch.status === 'AVAILABLE' || aboutFetch.status === 'NOT_FOUND';
    const rootSurfaceConclusive = rootFetch === null || rootFetch.status === 'AVAILABLE' || rootFetch.status === 'NOT_FOUND';
    const aboutSurfaceComplete = aboutSurfaceConclusive
      && rootSurfaceConclusive
      && !truncated
      && !rootSkippedByDeadline
      && !externalLinksIncomplete;
    return {
      ...(bio?.trim() ? { bio } : {}),
      ...(channelLinks.length ? { channelLinks } : {}),
      ...(externalLinksIncomplete ? { externalLinksIncomplete: true } : {}),
      ...(rootSkippedByDeadline ? { rootSkippedByDeadline: true } : {}),
      ...(aboutSurfaceComplete ? { aboutSurfaceComplete: true } : {}),
      thumbnailUrl: aboutParsed?.thumbnailUrl || rootParsed?.thumbnailUrl,
      ...(subscriberCountText ? { subscriberCountText } : {}),
      // Debug HTML/log must describe the surface that supplied the selected
      // bio, otherwise a root bio would be paired with About-page debug text.
      ...(bioSource?.rawHtml || aboutParsed?.rawHtml || rootParsed?.rawHtml
        ? { rawHtml: bioSource?.rawHtml || aboutParsed?.rawHtml || rootParsed?.rawHtml }
        : {}),
      ...(bioSource?.fetchLog || aboutParsed?.fetchLog || rootParsed?.fetchLog
        ? { fetchLog: bioSource?.fetchLog || aboutParsed?.fetchLog || rootParsed?.fetchLog }
        : {}),
      ...(truncated ? { truncated: true } : {})
    };
  } catch {
    return null;
  }
}

/**
 * Status-bearing About acquisition used by admission enrichment. A temporary
 * provider failure is never converted into authoritative empty evidence.
 */
export async function fetchPublicAboutEvidence(
  youtubeUrl: string,
  fetchImpl: typeof fetch = fetch,
  options?: Pick<PublicAboutRequestOptions, 'callerClass' | 'onTiming' | 'deadlineAt'>,
): Promise<{ status: PublicAboutAcquisitionStatus; about?: PublicYouTubeChannelAbout; reason?: string }> {
  if (!youtubeUrl || !youtubeUrl.startsWith('http')) {
    return { status: 'NOT_FOUND', reason: 'INVALID_URL' };
  }
  const deadlineAt = typeof options?.deadlineAt === 'number' && Number.isFinite(options.deadlineAt)
    ? options.deadlineAt
    : undefined;
  const remainingTimeoutMs = (): number => deadlineAt === undefined
    ? 20_000
    : Math.max(1, Math.min(20_000, deadlineAt - Date.now()));
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    recordPacerDeadlineRejected(options?.callerClass ?? 'other');
    return { status: 'TEMPORARY_FAILURE', reason: 'DEADLINE_EXCEEDED' };
  }
  const cooldownRemaining = publicAboutCooldownRemainingMs();
  if (cooldownRemaining > 0) {
    recordPacerOutcome(options?.callerClass ?? 'other', 0, 0, 'RATE_LIMITED', Date.now(), {
      granted: false,
      didFetch: false,
      cooldownBlocked: true,
    });
    return { status: 'RATE_LIMITED', reason: `COOLDOWN_${cooldownRemaining}MS` };
  }
  const pacingOpts = options?.callerClass || options?.onTiming
    ? { callerClass: options?.callerClass, onTiming: options?.onTiming }
    : undefined;
  const aboutUrl = youtubeChannelAboutUrl(youtubeUrl);
  // Sequential About-then-root (see fetchLiveYouTubeChannelData): root is an
  // independent evidence surface and is always fetched, one at a time.
  const aboutPage = await fetchPublicYouTubePageDetailed(aboutUrl, 0, fetchImpl, remainingTimeoutMs(), deadlineAt, pacingOpts);
  const rootSkippedBeforeFetch = aboutUrl !== youtubeUrl && deadlineAt !== undefined && Date.now() >= deadlineAt;
  const rootPage = aboutUrl === youtubeUrl || rootSkippedBeforeFetch
    ? null
    : await fetchPublicYouTubePageDetailed(youtubeUrl, 0, fetchImpl, remainingTimeoutMs(), deadlineAt, pacingOpts);
  const rootSkippedByDeadline = rootSkippedBeforeFetch
    || (rootPage?.status === 'TEMPORARY_FAILURE'
      && (rootPage.reason === 'DEADLINE_EXCEEDED'
        || (rootPage.reason === 'TIMEOUT' && deadlineAt !== undefined && Date.now() >= deadlineAt)));
  const pageStatuses = [aboutPage?.status, rootPage?.status].filter(Boolean) as string[];
  const priority: PublicAboutAcquisitionStatus[] = ['RATE_LIMITED', 'CONSENT_BLOCKED', 'TEMPORARY_FAILURE', 'INCOMPLETE_RESPONSE', 'NOT_FOUND'];
  const failureStatus = priority.find(candidate => pageStatuses.includes(candidate) && candidate !== 'NOT_FOUND');
  const hasIndependentHardBlock = failureStatus === 'RATE_LIMITED' || failureStatus === 'CONSENT_BLOCKED';
  if (!pageStatuses.includes('AVAILABLE')) {
    if (rootSkippedByDeadline && !hasIndependentHardBlock) {
      return { status: 'TEMPORARY_FAILURE', reason: 'DEADLINE_EXCEEDED' };
    }
    return { status: failureStatus || 'NOT_FOUND', reason: pageStatuses.join(',') };
  }
  const aboutParsed = aboutPage?.status === 'AVAILABLE' && aboutPage.html
    ? parseYouTubeChannelAboutFromHtml(aboutPage.html, { finalUrl: aboutPage.finalUrl })
    : null;
  const rootParsed = rootPage?.status === 'AVAILABLE' && rootPage.html
    ? parseYouTubeChannelAboutFromHtml(rootPage.html, { finalUrl: rootPage.finalUrl })
    : null;
  const bioSource = aboutParsed?.bio?.trim() ? aboutParsed : rootParsed;
  const bio = bioSource?.bio;
  const channelLinks = Array.from(new Set([...(aboutParsed?.channelLinks || []), ...(rootParsed?.channelLinks || [])]));
  const subscriberCountText = aboutParsed?.subscriberCountText || rootParsed?.subscriberCountText;
  const truncated = Boolean(aboutPage?.truncated || rootPage?.truncated);
  const hasUsableMetadata = Boolean(bio?.trim()) || channelLinks.length > 0 || Boolean(subscriberCountText);
  if (truncated && !hasUsableMetadata) {
    return { status: 'INCOMPLETE_RESPONSE', reason: 'TRUNCATED_WITHOUT_EVIDENCE' };
  }
  const externalLinksIncomplete = Boolean(failureStatus) || truncated || rootSkippedByDeadline;
  const aboutSurfaceConclusive = aboutPage?.status === 'AVAILABLE' || aboutPage?.status === 'NOT_FOUND';
  const rootSurfaceConclusive = rootPage === null || rootPage.status === 'AVAILABLE' || rootPage.status === 'NOT_FOUND';
  const aboutSurfaceComplete = aboutSurfaceConclusive
    && rootSurfaceConclusive
    && !truncated
    && !rootSkippedByDeadline
    && (aboutPage?.status === 'NOT_FOUND' || !externalLinksIncomplete);
  const about: PublicYouTubeChannelAbout = {
    ...(bio?.trim() ? { bio } : {}),
    ...(channelLinks.length ? { channelLinks } : {}),
    ...(externalLinksIncomplete ? { externalLinksIncomplete: true } : {}),
    ...(rootSkippedByDeadline ? { rootSkippedByDeadline: true } : {}),
    ...(aboutSurfaceComplete ? { aboutSurfaceComplete: true } : {}),
    thumbnailUrl: aboutParsed?.thumbnailUrl || rootParsed?.thumbnailUrl,
    ...(subscriberCountText ? { subscriberCountText } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
  if (hasUsableMetadata) return { status: 'AVAILABLE', about };
  // A successful but empty page cannot erase a failed or deadline-skipped companion surface.
  // Preserve independent rate-limit / consent blocks ahead of the deadline reason.
  if (hasIndependentHardBlock) return { status: failureStatus, reason: pageStatuses.join(',') };
  if (rootSkippedByDeadline) return { status: 'TEMPORARY_FAILURE', reason: 'DEADLINE_EXCEEDED' };
  if (failureStatus) return { status: failureStatus, reason: pageStatuses.join(',') };
  return { status: 'AUTHORITATIVE_EMPTY', about };
}

/**
 * Apply public About text onto a mutable candidate and return whether a
 * description or subscriber count changed. Soft-failing: returns false when
 * neither was retrieved.
 */
export function applyPublicAboutToCandidate(
  candidate: {
    description?: string;
    channelLinks?: string[];
    channelThumbnailUrl?: string;
    subscriberCount?: string;
  },
  live: PublicYouTubeChannelAbout | null | undefined
): boolean {
  if (!live) return false;
  let changed = false;
  if (live.bio?.trim()) {
    candidate.description = live.bio.trim();
    if (live.channelLinks?.length) {
      candidate.channelLinks = Array.from(
        new Set([...(candidate.channelLinks || []), ...live.channelLinks])
      );
    }
    if (live.thumbnailUrl && !candidate.channelThumbnailUrl) {
      candidate.channelThumbnailUrl = live.thumbnailUrl;
    }
    changed = true;
  }
  const subscriberCount = sanitizeSubscriberCountText(live.subscriberCountText);
  // Official metadata is authoritative. Public text may be rounded or stale,
  // so it only fills an unknown/unparseable count, never replaces a known one.
  if (subscriberCount && parseSubscriberCountNumber(candidate.subscriberCount) === undefined) {
    candidate.subscriberCount = subscriberCount;
    changed = true;
  }
  return changed;
}
