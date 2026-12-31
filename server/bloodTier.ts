/**
 * Blood Browser HTTP worker tier (strictly opt-in behind BLOOD_ENABLED=true).
 *
 * Calls an isolated `blood-browser serve` instance (`POST /v1/html`, JSON envelope)
 * over a dedicated private Docker network (`blood-net`). Returns the shared
 * `LightweightTierOutcome` union so `browserCommunityFallback.ts` hands off
 * cleanly to Moli / Browserless on any failure, timeout, saturation, short HTML,
 * bot wall, or interactive/missing-link miss.
 *
 * Safety & SSRF:
 * - Default OFF (`BLOOD_ENABLED` must explicitly be true/1/yes/on AND `BLOOD_BASE_URL` set).
 * - Public pages only (no cookies, sessions, or credentials sent).
 * - Seed and final URLs are validated with `assessPublicDestination` (defense-in-depth
 *   alongside the container's DOCKER-USER egress blocklist and Blood's own private-IP guard).
 * - Optional `BLOOD_EGRESS_PROXY_URL` is forwarded via the request `proxy` field.
 *
 * Kill-switch / single-step rollback: `BLOOD_ENABLED=false`.
 */
import { assessPublicDestination, type DnsResolver } from './publicDestination';
import { extractDiscordCandidates } from './discordCandidates';
import { hasCommunityLinkEvidence } from './multilingualCommunityLexicon';
import type { LightweightTierOutcome } from './browserCommunityFallback';

export type BloodTierOutcome = LightweightTierOutcome;

export interface BloodTierConfig {
  enabled: boolean;
  baseUrl: string;
  token: string;
  concurrency: number;
  pageTimeoutMs: number;
  connectTimeoutMs: number;
  minHtmlBytes: number;
  settleMs: number;
  egressProxyUrl?: string;
}

const TRUTH_FLAGS = new Set(['true', '1', 'yes', 'on']);

export function bloodTierConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BloodTierConfig {
  const flag = String(env.BLOOD_ENABLED ?? '').trim().toLowerCase();
  const baseUrl = String(env.BLOOD_BASE_URL || '').trim().replace(/\/+$/, '');
  const enabled = TRUTH_FLAGS.has(flag) && baseUrl.length > 0;
  const concRaw = Number.parseInt(String(env.BLOOD_CONCURRENCY || ''), 10);
  const concurrency = Number.isFinite(concRaw) ? Math.min(4, Math.max(1, concRaw)) : 1;
  const timeoutRaw = Number.parseInt(String(env.BLOOD_PAGE_TIMEOUT_MS || ''), 10);
  const pageTimeoutMs = Number.isFinite(timeoutRaw) ? Math.min(60000, Math.max(5000, timeoutRaw)) : 20000;
  const connectRaw = Number.parseInt(String(env.BLOOD_CONNECT_TIMEOUT_MS || ''), 10);
  const connectTimeoutMs = Number.isFinite(connectRaw) ? Math.min(15000, Math.max(500, connectRaw)) : 3000;
  const minBytesRaw = Number.parseInt(String(env.BLOOD_MIN_HTML_BYTES || ''), 10);
  const minHtmlBytes = Number.isFinite(minBytesRaw) ? Math.min(8192, Math.max(64, minBytesRaw)) : 512;
  const settleRaw = Number.parseInt(String(env.BLOOD_SETTLE_MS || ''), 10);
  const settleMs = Number.isFinite(settleRaw) ? Math.min(10000, Math.max(0, settleRaw)) : 1500;
  const egressProxyUrl = String(env.BLOOD_EGRESS_PROXY_URL || '').trim() || undefined;
  return {
    enabled,
    baseUrl,
    token: String(env.BLOOD_BROWSER_TOKEN || '').trim(),
    concurrency,
    pageTimeoutMs,
    connectTimeoutMs,
    minHtmlBytes,
    settleMs,
    egressProxyUrl,
  };
}

class BloodSemaphore {
  private active = 0;
  private readonly waiters: Array<(granted: boolean) => void> = [];
  max: number;
  constructor(max: number) { this.max = Math.max(1, max); }
  async acquire(waitMs: number): Promise<boolean> {
    if (this.active < this.max) { this.active++; return true; }
    return new Promise<boolean>((resolve) => {
      const waiter = (granted: boolean) => {
        if (granted) { clearTimeout(timer); this.active++; resolve(true); }
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) { this.waiters.splice(index, 1); resolve(false); }
      }, Math.max(0, waitMs));
      this.waiters.push(waiter);
    });
  }
  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next(true);
  }
}

