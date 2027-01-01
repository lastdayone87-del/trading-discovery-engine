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
import * as cheerio from 'cheerio';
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
  // Blood v0.1.12 rejects settle_ms=0 with HTTP 400 ("must be a whole number from 1 to 3600000").
  const settleMs = Number.isFinite(settleRaw) ? Math.min(10000, Math.max(1, settleRaw)) : 1500;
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

export function isBloodTierCoolingDown(nowMs: number = Date.now()): boolean {
  return nowMs < bloodBlockedUntil;
}

function looksLikeBotWall(title: string, html: string): boolean {
  if (/cloudflare|just a moment|attention required|verify you are (a )?human|checking your browser/i.test(title)) return true;
  return html.length < 8000
    && /cloudflare|just a moment|attention required|verify you are|enable javascript and cookies|challenge-platform/i.test(html.slice(0, 8000));
}

const MAX_ANCHOR_HREFS = 500;
const MAX_TAG_SCAN_LEN = 2048;
const COMMUNITY_CONTROL_RE = /discord|community|join|sign up|register/i;

function readHtmlAttr(tag: string, name: string): string | null {
  const lower = tag.toLowerCase();
  const target = name.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(target, pos);
    if (idx < 0) return null;
    const prev = idx > 0 ? lower[idx - 1] : ' ';
    const afterIdx = idx + target.length;
    if (!/[\s]/.test(prev)) { pos = afterIdx; continue; }
    let cursor = afterIdx;
    while (cursor < lower.length && /\s/.test(lower[cursor])) cursor++;
    if (lower[cursor] !== '=') { pos = afterIdx; continue; }
    cursor++;
    while (cursor < lower.length && /\s/.test(lower[cursor])) cursor++;
    if (cursor >= tag.length) return null;
    const quote = tag[cursor];
    if (quote === '"' || quote === "'") {
      const end = tag.indexOf(quote, cursor + 1);
      return end < 0 ? null : tag.slice(cursor + 1, end);
    }
    let end = cursor;
    while (end < tag.length && !/[\s>]/.test(tag[end])) end++;
    return tag.slice(cursor, end);
  }
  return null;
}

