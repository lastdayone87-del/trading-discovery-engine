/**
 * Remote Browserless tier (Phase 3 pipeline position 4).
 *
 * Full Chromium on remote infrastructure (e.g. Browserless on InstaBox),
 * reached over CDP with the existing Playwright extraction/interaction
 * pattern. Reserved for cases the local lightweight tiers cannot complete:
 * load failures after retries, truncated snapshots, interactive-evidence
 * misses, and creator-canonical depth. Capacity failures (HTTP 409
 * machine_cooldown, 503 waking, queue-full 429, connect failures) resolve
 * as attempt-free `deferred` outcomes — the caller records a saturation
 * deferral and the job stays queued with its channel association intact;
 * no inspection attempt is consumed and local Chromium is not invoked for
 * work the remote tier merely could not reach yet (unless the explicit
 * LOCAL_CHROMIUM_FALLBACK emergency switch is on).
 * Env: BROWSERLESS_WS_URL (full wss URL incl. token) or
 * BROWSERLESS_BASE_URL + BROWSERLESS_TOKEN. Kill-switch:
 * BROWSERLESS_ENABLED=false/0/off/no/disabled.
 *
 * SSRF note: destination validation runs at this client (route guard +
 * final/frame checks) AND at the remote host (Browserless's built-in
 * private-address blocklist is on by default — never set
 * DISABLE_BLOCKLIST). Residual DNS-rebinding window is therefore bounded
 * by the remote host's own resolution-time blocklist.
 */
import { chromium } from 'playwright';
import {
  assessPublicDestination,
  defaultDnsResolveWithTtl,
  type DnsResolver,
  type DnsResolverWithTtl,
  type PublicDestinationDecision,
} from './publicDestination';
import { extractDiscordCandidates, type DiscordCandidate } from './discordCandidates';
import { hasCommunityLinkEvidence } from './multilingualCommunityLexicon';
import type { LightweightTierOutcome } from './browserCommunityFallback';

export type RemoteBrowserTierOutcome = LightweightTierOutcome;

/**
 * Heavy non-essential resource types aborted at the route guard before any DNS
 * lookup or remote network fetch. Essential documents, scripts, stylesheets,
 * XHR/fetch API calls, and sub-frames remain enabled.
 */
export const BLOCKED_SUBRESOURCE_TYPES = new Set([
  'image',
  'media',
  'font',
  'texttrack',
  'eventsource',
  'manifest',
]);

/**
 * Heavy binary asset URL patterns blocked directly inside Chromium via CDP
 * `Network.setBlockedURLs` `urlPatterns` (WHATWG URLPattern) BEFORE
 * `Fetch.requestPaused` crosses the remote tunnel to the VPS. URLPattern
 * matches pathname only (ignoring query strings), so URLs like
 * `/api/community?avatar=cover.png` or `/app.js?img=hero.png` are preserved.
 * `*.svg` is omitted to avoid collapsing icon-only buttons.
 * Note: CDP `setBlockedURLs` still matches by URL pattern rather than resource
 * type, so an API/document path literally ending in e.g. `.png` or `.mp4`
 * could match; older Chromium builds that ignore or reject `urlPatterns`
 * fall back cleanly to the `context.route` guard.
 */
export const BLOCKED_ASSET_URL_PATTERNS = [
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico',
  'mp4', 'webm', 'mov', 'avi', 'mp3', 'wav', 'ogg', 'm4a',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
].map(ext => `*://*:*/*.${ext}`);

/**
 * Only these non-navigation subresource types may use the short-lived
 * per-session DNS cache. Unknown/empty types and navigations/sub-frames always
 * perform a fresh uncached lookup.
 */
export const CACHEABLE_SUBRESOURCE_TYPES = new Set([
  'script',
  'stylesheet',
  'xhr',
  'fetch',
]);

/** Upper bound on per-session positive DNS cache lifetime for subresources. */
export const MAX_SUBRESOURCE_DNS_CACHE_TTL_MS = 15_000;

export interface RemoteBrowserTierConfig {
  enabled: boolean;
  endpoint: string;
  concurrency: number;
  connectTimeoutMs: number;
}

export function remoteBrowserTierConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RemoteBrowserTierConfig {
  const flag = String(env.BROWSERLESS_ENABLED ?? '').trim().toLowerCase();
  const explicitlyDisabled = flag === 'false' || flag === '0' || flag === 'off' || flag === 'no' || flag === 'disabled';
  const explicitUrl = String(env.BROWSERLESS_WS_URL || '').trim();
  const base = String(env.BROWSERLESS_BASE_URL || '').trim().replace(/\/+$/, '');
  const token = String(env.BROWSERLESS_TOKEN || '').trim();
  const endpoint = explicitUrl || (base ? `${base.replace(/^http/, 'ws')}/chromium${token ? `?token=${token}` : ''}` : '');
  const concRaw = Number.parseInt(String(env.BROWSERLESS_CONCURRENCY || ''), 10);
  const concurrency = Number.isFinite(concRaw) ? Math.min(6, Math.max(1, concRaw)) : 3;
  return {
    enabled: !explicitlyDisabled && endpoint.length > 0,
    endpoint,
    concurrency,
    connectTimeoutMs: 20000,
  };
}