let bloodBlockedUntil = 0;
const BLOOD_COOLDOWN_MS = 60000;
let bloodSemaphore: BloodSemaphore | null = null;

/** Test helper: clears cooldown circuit-breaker state between test cases. */
export function resetBloodTierCooldownForTest(): void {
  bloodBlockedUntil = 0;
}

function looksLikeBotWall(title: string, html: string): boolean {
  if (/cloudflare|just a moment|attention required|verify you are (a )?human|checking your browser/i.test(title)) return true;
  return html.length < 8000
    && /cloudflare|just a moment|attention required|verify you are|enable javascript and cookies|challenge-platform/i.test(html.slice(0, 8000));
}

function extractAnchorHrefs(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null && out.length < 500) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!raw || /^(?:javascript:|mailto:|tel:|#)/i.test(raw)) continue;
    try {
      out.push(new URL(raw, baseUrl).href);
    } catch {
      out.push(raw);
    }
  }
  return out;
}

function safeOriginPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return 'invalid-url';
  }
}

function logAttempt(fields: {
  requestId?: string;
  durationMs: number;
  httpStatus?: number;
  errorCode?: string;
  htmlBytes?: number;
  outcome: string;
  reason?: string;
  seedUrl: string;
}): void {
  // Structured single-line log; never emits tokens, headers, cookies, or query strings.
  console.log(JSON.stringify({
    event: 'blood_tier_attempt',
    engine: 'blood',
    requestId: fields.requestId,
    durationMs: fields.durationMs,
    httpStatus: fields.httpStatus,
    errorCode: fields.errorCode,
    htmlBytes: fields.htmlBytes,
    outcome: fields.outcome,
    reason: fields.reason,
    target: safeOriginPath(fields.seedUrl),
  }));
}

export interface BloodTierOptions {
  navigationTimeoutMs?: number;
  totalTimeoutMs?: number;
  robotsAllowed?: (url: string) => Promise<'allow' | 'disallow' | 'budget'>;
  resolveHost?: DnsResolver;
  /** Test seam only: production uses global `fetch`. */
  fetchImpl?: typeof fetch;
}

interface BloodServeSuccessBody {
  url?: string;
  status?: number;
  title?: string;
  content_type?: string;
  content?: string;
  notes?: unknown[];
  request_id?: string;
}

interface BloodServeErrorBody {
  error?: { code?: string; message?: string };
  request_id?: string;
}

const SERVICE_TRANSIENT_CODES = new Set(['worker_crashed', 'worker_crash', 'pool_unavailable', 'internal_error']);
const SATURATION_OR_TIMEOUT_CODES = new Set(['timeout', 'memory_limit', 'queue_full', 'saturated', 'cancelled']);

/**
 * Attempt the isolated Blood Browser HTTP tier for one public seed URL.
 * Never throws: every error/gap returns an explicit `LightweightTierOutcome`
 * so the caller falls through cleanly to Moli / Browserless.
 */