/** O(n) single-pass anchor href extractor (no backtracking regex / ReDoS). */
function extractAnchorHrefs(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < lower.length && out.length < MAX_ANCHOR_HREFS) {
    const start = lower.indexOf('<a', pos);
    if (start < 0) break;
    const nextChar = lower[start + 2];
    if (!nextChar || !/[\s>\/]/.test(nextChar)) { pos = start + 2; continue; }
    const end = html.indexOf('>', start + 2);
    if (end < 0) break;
    pos = end + 1;
    if (end - start > MAX_TAG_SCAN_LEN) continue;
    const raw = (readHtmlAttr(html.slice(start, end + 1), 'href') || '').trim();
    if (!raw || /^(?:javascript:|mailto:|tel:|#)/i.test(raw)) continue;
    try {
      out.push(new URL(raw, baseUrl).href);
    } catch {
      out.push(raw);
    }
  }
  return out;
}

/**
 * O(n) linear scan mirroring Moli's button / role="button" / anchor text &
 * aria-label probe so pages with e.g. a "Join Discord" button escalate instead
 * of being certified as a clean miss.
 */
function hasInteractiveCommunityControl(html: string): boolean {
  const lower = html.toLowerCase();
  let pos = 0;
  let inspected = 0;
  while (pos < lower.length) {
    const lt = lower.indexOf('<', pos);
    if (lt < 0) break;
    let tagEnd = lt + 1;
    while (tagEnd < lower.length && /[a-z0-9-]/.test(lower[tagEnd])) tagEnd++;
    const tagName = lower.slice(lt + 1, tagEnd);
    if (tagName !== 'a' && tagName !== 'button' && tagName !== 'div' && tagName !== 'span') {
      pos = tagEnd + 1;
      continue;
    }
    const gt = html.indexOf('>', tagEnd);
    if (gt < 0) break;
    pos = gt + 1;
    if (gt - lt > MAX_TAG_SCAN_LEN) continue;
    const openTag = html.slice(lt, gt + 1);
    const isButtonRole = (tagName === 'div' || tagName === 'span')
      && (readHtmlAttr(openTag, 'role') || '').trim().toLowerCase() === 'button';
    if (tagName !== 'a' && tagName !== 'button' && !isButtonRole) continue;
    // Truncating past 500 controls could hide a community button; escalate instead of certifying a clean miss.
    if (inspected >= 500) return true;
    inspected++;
    const ariaLabel = readHtmlAttr(openTag, 'aria-label') || '';
    if (COMMUNITY_CONTROL_RE.test(ariaLabel)) return true;
    const closeIdx = lower.indexOf(`</${tagName}`, gt + 1);
    if (closeIdx > gt && closeIdx - gt <= 512) {
      const inner = html.slice(gt + 1, closeIdx);
      if (COMMUNITY_CONTROL_RE.test(inner)) return true;
    }
  }
  return false;
}

const MAX_HEAD_SCAN_CHARS = 256 * 1024;
const CANONICAL_TV_SNAPSHOT_IMG_RE = /^https:\/\/s3\.tradingview\.com\/snapshots\/([A-Za-z0-9])\/([A-Za-z0-9_-]+)\.(?:png|jpe?g|webp)$/;

/**
 * Recognizes legitimate static TradingView chart-image share pages (`/x/<id>`),
 * which intentionally render only 1 anchor (`/`), Copy link, and Launch chart.
 * Requires HTTP 200, HTTPS TradingView host and `/x/<id>` path, `TradingView`
 * in both envelope and DOM `<head> > <title>`, explicit non-self-closing `<head>`
 * boundaries within a bounded prefix, and a direct `<head> > <meta property="og:image">`
 * element strictly within those offsets matching the exact canonical
 * `https://s3.tradingview.com/snapshots/<c>/<id>.<ext>` URL (exact directory char
 * case, lowercase extension, no query/hash/dot-segments/userinfo/port).
 */
function isStaticTradingViewChartSnapshot(
  finalUrl: string,
  targetStatus: number | undefined,
  title: string,
  html: string,
): boolean {
  if (targetStatus !== 200 || !/TradingView/i.test(title)) return false;
  let parsed: URL;
  try {
    parsed = new URL(finalUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'tradingview.com' && !host.endsWith('.tradingview.com')) return false;
  const pathMatch = /^\/x\/([A-Za-z0-9_-]{4,32})\/?$/.exec(parsed.pathname);
  if (!pathMatch) return false;
  const snapshotId = pathMatch[1];

  // Bound cheerio parsing so pathological multi-MiB bodies cannot stall CPU or spike heap.
  const headSlice = html.slice(0, MAX_HEAD_SCAN_CHARS);
  const $ = cheerio.load(headSlice, { sourceCodeLocationInfo: true });
  const headEl = $('head').get(0);
  const bodyEl = $('body').get(0);
  const headLoc = headEl?.sourceCodeLocation;
  const bodyLoc = bodyEl?.sourceCodeLocation;
  // Fail closed when explicit <head> start or explicit </head> / <body> end boundary is missing.
  if (!headLoc?.startTag || (!headLoc.endTag && !bodyLoc?.startTag)) return false;
  const headStartRaw = headSlice.slice(headLoc.startTag.startOffset, headLoc.startTag.endOffset);
  if (/\/>\s*$/.test(headStartRaw)) return false;
  const headContentStart = headLoc.startTag.endOffset;
  const headContentEnd = headLoc.endTag && bodyLoc?.startTag
    ? Math.min(headLoc.endTag.startOffset, bodyLoc.startTag.startOffset)
    : (headLoc.endTag?.startOffset ?? bodyLoc?.startTag?.startOffset);
  if (headContentStart === undefined || headContentEnd === undefined || headContentStart > headContentEnd) {
    return false;
  }

  // Verify DOM <title> inside the explicit <head> bounds also identifies TradingView.
  const titleEl = $('head > title').get(0);
  const titleLoc = titleEl?.sourceCodeLocation;
  if (
    !titleLoc
    || titleLoc.startOffset < headContentStart
    || titleLoc.endOffset > headContentEnd
    || !/TradingView/i.test($(titleEl).text())
  ) {
    return false;
  }

  const metaEls = $('head > meta').toArray();
  for (const el of metaEls) {
    const metaLoc = el.sourceCodeLocation;
    // Reject HTML5 parse5 "after head" reparented elements (e.g. after </head> or duplicate <head>).
    if (!metaLoc || metaLoc.startOffset < headContentStart || metaLoc.endOffset > headContentEnd) continue;
    const prop = (el.attribs?.property || '').trim().toLowerCase();
    if (prop !== 'og:image') continue;
    const content = (el.attribs?.content || '').trim();
    const imgMatch = CANONICAL_TV_SNAPSHOT_IMG_RE.exec(content);
    if (imgMatch && imgMatch[1] === snapshotId[0] && imgMatch[2] === snapshotId) {
      return true;
    }
  }
  return false;
}

function safeOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return 'invalid-url';
  }
}