/** True when a Browserless endpoint is configured in env (regardless of
 * the runtime ENABLED flag), used to gate the local Chromium path. */
export function remoteBrowserEndpointConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.BROWSERLESS_WS_URL || '').trim().length > 0
    || String(env.BROWSERLESS_BASE_URL || '').trim().length > 0;
}

/** Local-Chromium emergency fallback: STRICTLY manual opt-in only.
 * Remote deferrals never auto-activate local Chromium (no budget-exceedance
 * trigger): jobs simply stay queued attempt-free until the remote tier is
 * reachable again, so an InstaBox outage can never spike VPS RAM with local
 * launches. The single exception is the legacy all-local mode when no
 * remote endpoint is configured at all (dev/CI), preserving prior behavior. */
export function localChromiumFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = String(env.LOCAL_CHROMIUM_FALLBACK ?? '').trim().toLowerCase();
  if (flag === 'true' || flag === '1' || flag === 'yes' || flag === 'on') return true;
  if (flag === 'false' || flag === '0' || flag === 'off' || flag === 'no' || flag === 'disabled') return false;
  return !remoteBrowserEndpointConfigured(env);
}

class RemoteSemaphore {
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

let remoteSemaphore: RemoteSemaphore | null = null;

function looksLikeBotWall(title: string, html: string): boolean {
  if (/cloudflare|just a moment|attention required|verify you are (a )?human|checking your browser/i.test(title)) return true;
  return html.length < 8000
    && /cloudflare|just a moment|attention required|verify you are|enable javascript and cookies|challenge-platform/i.test(html.slice(0, 8000));
}

/**
 * Classify REMOTE-CAPACITY errors only. Callers must apply this solely to
 * connection-establishment/session-setup failures against the Browserless
 * endpoint — never to target-site navigation errors (those are genuine
 * inspection failures owned by the target, not remote capacity).
 */
export function classifyRemoteCapacityError(message: string): { reason: string; retryAfterMs: number } | null {
  if (/409|machine_cooldown|cooldown/i.test(message)) {
    const secs = /(\d+)\s*(?:seconds|second|sec|s)\b/i.exec(message)?.[1];
    const parsed = secs ? Number.parseInt(secs, 10) : NaN;
    return { reason: 'machine-cooldown', retryAfterMs: Number.isFinite(parsed) ? Math.min(3600000, Math.max(60000, parsed * 1000)) : 600000 };
  }
  if (/503|waking|wake|temporarily unavailable/i.test(message)) {
    return { reason: 'machine-waking', retryAfterMs: 120000 };
  }
  if (/429|too many requests/i.test(message)) {
    return { reason: 'remote-queue-full', retryAfterMs: 120000 };
  }
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up/i.test(message)) {
    return { reason: 'remote-connect-failed', retryAfterMs: 600000 };
  }
  return null;
}

export interface RemoteBrowserTierOptions {
  navigationTimeoutMs?: number;
  totalTimeoutMs?: number;
  robotsAllowed?: (url: string) => Promise<'allow' | 'disallow' | 'budget'>;
  resolveHost?: DnsResolver;
  /** Optional TTL-aware DNS resolver seam for subresource caching tests. */
  resolveHostWithTtl?: DnsResolverWithTtl;
  /** Optional max TTL cap for positive subresource DNS cache entries (capped at MAX_SUBRESOURCE_DNS_CACHE_TTL_MS). */
  subresourceDnsCacheTtlMs?: number;
  /** Clock seam for TTL expiry tests. */
  now?: () => number;
  /** Test seam only: production always uses Playwright's CDP connect. */
  connectOverCDP?: (endpoint: string) => Promise<unknown>;
}

/**
 * Per-session SSRF assessor for non-document subresources (`script`,
 * `stylesheet`, `xhr`, `fetch`, etc.):
 * - Deduplicates concurrent DNS lookups for the same hostname.
 * - Caches positive PUBLIC decisions strictly up to min(record TTL, maxTtlMs)
 *   and never caches TTL <= 0.
 * - Caches non-public denials for the remainder of the session (fail closed).
 * - Never caches transient DNS timeout/resolution failures.
 * Navigations (`document`), frames (`sub_frame`), and post-redirect checks
 * MUST bypass this helper and call `assessPublicDestination` directly.
 */