export async function attemptBloodTier(
  seedUrl: string,
  options: BloodTierOptions = {},
): Promise<BloodTierOutcome> {
  const config = bloodTierConfigFromEnv();
  if (!config.enabled) return { kind: 'incomplete', reason: 'disabled' };
  if (Date.now() < bloodBlockedUntil) return { kind: 'transient-failure', reason: 'cooldown' };

  const startedAt = Date.now();
  const totalBudgetMs = options.totalTimeoutMs && options.totalTimeoutMs > 0
    ? Math.min(options.totalTimeoutMs, config.pageTimeoutMs + config.connectTimeoutMs)
    : config.pageTimeoutMs + config.connectTimeoutMs;
  const deadlineAt = startedAt + totalBudgetMs;

  if (!bloodSemaphore) bloodSemaphore = new BloodSemaphore(config.concurrency);
  bloodSemaphore.max = config.concurrency;
  const queueWaitMs = Math.min(5000, Math.max(0, deadlineAt - Date.now()));
  const acquired = await bloodSemaphore.acquire(queueWaitMs).catch(() => false);
  if (!acquired) {
    logAttempt({ durationMs: Date.now() - startedAt, outcome: 'incomplete', reason: 'semaphore-timeout', seedUrl });
    return { kind: 'incomplete', reason: 'semaphore-timeout' };
  }

  try {
    if (Date.now() < bloodBlockedUntil) {
      return { kind: 'transient-failure', reason: 'cooldown' };
    }

    const seedRemaining = deadlineAt - Date.now();
    if (seedRemaining <= 0) return { kind: 'incomplete', reason: 'budget-exhausted' };
    const seedDest = await assessPublicDestination(seedUrl, options.resolveHost, Math.max(1, seedRemaining));
    if (!seedDest.allowed) {
      logAttempt({ durationMs: Date.now() - startedAt, outcome: 'incomplete', reason: 'private-seed-url', seedUrl });
      return { kind: 'incomplete', reason: 'private-seed-url' };
    }

    if (options.robotsAllowed) {
      const robots = await options.robotsAllowed(seedUrl).catch(() => 'allow' as const);
      if (robots === 'disallow') {
        logAttempt({ durationMs: Date.now() - startedAt, outcome: 'incomplete', reason: 'robots-disallowed', seedUrl });
        return { kind: 'incomplete', reason: 'robots-disallowed' };
      }
      if (robots === 'budget') {
        return { kind: 'incomplete', reason: 'robots-budget' };
      }
    }

    const reqRemaining = Math.max(1000, Math.min(
      options.navigationTimeoutMs && options.navigationTimeoutMs > 0 ? options.navigationTimeoutMs : config.pageTimeoutMs,
      deadlineAt - Date.now(),
    ));
    const timeoutMs = Math.max(1000, Math.min(config.pageTimeoutMs, reqRemaining));
    const bodyPayload: Record<string, unknown> = {
      url: seedUrl,
      json: true,
      wait_until: 'settled',
      timeout_ms: timeoutMs,
      settle_ms: config.settleMs,
    };
    if (config.egressProxyUrl) bodyPayload.proxy = config.egressProxyUrl;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.token) headers.Authorization = `Bearer ${config.token}`;

    const fetchImpl = options.fetchImpl || fetch;
    let resp: Response;
    try {
      resp = await fetchImpl(`${config.baseUrl}/v1/html`, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(reqRemaining + 1000),
      });
    } catch (error) {
      const msg = String((error as { name?: string; message?: string } | null)?.name || '') + ' '
        + String((error as { message?: string } | null)?.message || error || '');
      const isTimeout = /TimeoutError|AbortError|timeout/i.test(msg);
      if (!isTimeout) {
        bloodBlockedUntil = Date.now() + BLOOD_COOLDOWN_MS;
        logAttempt({ durationMs: Date.now() - startedAt, errorCode: 'connect-failed', outcome: 'transient-failure', reason: 'connect-failed', seedUrl });
        return { kind: 'transient-failure', reason: 'connect-failed' };
      }
      logAttempt({ durationMs: Date.now() - startedAt, errorCode: 'timeout', outcome: 'incomplete', reason: 'request-timeout', seedUrl });
      return { kind: 'incomplete', reason: 'request-timeout' };
    }

    const headerReqId = resp.headers.get('x-request-id') || undefined;
    let parsed: (BloodServeSuccessBody & BloodServeErrorBody) | null = null;
    try {
      parsed = await resp.json() as BloodServeSuccessBody & BloodServeErrorBody;
    } catch {
      if (resp.status >= 500) bloodBlockedUntil = Date.now() + BLOOD_COOLDOWN_MS;
      logAttempt({ requestId: headerReqId, durationMs: Date.now() - startedAt, httpStatus: resp.status, errorCode: 'invalid-json', outcome: 'transient-failure', reason: 'invalid-json', seedUrl });
      return { kind: 'transient-failure', reason: 'invalid-json' };
    }

    const requestId = parsed?.request_id || headerReqId;
    const errorCode = parsed?.error?.code ? String(parsed.error.code).toLowerCase() : undefined;

    if (!resp.ok || errorCode) {
      if (resp.status === 429 || resp.status === 503 || resp.status === 504) {
        logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: resp.status, errorCode, outcome: 'incomplete', reason: `service-${resp.status}`, seedUrl });
        return { kind: 'incomplete', reason: `service-${resp.status}` };
      }
      if (errorCode && SERVICE_TRANSIENT_CODES.has(errorCode)) {
        bloodBlockedUntil = Date.now() + BLOOD_COOLDOWN_MS;
        logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: resp.status, errorCode, outcome: 'transient-failure', reason: errorCode, seedUrl });
        return { kind: 'transient-failure', reason: errorCode };
      }
      if (errorCode && SATURATION_OR_TIMEOUT_CODES.has(errorCode)) {
        logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: resp.status, errorCode, outcome: 'incomplete', reason: errorCode, seedUrl });
        return { kind: 'incomplete', reason: errorCode };
      }
      if (errorCode === 'tls_failed' || errorCode === 'dns_failed') {
        logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: resp.status, errorCode, outcome: 'incomplete', reason: errorCode, seedUrl });
        return { kind: 'incomplete', reason: errorCode };
      }
      if (resp.status >= 500 && !errorCode) {
        bloodBlockedUntil = Date.now() + BLOOD_COOLDOWN_MS;
        logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: resp.status, outcome: 'transient-failure', reason: `service-${resp.status}`, seedUrl });
        return { kind: 'transient-failure', reason: `service-${resp.status}` };
      }
      const reason = errorCode || `service-${resp.status}`;
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: resp.status, errorCode, outcome: 'incomplete', reason, seedUrl });
      return { kind: 'incomplete', reason };
    }

    const finalUrl = String(parsed.url || seedUrl);
    const targetStatus = typeof parsed.status === 'number' ? parsed.status : undefined;
    const title = String(parsed.title || '');
    const contentType = String(parsed.content_type || '').toLowerCase();
    const html = String(parsed.content || '');

    // Validate final redirect destination against private networks (defense-in-depth).
    const finalRemaining = Math.max(1, deadlineAt - Date.now());
    const finalDest = await assessPublicDestination(finalUrl, options.resolveHost, finalRemaining);
    if (!finalDest.allowed) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes: html.length, outcome: 'incomplete', reason: 'private-final-url', seedUrl });
      return { kind: 'incomplete', reason: 'private-final-url', finalUrl };
    }

    if (targetStatus === 403 || targetStatus === 429) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes: html.length, outcome: 'bot-wall', reason: `http-${targetStatus}`, seedUrl });
      return { kind: 'bot-wall', finalUrl };
    }
    if (targetStatus !== undefined && targetStatus >= 400) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes: html.length, outcome: 'incomplete', reason: `http-${targetStatus}`, seedUrl });
      return { kind: 'incomplete', reason: `http-${targetStatus}`, finalUrl };
    }

    if (contentType && !contentType.includes('html') && !contentType.includes('xhtml')) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes: html.length, outcome: 'incomplete', reason: 'non-html', seedUrl });
      return { kind: 'incomplete', reason: 'non-html', finalUrl };
    }
    if (html.length < config.minHtmlBytes) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes: html.length, outcome: 'incomplete', reason: 'short-html', seedUrl });
      return { kind: 'incomplete', reason: 'short-html', finalUrl };
    }

    if (looksLikeBotWall(title, html)) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes: html.length, outcome: 'bot-wall', reason: 'challenge-page', seedUrl });
      return { kind: 'bot-wall', finalUrl };
    }

    const hrefs = extractAnchorHrefs(html, finalUrl);
    const candidates = extractDiscordCandidates(`${html}\n${hrefs.join('\n')}`, 'CREATOR_WEBSITES', finalUrl)
      .filter(candidate => Boolean(candidate.nativeInviteCode));
    if (candidates.length > 0) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes: html.length, outcome: 'hit', seedUrl });
      return { kind: 'hit', candidates, finalUrl, truncated: false };
    }

    // Missing expected links or thin SPA shell (< 3 anchors) escalates to Moli/Browserless.
    const interactiveEvidence = hasCommunityLinkEvidence(hrefs) || hrefs.length < 3;
    logAttempt({
      requestId,
      durationMs: Date.now() - startedAt,
      httpStatus: targetStatus,
      htmlBytes: html.length,
      outcome: 'complete-no-match',
      reason: interactiveEvidence ? 'interactive-evidence' : 'clean-miss',
      seedUrl,
    });
    return { kind: 'complete-no-match', finalUrl, interactiveEvidence };
  } catch {
    logAttempt({ durationMs: Date.now() - startedAt, errorCode: 'tier-error', outcome: 'incomplete', reason: 'tier-error', seedUrl });
    return { kind: 'incomplete', reason: 'tier-error' };
  } finally {
    bloodSemaphore.release();
  }
}

/** Optional diagnostic scrape of Blood Browser's Prometheus `/metrics` endpoint. */
export async function fetchBloodMetrics(fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const config = bloodTierConfigFromEnv();
  if (!config.enabled) return null;
  try {
    const headers: Record<string, string> = {};
    if (config.token) headers.Authorization = `Bearer ${config.token}`;
    const res = await fetchImpl(`${config.baseUrl}/metrics`, {
      headers,
      signal: AbortSignal.timeout(3000),
    });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}