function hasEmbeddedUrlCredentials(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.username.length > 0 || u.password.length > 0;
  } catch {
    return false;
  }
}

const MAX_HTML_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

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
  // Structured single-line log; never emits tokens, headers, cookies, paths, or query strings.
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
    target: safeOrigin(fields.seedUrl),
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

function destBlockReason(reason: string | undefined, privateLabel: string, fallbackLabel: string): string {
  if (reason === 'NON_PUBLIC_ADDRESS' || reason === 'NON_PUBLIC_RESOLVED_ADDRESS') return privateLabel;
  return reason || fallbackLabel;
}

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

  if (hasEmbeddedUrlCredentials(seedUrl)) {
    logAttempt({ durationMs: Date.now() - startedAt, outcome: 'incomplete', reason: 'credentialed-url', seedUrl });
    return { kind: 'incomplete', reason: 'credentialed-url' };
  }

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
    const seedDest = await assessPublicDestination(seedUrl, options.resolveHost, seedRemaining);
    if (!seedDest.allowed) {
      const reason = destBlockReason(seedDest.reason, 'private-seed-url', 'seed-url-blocked');
      logAttempt({ durationMs: Date.now() - startedAt, outcome: 'incomplete', reason, seedUrl });
      return { kind: 'incomplete', reason };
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

    // Strict deadline check after DNS + robots: never extend an exhausted budget.
    const remainingBeforeFetch = deadlineAt - Date.now();
    if (remainingBeforeFetch <= 0) {
      logAttempt({ durationMs: Date.now() - startedAt, outcome: 'incomplete', reason: 'budget-exhausted', seedUrl });
      return { kind: 'incomplete', reason: 'budget-exhausted' };
    }
    const navCap = options.navigationTimeoutMs && options.navigationTimeoutMs > 0
      ? options.navigationTimeoutMs
      : config.pageTimeoutMs;
    const reqRemaining = Math.min(navCap, config.pageTimeoutMs, remainingBeforeFetch);
    const bodyPayload: Record<string, unknown> = {
      url: seedUrl,
      json: true,
      wait_until: 'settled',
      timeout_ms: Math.max(1, reqRemaining),
      settle_ms: config.settleMs,
    };
    if (config.egressProxyUrl) bodyPayload.proxy = config.egressProxyUrl;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.token) headers.Authorization = `Bearer ${config.token}`;

    // Note: POST /v1/html holds the HTTP response until page rendering completes,
    // so BLOOD_CONNECT_TIMEOUT_MS is reserved as setup slack in totalBudgetMs
    // rather than aborting slow-rendering SPA response headers prematurely.
    // Also note: Blood's /v1/html follows redirects internally without exposing
    // a per-hop robots callback; finalUrl is checked below before accepting HTML.
    const fetchImpl = options.fetchImpl || fetch;
    let resp: Response;
    try {
      resp = await fetchImpl(`${config.baseUrl}/v1/html`, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(Math.max(1, reqRemaining)),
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
    const contentLengthHeader = resp.headers.get('content-length');
    const declaredLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : NaN;
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
      logAttempt({ requestId: headerReqId, durationMs: Date.now() - startedAt, httpStatus: resp.status, htmlBytes: declaredLength, outcome: 'incomplete', reason: 'oversized-html', seedUrl });
      return { kind: 'incomplete', reason: 'oversized-html' };
    }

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
      if (resp.status === 503) {
        bloodBlockedUntil = Date.now() + BLOOD_COOLDOWN_MS;
        logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: resp.status, errorCode, outcome: 'transient-failure', reason: 'service-503', seedUrl });
        return { kind: 'transient-failure', reason: 'service-503' };
      }
      if (resp.status === 429 || resp.status === 504) {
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
    const htmlBytes = Buffer.byteLength(html, 'utf8');

    if (hasEmbeddedUrlCredentials(finalUrl)) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason: 'credentialed-url', seedUrl });
      return { kind: 'incomplete', reason: 'credentialed-url' };
    }

    if (htmlBytes > MAX_HTML_BYTES) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason: 'oversized-html', seedUrl });
      return { kind: 'incomplete', reason: 'oversized-html', finalUrl };
    }

    // Reject expired deadline instead of clamping to 1 ms.
    const finalRemaining = deadlineAt - Date.now();
    if (finalRemaining <= 0) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason: 'budget-exhausted', seedUrl });
      return { kind: 'incomplete', reason: 'budget-exhausted', finalUrl };
    }
    const finalDest = await assessPublicDestination(finalUrl, options.resolveHost, finalRemaining);
    if (!finalDest.allowed) {
      const reason = destBlockReason(finalDest.reason, 'private-final-url', 'final-url-blocked');
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason, seedUrl });
      return { kind: 'incomplete', reason, finalUrl };
    }
    // Check robots policy on redirected finalUrl before accepting/extracting HTML.
    if (options.robotsAllowed && finalUrl !== seedUrl) {
      const finalRobots = await options.robotsAllowed(finalUrl).catch(() => 'allow' as const);
      if (finalRobots === 'disallow') {
        logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason: 'robots-disallowed', seedUrl });
        return { kind: 'incomplete', reason: 'robots-disallowed', finalUrl };
      }
      if (finalRobots === 'budget') {
        return { kind: 'incomplete', reason: 'robots-budget', finalUrl };
      }
      if (deadlineAt - Date.now() <= 0) {
        logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason: 'budget-exhausted', seedUrl });
        return { kind: 'incomplete', reason: 'budget-exhausted', finalUrl };
      }
    }

    if (targetStatus === 403 || targetStatus === 429) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'bot-wall', reason: `http-${targetStatus}`, seedUrl });
      return { kind: 'bot-wall', finalUrl };
    }
    if (targetStatus !== undefined && targetStatus >= 400) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason: `http-${targetStatus}`, seedUrl });
      return { kind: 'incomplete', reason: `http-${targetStatus}`, finalUrl };
    }

    if (contentType && !contentType.includes('html') && !contentType.includes('xhtml')) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason: 'non-html', seedUrl });
      return { kind: 'incomplete', reason: 'non-html', finalUrl };
    }
    if (htmlBytes < config.minHtmlBytes) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'incomplete', reason: 'short-html', seedUrl });
      return { kind: 'incomplete', reason: 'short-html', finalUrl };
    }

    if (looksLikeBotWall(title, html)) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'bot-wall', reason: 'challenge-page', seedUrl });
      return { kind: 'bot-wall', finalUrl };
    }

    const hrefs = extractAnchorHrefs(html, finalUrl);
    const candidates = extractDiscordCandidates(`${html}\n${hrefs.join('\n')}`, 'CREATOR_WEBSITES', finalUrl)
      .filter(candidate => Boolean(candidate.nativeInviteCode));
    if (candidates.length > 0) {
      logAttempt({ requestId, durationMs: Date.now() - startedAt, httpStatus: targetStatus, htmlBytes, outcome: 'hit', seedUrl });
      return { kind: 'hit', candidates, finalUrl, truncated: false };
    }

    // Missing expected links, community buttons/aria-labels, or thin SPA shell (< 3 anchors) escalates.
    // Verified static TradingView /x/<id> chart-image share pages legitimately render only 1 anchor.
    // Short-circuit so cheerio parsing never runs when escalation/clean-miss is already decided or on 0-anchor empty renders.
    const hasCommunityClue = hasCommunityLinkEvidence(hrefs) || hasInteractiveCommunityControl(html);
    const interactiveEvidence = hasCommunityClue
      || (hrefs.length < 3 && (
        hrefs.length === 0
        || !isStaticTradingViewChartSnapshot(finalUrl, targetStatus, title, html)
      ));
    logAttempt({
      requestId,
      durationMs: Date.now() - startedAt,
      httpStatus: targetStatus,
      htmlBytes,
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
