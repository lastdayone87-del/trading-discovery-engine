/**
 * Bounded in-process telemetry for browser rendering and static-vs-render
 * extraction outcomes (PR A — counters only, no URLs/HTML/payloads).
 */

const MAX_RENDER_SAMPLES = 200;
const DEFAULT_EMIT_INTERVAL_MS = 60_000;

interface BrowserTelemetryState {
  windowId: number;
  windowStartedAtMs: number;
  lastEmittedAtMs: number;
  inFlightAtWindowStart: number;
  pagesEntered: number;
  pagesCompleted: number;
  pagesFailed: number;
  pagesTimedOut: number;
  pagesDeferred: number;
  activeRenders: number;
  totalRenderBusyMs: number;
  failureByClass: Record<string, number>;
  staticSuccessCount: number;
  staticFailedCount: number;
  escalationCount: number;
  escalationReasons: Record<string, number>;
  renderDurationSamplesMs: number[];
  lastCpuUsage: NodeJS.CpuUsage;
}

let nextWindowId = 1;

function newState(nowMs: number = Date.now()): BrowserTelemetryState {
  return {
    windowId: nextWindowId++,
    windowStartedAtMs: nowMs,
    lastEmittedAtMs: nowMs,
    inFlightAtWindowStart: 0,
    pagesEntered: 0,
    pagesCompleted: 0,
    pagesFailed: 0,
    pagesTimedOut: 0,
    pagesDeferred: 0,
    activeRenders: 0,
    totalRenderBusyMs: 0,
    failureByClass: {},
    staticSuccessCount: 0,
    staticFailedCount: 0,
    escalationCount: 0,
    escalationReasons: {},
    renderDurationSamplesMs: [],
    lastCpuUsage: process.cpuUsage(),
  };
}

let state: BrowserTelemetryState = newState();

function incrementCounter(map: Record<string, number>, key: string): void {
  const safeKey = String(key || 'UNKNOWN').slice(0, 64);
  if (Object.keys(map).length >= 32 && !(safeKey in map)) return;
  map[safeKey] = (map[safeKey] || 0) + 1;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx]);
}

let periodicEmitTimer: ReturnType<typeof setTimeout> | null = null;

function clearPeriodicEmitTimer(): void {
  if (periodicEmitTimer) {
    clearTimeout(periodicEmitTimer);
    periodicEmitTimer = null;
  }
}

function scheduleNextPeriodicEmit(): void {
  clearPeriodicEmitTimer();
  periodicEmitTimer = setTimeout(() => {
    periodicEmitTimer = null;
    maybeEmitCrawlBrowserTelemetry(Date.now(), DEFAULT_EMIT_INTERVAL_MS, true);
  }, DEFAULT_EMIT_INTERVAL_MS);
  if (typeof periodicEmitTimer.unref === 'function') periodicEmitTimer.unref();
}

function ensurePeriodicEmitTimer(): void {
  if (periodicEmitTimer) return;
  scheduleNextPeriodicEmit();
}

function rotateWindow(nowMs: number = Date.now()): void {
  const inFlight = state.activeRenders;
  state = newState(nowMs);
  state.activeRenders = inFlight;
  state.inFlightAtWindowStart = inFlight;
  scheduleNextPeriodicEmit();
}

export function resetCrawlBrowserTelemetryForTests(nowMs: number = Date.now()): void {
  clearPeriodicEmitTimer();
  state = newState(nowMs);
}

export function startBrowserRender(): { startedAtMs: number; windowId: number } {
  ensurePeriodicEmitTimer();
  state.pagesEntered += 1;
  state.activeRenders += 1;
  return { startedAtMs: Date.now(), windowId: state.windowId };
}

export function recordBrowserRenderStart(): number {
  return startBrowserRender().startedAtMs;
}

/**
 * Cancel a previously started render slot when a tier exits before opening a
 * page (e.g. capacity deferral). Preserves activeRenders accounting without
 * inflating pagesEntered, pagesCompleted, or render duration percentiles.
 * Only decrements pagesEntered when the abandoned slot belongs to the active
 * telemetry window (by exact windowId, immune to same-ms rotation races).
 */
export function abandonBrowserRender(options?: {
  startedAtMs?: number;
  windowId?: number;
  deferred?: boolean;
  nowMs?: number;
}): void {
  state.activeRenders = Math.max(0, state.activeRenders - 1);
  const startedInActiveWindow = typeof options?.windowId === 'number'
    ? options.windowId === state.windowId
    : typeof options?.startedAtMs === 'number'
      && options.startedAtMs > state.windowStartedAtMs;
  if (startedInActiveWindow) {
    state.pagesEntered = Math.max(0, state.pagesEntered - 1);
  }
  if (options?.deferred) state.pagesDeferred += 1;
  maybeEmitCrawlBrowserTelemetry(options?.nowMs ?? Date.now());
}