export function createSessionSubresourceAssessor(options: {
  resolveHost?: DnsResolver;
  resolveHostWithTtl?: DnsResolverWithTtl;
  maxTtlMs?: number;
  now?: () => number;
} = {}): (rawUrl: string) => Promise<PublicDestinationDecision> {
  const now = options.now || (() => performance.now());
  const maxTtlRaw = options.maxTtlMs ?? MAX_SUBRESOURCE_DNS_CACHE_TTL_MS;
  const maxTtlMs = Number.isFinite(maxTtlRaw) ? Math.min(MAX_SUBRESOURCE_DNS_CACHE_TTL_MS, Math.max(0, maxTtlRaw)) : MAX_SUBRESOURCE_DNS_CACHE_TTL_MS;
  const positiveCache = new Map<string, { decision: PublicDestinationDecision; expiresAt: number }>();
  const deniedHosts = new Map<string, PublicDestinationDecision>();
  const inFlight = new Map<string, Promise<PublicDestinationDecision>>();

  const resolveWithTtl: DnsResolverWithTtl = options.resolveHostWithTtl
    ? options.resolveHostWithTtl
    : options.resolveHost
      ? async (hostname: string) => {
          // TTL-less resolvers never cache across requests (singleflight only).
          const addresses = await options.resolveHost!(hostname);
          return { addresses, ttlMs: 0 };
        }
      : defaultDnsResolveWithTtl;

  return async (rawUrl: string): Promise<PublicDestinationDecision> => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: 'INVALID_URL' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { allowed: false, reason: 'NON_HTTP_SCHEME', hostname: parsed.hostname };
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!hostname) return { allowed: false, reason: 'INVALID_URL' };
    // IP literals never need DNS or caching.
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
      return assessPublicDestination(rawUrl, options.resolveHost);
    }
    const denied = deniedHosts.get(hostname);
    if (denied) return denied;
    const cached = positiveCache.get(hostname);
    if (cached) {
      if (now() < cached.expiresAt) return cached.decision;
      positiveCache.delete(hostname);
    }
    const existing = inFlight.get(hostname);
    if (existing) return existing;

    const queryStartedAt = now();
    const pending = (async (): Promise<PublicDestinationDecision> => {
      let resolvedTtlMs = 0;
      const decision = await assessPublicDestination(rawUrl, async (host) => {
        const result = await resolveWithTtl(host);
        resolvedTtlMs = Number.isFinite(result.ttlMs) ? Math.max(0, result.ttlMs) : 0;
        return result.addresses;
      });
      if (decision.allowed) {
        const effectiveTtlMs = Math.min(resolvedTtlMs, maxTtlMs);
        const expiresAt = queryStartedAt + effectiveTtlMs;
        if (effectiveTtlMs > 0 && now() < expiresAt) {
          positiveCache.set(hostname, { decision, expiresAt });
        }
      } else if (decision.reason === 'NON_PUBLIC_ADDRESS' || decision.reason === 'NON_PUBLIC_RESOLVED_ADDRESS') {
        deniedHosts.set(hostname, decision);
      }
      return decision;
    })().finally(() => {
      inFlight.delete(hostname);
    });
    inFlight.set(hostname, pending);
    return pending;
  };
}

type RemoteRoute = {
  request: () => { url: () => string; resourceType: () => string };
  abort: () => Promise<unknown>;
  continue: () => Promise<unknown>;
};
type RemotePage = {
  goto: (url: string, opts: unknown) => Promise<{ status?: () => number } | null>;
  waitForTimeout: (ms: number) => Promise<unknown>;
  content: () => Promise<string>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  mouse: { click: (x: number, y: number) => Promise<unknown> };
  on: (event: string, handler: (page: RemotePopupPage) => void) => void;
  url: () => string;
  title: () => Promise<string>;
  frames?: () => Array<{ url: () => string }>;
  close: () => Promise<void>;
};
type RemotePopupPage = {
  url: () => string;
  content: () => Promise<string>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  waitForLoadState: (state: string, opts?: { timeout?: number }) => Promise<void>;
  close: () => Promise<void>;
};
type RemoteCdpSession = {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  detach?: () => Promise<unknown>;
};
type RemoteContext = {
  newPage: () => Promise<RemotePage>;
  route: (pattern: string, handler: (route: RemoteRoute) => Promise<void>) => Promise<void>;
  routeWebSocket?: (pattern: RegExp, handler: (ws: { close: () => Promise<unknown> }) => Promise<void> | void) => Promise<void>;
  newCDPSession?: (page: RemotePage) => Promise<RemoteCdpSession>;
};
type RemoteBrowser = {
  contexts: () => RemoteContext[];
  newContext: () => Promise<RemoteContext>;
  close: () => Promise<void>;
};