export function recordBrowserRenderFinish(input: {
  startedAtMs: number;
  ok: boolean;
  timedOut?: boolean;
  failureClass?: string;
  nowMs?: number;
}): void {
  const nowMs = input.nowMs ?? Date.now();
  const durationMs = Math.max(0, nowMs - input.startedAtMs);
  state.activeRenders = Math.max(0, state.activeRenders - 1);
  state.totalRenderBusyMs += durationMs;
  if (state.renderDurationSamplesMs.length >= MAX_RENDER_SAMPLES) {
    state.renderDurationSamplesMs.shift();
  }
  state.renderDurationSamplesMs.push(durationMs);
  if (input.ok) {
    state.pagesCompleted += 1;
  } else {
    state.pagesFailed += 1;
    if (input.timedOut) state.pagesTimedOut += 1;
    incrementCounter(state.failureByClass, input.failureClass || (input.timedOut ? 'TIMEOUT' : 'UNKNOWN'));
  }
  maybeEmitCrawlBrowserTelemetry(nowMs);
}

export function recordStaticExtractionOutcome(ok: boolean, nowMs: number = Date.now()): void {
  ensurePeriodicEmitTimer();
  if (ok) state.staticSuccessCount += 1;
  else state.staticFailedCount += 1;
  maybeEmitCrawlBrowserTelemetry(nowMs);
}

export function recordBrowserEscalation(reason: string, nowMs: number = Date.now()): void {
  ensurePeriodicEmitTimer();
  state.escalationCount += 1;
  incrementCounter(state.escalationReasons, reason || 'UNSPECIFIED');
  maybeEmitCrawlBrowserTelemetry(nowMs);
}

export interface CrawlBrowserTelemetrySnapshot {
  event: 'crawl_browser_telemetry';
  windowMs: number;
  inFlightAtWindowStart: number;
  pagesEntered: number;
  pagesCompleted: number;
  pagesFailed: number;
  pagesTimedOut: number;
  pagesDeferred: number;
  activeRenders: number;
  totalRenderBusyMs: number;
  renderMsMin: number;
  renderMsP50: number;
  renderMsP90: number;
  renderMsMax: number;
  failureByClass: Record<string, number>;
  staticSuccessCount: number;
  staticFailedCount: number;
  escalationCount: number;
  escalationReasons: Record<string, number>;
  rssMb: number;
  heapUsedMb: number;
  cpuUserMs: number;
  cpuSystemMs: number;
}

export function crawlBrowserTelemetrySnapshot(nowMs: number = Date.now()): CrawlBrowserTelemetrySnapshot {
  const sorted = [...state.renderDurationSamplesMs].sort((a, b) => a - b);
  const mem = process.memoryUsage();
  const cpuDelta = process.cpuUsage(state.lastCpuUsage);
  return {
    event: 'crawl_browser_telemetry',
    windowMs: Math.max(0, nowMs - state.windowStartedAtMs),
    inFlightAtWindowStart: state.inFlightAtWindowStart,
    pagesEntered: state.pagesEntered,
    pagesCompleted: state.pagesCompleted,
    pagesFailed: state.pagesFailed,
    pagesTimedOut: state.pagesTimedOut,
    pagesDeferred: state.pagesDeferred,
    activeRenders: state.activeRenders,
    totalRenderBusyMs: Math.round(state.totalRenderBusyMs),
    renderMsMin: sorted.length ? Math.round(sorted[0]) : 0,
    renderMsP50: percentile(sorted, 0.5),
    renderMsP90: percentile(sorted, 0.9),
    renderMsMax: sorted.length ? Math.round(sorted[sorted.length - 1]) : 0,
    failureByClass: { ...state.failureByClass },
    staticSuccessCount: state.staticSuccessCount,
    staticFailedCount: state.staticFailedCount,
    escalationCount: state.escalationCount,
    escalationReasons: { ...state.escalationReasons },
    rssMb: Math.round(mem.rss / (1024 * 1024)),
    heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
    cpuUserMs: Math.round(cpuDelta.user / 1000),
    cpuSystemMs: Math.round(cpuDelta.system / 1000),
  };
}

export function maybeEmitCrawlBrowserTelemetry(
  nowMs: number = Date.now(),
  emitIntervalMs: number = DEFAULT_EMIT_INTERVAL_MS,
  emitWhenIdle: boolean = false,
): CrawlBrowserTelemetrySnapshot | null {
  if (nowMs - state.lastEmittedAtMs < emitIntervalMs) return null;
  const hasActivity = state.pagesEntered > 0
    || state.pagesCompleted > 0
    || state.pagesFailed > 0
    || state.pagesDeferred > 0
    || state.staticSuccessCount > 0
    || state.staticFailedCount > 0
    || state.escalationCount > 0;
  if (!hasActivity && !emitWhenIdle) {
    state.lastEmittedAtMs = nowMs;
    return null;
  }
  const snap = crawlBrowserTelemetrySnapshot(nowMs);
  rotateWindow(nowMs);
  try {
    console.log(JSON.stringify(snap));
  } catch {
    // Telemetry must never interrupt crawl execution.
  }
  return snap;
}