/**
 * Attempt the remote Browserless/Chromium tier for one seed with full
 * interaction (scroll + evidence-control clicks + popup capture) and
 * full-document extraction. Never throws. Every Playwright operation is
 * bounded by the remaining tier budget; a connection that succeeds after
 * its race timeout is closed immediately so no session leaks.
 *
 * Soundness:
 * - Only connect/session-setup errors can classify as remote capacity and
 *   defer attempt-free; target navigation/extraction errors are genuine
 *   inspected failures owned by the URL.
 * - Scroll/probe/click/popup/extraction failures and skipped matched
 *   controls fail closed (`incomplete`); they are never swallowed into a
 *   clean `complete-no-match`.
 * - `complete-no-match` reports truthful interaction evidence so the caller
 *   can escalate instead of certifying a clean absence behind unexamined
 *   community controls/links.
 */
export async function attemptRemoteBrowserTier(
  seedUrl: string,
  options: RemoteBrowserTierOptions = {},
): Promise<RemoteBrowserTierOutcome> {
  const config = remoteBrowserTierConfigFromEnv();
  if (!config.enabled) return { kind: 'incomplete', reason: 'disabled' };
  const tierStartedAt = Date.now();
  const totalBudgetMs = options.totalTimeoutMs && options.totalTimeoutMs > 0 ? options.totalTimeoutMs : 120000;
  const deadlineAt = tierStartedAt + totalBudgetMs;
  if (!remoteSemaphore) remoteSemaphore = new RemoteSemaphore(config.concurrency);
  remoteSemaphore.max = config.concurrency;
  const queueWaitMs = Math.min(15000, Math.max(0, deadlineAt - Date.now()));
  const acquired = await remoteSemaphore.acquire(queueWaitMs).catch(() => false);
  if (!acquired) return { kind: 'deferred', reason: 'remote-semaphore-timeout', retryAfterMs: 120000 };
  const bounded = async <T>(pending: Promise<T>): Promise<T> => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('REMOTE_PAGE_TIMEOUT');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('REMOTE_PAGE_TIMEOUT')), remaining);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  let browser: RemoteBrowser | null = null;
  let sessionClosed = false;
  const closeSession = async (): Promise<void> => {
    if (sessionClosed || !browser) return;
    sessionClosed = true;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        browser.close().catch(() => { /* session release best-effort */ }),
        new Promise<void>((resolve) => { closeTimer = setTimeout(resolve, 5000); }),
      ]);
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
    }
  };
  const messageOf = (error: unknown): string => String((error as { message?: unknown } | null)?.message ?? error ?? '');
  const isTierTimeout = (error: unknown): boolean => /REMOTE_PAGE_TIMEOUT/.test(messageOf(error));
  const isPlaywrightNavigationTimeout = (error: unknown): boolean => /Timeout\s+\d+ms exceeded|TimeoutError/i.test(messageOf(error));
  const capacityFromError = (error: unknown): { kind: 'deferred'; reason: string; retryAfterMs: number } | null => {
    const capacity = classifyRemoteCapacityError(messageOf(error));
    return capacity ? { kind: 'deferred', ...capacity } : null;
  };
  try {
    // Connect phase (the ONLY phase whose errors classify as capacity).
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const connectRaceMs = Math.min(config.connectTimeoutMs, Math.max(1000, deadlineAt - Date.now()));
    const connectImpl = options.connectOverCDP
      || ((endpoint: string) => chromium.connectOverCDP(endpoint) as unknown as Promise<RemoteBrowser>);
    const connectPromise = Promise.resolve().then(() => connectImpl(config.endpoint)) as Promise<RemoteBrowser>;
    connectPromise.then((lateBrowser) => {
      if (sessionClosed) {
        void lateBrowser.close().catch(() => { /* late session cleanup */ });
      }
    }).catch(() => { /* rejection handled by race below */ });
    try {
      browser = await Promise.race([
        connectPromise,
        new Promise<never>((_resolve, reject) => {
          connectTimer = setTimeout(() => reject(new Error('REMOTE_CONNECT_TIMEOUT')), connectRaceMs);
        }),
      ]).finally(() => { if (connectTimer) clearTimeout(connectTimer); });
    } catch (error) {
      sessionClosed = true; // late success path closes itself via the .then above
      const message = messageOf(error);
      const capacity = classifyRemoteCapacityError(message) || { reason: 'remote-connect-failed', retryAfterMs: 600000 };
      return { kind: 'deferred', reason: capacity.reason, retryAfterMs: capacity.retryAfterMs };
    }
    if (!browser) return { kind: 'deferred', reason: 'remote-connect-failed', retryAfterMs: 600000 };
    // Session setup phase: still remote-capacity territory, never target work.
    let context: RemoteContext;
    try {
      const existing = typeof browser.contexts === 'function' ? browser.contexts()[0] : null;
      context = existing || await bounded(browser.newContext());
    } catch (error) {
      if (isTierTimeout(error)) return { kind: 'incomplete', reason: 'budget-exhausted' };
      const capacity = capacityFromError(error);
      if (capacity) return capacity;
      return { kind: 'incomplete', reason: 'setup-failed' };
    }
    const assessSubresource = createSessionSubresourceAssessor({
      resolveHost: options.resolveHost,
      resolveHostWithTtl: options.resolveHostWithTtl,
      maxTtlMs: options.subresourceDnsCacheTtlMs,
      now: options.now,
    });
    try {
      await bounded(context.route('**/*', async (route) => {
        try {
          const request = route.request();
          const requestUrl = request.url();
          let parsedUrl: URL;
          try { parsedUrl = new URL(requestUrl); } catch {
            await route.abort().catch(() => { /* settled */ });
            return;
          }
          if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            await route.abort().catch(() => { /* settled */ });
            return;
          }
          const resourceType = typeof request.resourceType === 'function' ? request.resourceType() : '';
          const isSvgImage = resourceType === 'image' && parsedUrl.pathname.toLowerCase().endsWith('.svg');
          if (BLOCKED_SUBRESOURCE_TYPES.has(resourceType) && !isSvgImage) {
            await route.abort().catch(() => { /* settled */ });
            return;
          }
          // Only allowlisted subresources use the short-lived per-session DNS
          // cache. Navigations, sub-frames, and unknown/empty resource types
          // always run a fresh lookup. (Note: Playwright context.route does not
          // fire on server-side HTTP 3xx hops; those remain guarded by
          // Browserless's built-in blocklist and post-load preDest/finalDest/
          // frameDest checks.)
          const dest = CACHEABLE_SUBRESOURCE_TYPES.has(resourceType)
            ? await assessSubresource(requestUrl)
            : await assessPublicDestination(requestUrl, options.resolveHost);
          if (!dest.allowed) { await route.abort().catch(() => { /* settled */ }); return; }
          if (resourceType === 'document' && options.robotsAllowed) {
            const verdict = await options.robotsAllowed(requestUrl);
            if (verdict !== 'allow') { await route.abort().catch(() => { /* settled */ }); return; }
          }
          await route.continue().catch(() => { /* settled */ });
        } catch {
          await route.abort().catch(() => { /* settled */ });
        }
      }));
      if (typeof context.routeWebSocket === 'function') {
        await bounded(context.routeWebSocket(/.*/, async (ws) => {
          await ws.close().catch(() => { /* settled */ });
        }));
      }
    } catch (error) {
      if (isTierTimeout(error)) return { kind: 'incomplete', reason: 'budget-exhausted' };
      const capacity = capacityFromError(error);
      if (capacity) return capacity;
      return { kind: 'incomplete', reason: 'route-guard-unavailable' };
    }
    let page: RemotePage;
    try {
      page = await bounded(context.newPage());
    } catch (error) {
      if (isTierTimeout(error)) return { kind: 'incomplete', reason: 'budget-exhausted' };
      const capacity = capacityFromError(error);
      if (capacity) return capacity;
      return { kind: 'incomplete', reason: 'setup-failed' };
    }
    // Block heavy binary asset URLs inside remote Chromium via CDP
    // `urlPatterns` (path-only WHATWG URLPattern matching) before
    // Fetch.requestPaused crosses the VPS tunnel. Best-effort only:
    // context.route still aborts extensionless image/media/font requests and
    // older Chromium builds that ignore or reject `urlPatterns` fall back
    // cleanly to context.route.
    let cdpSession: RemoteCdpSession | null = null;
    const detachCdpSession = async (): Promise<void> => {
      const session = cdpSession;
      cdpSession = null;
      if (!session?.detach) return;
      let detachTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => session.detach!()).catch(() => { /* best-effort detach */ }),
          new Promise<void>((resolve) => { detachTimer = setTimeout(resolve, 2000); }),
        ]);
      } finally {
        if (detachTimer) clearTimeout(detachTimer);
      }
    };
    if (typeof context.newCDPSession === 'function') {
      try {
        cdpSession = await bounded(context.newCDPSession(page));
        await bounded(cdpSession.send('Network.enable'));
        await bounded(cdpSession.send('Network.setBlockedURLs', {
          urlPatterns: BLOCKED_ASSET_URL_PATTERNS.map(urlPattern => ({ urlPattern, block: true })),
        }));
      } catch {
        await detachCdpSession();
      }
    }
    let interactionFailure: string | null = null;
    const noteInteractionFailure = (reason: string): void => {
      if (!interactionFailure) interactionFailure = reason;
    };
    const popups: RemotePopupPage[] = [];
    try { page.on('popup', (popup) => { popups.push(popup); }); }
    catch { noteInteractionFailure('interaction-probe-failed'); }
    try {
      const navTimeout = Math.max(0, Math.min(
        45000,
        options.navigationTimeoutMs && options.navigationTimeoutMs > 0 ? options.navigationTimeoutMs : 45000,
        deadlineAt - Date.now(),
      ));
      if (navTimeout <= 0) return { kind: 'incomplete', reason: 'budget-exhausted' };
      let gotoResp: { status?: () => number } | null = null;
      try {
        gotoResp = await bounded(page.goto(seedUrl, { waitUntil: 'domcontentloaded', timeout: navTimeout }));
      } catch (error) {
        if (isTierTimeout(error) || isPlaywrightNavigationTimeout(error)) {
          return { kind: 'incomplete', reason: 'goto-timeout' };
        }
        return { kind: 'incomplete', reason: 'goto-failed' };
      }
      const gotoStatus = typeof gotoResp?.status === 'function' ? gotoResp.status() : undefined;
      try {
        await bounded(page.waitForTimeout(1200));
      } catch (error) {
        return {
          kind: 'incomplete',
          reason: isTierTimeout(error) ? 'page-timeout' : 'interaction-failed',
          finalUrl: (() => { try { return page.url(); } catch { return seedUrl; } })(),
        };
      }
      let preFinalUrl = seedUrl;
      try { preFinalUrl = page.url() || seedUrl; } catch { return { kind: 'incomplete', reason: 'page-error' }; }
      const preRemaining = deadlineAt - Date.now();
      if (preRemaining <= 0) return { kind: 'incomplete', reason: 'page-timeout', finalUrl: preFinalUrl };
      const preDest = await assessPublicDestination(preFinalUrl, options.resolveHost, Math.max(1, preRemaining));
      if (!preDest.allowed) return { kind: 'incomplete', reason: 'private-final-url', finalUrl: preFinalUrl };
      // Pre-click snapshot: retain original evidence before any interaction.
      let preHtml = '';
      let preHrefs: string[] = [];
      try {
        preHtml = await bounded(page.content());
        preHrefs = await bounded(page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => (a as HTMLAnchorElement).href)));
      } catch (error) {
        return { kind: 'incomplete', reason: isTierTimeout(error) ? 'page-timeout' : 'extract-failed', finalUrl: preFinalUrl };
      }
      const preSnapshotHit = (): { kind: 'hit'; candidates: DiscordCandidate[]; finalUrl: string; truncated: boolean } | null => {
        const hrefText = preHrefs.join('\n');
        const hrefLimit = 8 * 1024 * 1024;
        const hrefBudget = Math.max(0, hrefLimit - hrefText.length);
        const html = preHtml.slice(0, hrefBudget);
        const truncated = hrefText.length > hrefLimit || preHtml.length > html.length;
        const text = `${hrefText.slice(0, hrefLimit)}\n${html}`;
        const candidates = extractDiscordCandidates(text, 'CREATOR_WEBSITES', preFinalUrl)
          .filter(candidate => candidate.nativeInviteCode);
        return candidates.length ? { kind: 'hit', candidates, finalUrl: preFinalUrl, truncated } : null;
      };
      // Interaction pass: scroll, then probe and click up to 3 matched
      // evidence controls. Every failure is recorded; none are swallowed
      // into a clean completion.
      let interactiveEvidence = false;
      let matchingCount = 0;
      let interactionTimedOut = false;
      try {
        await bounded(page.evaluate(() => window.scrollTo(0, document.body?.scrollHeight || 0)));
        await bounded(page.waitForTimeout(700));
      } catch (error) {
        if (isTierTimeout(error)) {
          interactionTimedOut = true;
          noteInteractionFailure('page-timeout');
        } else {
          noteInteractionFailure('scroll-failed');
        }
      }
      let targets: Array<{ x: number; y: number }> = [];
      if (!interactionTimedOut) {
        try {
          const probe = await bounded(page.evaluate(() => {
            const controls = [...document.querySelectorAll('a,button,[role="button"]')]
              .filter(el => {
                const btn = el as HTMLButtonElement;
                if (btn.type === 'submit' || btn.type === 'reset') return false;
                if (el.hasAttribute('download')) return false;
                return /discord|community|join|sign up|register/i.test(
                  ((el as HTMLElement).textContent || '') + ' ' + (el.getAttribute('aria-label') || ''),
                );
              });
            const clickable = controls
              .map(el => {
                const r = (el as HTMLElement).getBoundingClientRect();
                const x = r.x + r.width / 2;
                const y = r.y + r.height / 2;
                const valid = Number.isFinite(x) && Number.isFinite(y)
                  && r.width > 0 && r.height > 0 && x > 0 && y > 0;
                return valid ? { x, y } : null;
              })
              .filter((t): t is { x: number; y: number } => t !== null);
            return { matchingCount: controls.length, clickableCount: clickable.length, targets: clickable.slice(0, 3) };
          }));
          if (!probe || typeof probe !== 'object') throw new Error('probe-invalid');
          const rawMatching = Number((probe as { matchingCount?: unknown }).matchingCount);
          const rawClickable = Number((probe as { clickableCount?: unknown }).clickableCount);
          if (!Number.isFinite(rawMatching) || rawMatching < 0 || !Number.isFinite(rawClickable) || rawClickable < 0) {
            throw new Error('probe-invalid');
          }
          matchingCount = Math.floor(rawMatching);
          const clickableCount = Math.floor(rawClickable);
          const rawTargets = Array.isArray((probe as { targets?: unknown }).targets)
            ? (probe as { targets: unknown[] }).targets
            : [];
          targets = rawTargets.slice(0, 3).map(t => {
            const rec = (t || {}) as { x?: unknown; y?: unknown };
            const x = Number(rec.x);
            const y = Number(rec.y);
            return Number.isFinite(x) && Number.isFinite(y) && x > 0 && y > 0 ? { x, y } : null;
          }).filter((t): t is { x: number; y: number } => t !== null);
          if (matchingCount > 0) interactiveEvidence = true;
          // Matched-but-unclickable/offscreen controls, controls beyond the
          // click cap, or missing target coordinates all leave community
          // controls unexamined: fail closed unless an invite was found.
          if (matchingCount !== clickableCount || matchingCount > 3 || targets.length < Math.min(clickableCount, 3)) {
            noteInteractionFailure('controls-unexamined');
          }
        } catch (error) {
          if (isTierTimeout(error)) {
            interactionTimedOut = true;
            noteInteractionFailure('page-timeout');
          } else {
            noteInteractionFailure('interaction-probe-failed');
          }
        }
      }
      for (const t of targets) {
        if (interactionTimedOut) break;
        try {
          await bounded(page.mouse.click(t.x, t.y));
        } catch (error) {
          if (isTierTimeout(error)) {
            interactionTimedOut = true;
            noteInteractionFailure('page-timeout');
            break;
          }
          noteInteractionFailure('interaction-failed');
        }
        try {
          await bounded(page.waitForTimeout(1000));
        } catch (error) {
          if (isTierTimeout(error)) {
            interactionTimedOut = true;
            noteInteractionFailure('page-timeout');
            break;
          }
          noteInteractionFailure('interaction-failed');
        }
      }
      // Popup documents opened by clicks: extract before closing. Any
      // popup extraction failure also fails closed (the popup may hold the
      // invite) unless an invite is recovered elsewhere.
      const popupTexts: string[] = [];
      let popupOverflow = false;
      for (const popup of [...popups]) {
        if (interactionTimedOut) {
          noteInteractionFailure('page-timeout');
          break;
        }
        try {
          try {
            await bounded(popup.waitForLoadState('domcontentloaded', { timeout: 10000 }));
          } catch (error) {
            if (isTierTimeout(error)) throw error;
            noteInteractionFailure('popup-extraction-failed');
          }
          const pUrl = popup.url();
          if (pUrl && pUrl !== 'about:blank') popupTexts.push(pUrl);
          const pHtml = await bounded(popup.content());
          if (pHtml) popupTexts.push(pHtml);
          const pHrefs = await bounded(popup.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => (a as HTMLAnchorElement).href)));
          popupTexts.push(...pHrefs);
          if (popupTexts.join('\n').length > 1024 * 1024) {
            popupOverflow = true;
            popupTexts.splice(0, popupTexts.length);
          }
        } catch (error) {
          if (isTierTimeout(error)) {
            interactionTimedOut = true;
            noteInteractionFailure('page-timeout');
          } else {
            noteInteractionFailure('popup-extraction-failed');
          }
        } finally {
          // Bound popup cleanup so a stalled close cannot hang the tier.
          let popupCloseTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.resolve().then(() => popup.close()).catch(() => { /* popup close best-effort */ }),
              new Promise<void>((resolve) => { popupCloseTimer = setTimeout(resolve, 3000); }),
            ]);
          } finally {
            if (popupCloseTimer) clearTimeout(popupCloseTimer);
          }
        }
      }
      let finalUrl = preFinalUrl;
      try { finalUrl = page.url() || preFinalUrl; } catch { /* keep pre-click URL */ }
      if (interactionTimedOut) {
        return preSnapshotHit() || { kind: 'incomplete', reason: 'page-timeout', finalUrl };
      }
      const finalRemaining = deadlineAt - Date.now();
      if (finalRemaining <= 0) {
        return preSnapshotHit() || { kind: 'incomplete', reason: 'page-timeout', finalUrl };
      }
      const finalDest = await assessPublicDestination(finalUrl, options.resolveHost, Math.max(1, finalRemaining));
      if (!finalDest.allowed) return { kind: 'incomplete', reason: 'private-final-url', finalUrl };
      const frames = (page.frames?.() || []).slice(0, 20);
      for (const frame of frames) {
        const frameUrl = frame.url();
        if (!frameUrl || frameUrl === 'about:blank') continue;
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          return preSnapshotHit() || { kind: 'incomplete', reason: 'page-timeout', finalUrl };
        }
        const frameDest = await assessPublicDestination(frameUrl, options.resolveHost, Math.max(1, remaining));
        if (!frameDest.allowed) return { kind: 'incomplete', reason: 'private-frame-url', finalUrl };
      }
      let html = '';
      let hrefs: string[] = [];
      try {
        html = await bounded(page.content());
        hrefs = await bounded(page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => (a as HTMLAnchorElement).href)));
      } catch (error) {
        return preSnapshotHit()
          || { kind: 'incomplete', reason: isTierTimeout(error) ? 'page-timeout' : 'extract-failed', finalUrl };
      }
      let title = '';
      try {
        title = await bounded(page.title());
      } catch (error) {
        if (isTierTimeout(error)) {
          return preSnapshotHit() || { kind: 'incomplete', reason: 'page-timeout', finalUrl };
        }
        noteInteractionFailure('extract-failed');
      }
      const preHit = preSnapshotHit();
      if (looksLikeBotWall(title, html)) return preHit || { kind: 'bot-wall', finalUrl };
      const popupJoined = popupTexts.join('\n').slice(0, 1024 * 1024);
      const preHrefTextRaw = preHrefs.join('\n');
      const finalHrefTextRaw = [...hrefs, popupJoined].join('\n');
      const TOTAL_TEXT_BUDGET = 8 * 1024 * 1024;
      const hrefTruncated = preHrefTextRaw.length + finalHrefTextRaw.length > TOTAL_TEXT_BUDGET;
      const preHrefText = preHrefTextRaw.slice(0, Math.min(preHrefTextRaw.length, TOTAL_TEXT_BUDGET));
      const finalHrefText = finalHrefTextRaw.slice(0, Math.max(0, TOTAL_TEXT_BUDGET - preHrefText.length));
      const htmlBudget = Math.max(0, TOTAL_TEXT_BUDGET - preHrefText.length - finalHrefText.length);
      const preHtmlSlice = preHtml.slice(0, htmlBudget);
      const htmlSlice = html.slice(0, Math.max(0, htmlBudget - preHtmlSlice.length));
      const truncated = hrefTruncated || popupOverflow
        || preHtml.length > preHtmlSlice.length || html.length > htmlSlice.length;
      const candidates = [
        ...extractDiscordCandidates(`${preHrefText}\n${preHtmlSlice}`, 'CREATOR_WEBSITES', preFinalUrl),
        ...extractDiscordCandidates(`${finalHrefText}\n${htmlSlice}`, 'CREATOR_WEBSITES', finalUrl),
      ].filter(candidate => candidate.nativeInviteCode);
      if (candidates.length > 0) return { kind: 'hit', candidates, finalUrl, truncated };
      if (gotoStatus !== undefined && gotoStatus >= 400 && gotoStatus !== 404 && gotoStatus !== 410) {
        return { kind: 'incomplete', reason: `http-${gotoStatus}`, finalUrl };
      }
      if (truncated) return { kind: 'incomplete', reason: 'truncated', finalUrl };
      if (interactionFailure) return { kind: 'incomplete', reason: interactionFailure, finalUrl };
      const snapshotCommunityLinks = hasCommunityLinkEvidence([...preHrefs, ...hrefs]);
      return {
        kind: 'complete-no-match',
        finalUrl,
        interactiveEvidence: interactiveEvidence || snapshotCommunityLinks,
      };
    } finally {
      await detachCdpSession();
      let pageCloseTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          page.close().catch(() => { /* page close is best-effort */ }),
          new Promise<void>((resolve) => { pageCloseTimer = setTimeout(resolve, 5000); }),
        ]);
      } finally {
        if (pageCloseTimer) clearTimeout(pageCloseTimer);
      }
    }
  } catch (error) {
    if (isTierTimeout(error)) return { kind: 'incomplete', reason: 'page-timeout' };
    return { kind: 'incomplete', reason: 'page-error' };
  } finally {
    await closeSession();
    remoteSemaphore.release();
  }
}
