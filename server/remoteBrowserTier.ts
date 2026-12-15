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
 */
import { assessPublicDestination, type DnsResolver } from './publicDestination';
import { extractDiscordCandidates, type DiscordCandidate } from './discordCandidates';
import type { LightweightTierOutcome } from './browserCommunityFallback';

export type RemoteBrowserTierOutcome = LightweightTierOutcome;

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
  const remoteConfigured = String(env.BROWSERLESS_WS_URL || '').trim().length > 0
    || String(env.BROWSERLESS_BASE_URL || '').trim().length > 0;
  return !remoteConfigured;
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

/** Classify remote-capacity failures (cooldown/waking/queue/connect) as
 * attempt-free deferrals with a bounded retry hint. */
export function classifyRemoteCapacityError(message: string): { reason: string; retryAfterMs: number } | null {
  if (/409|machine_cooldown|cooldown/i.test(message)) {
    const secs = /(\d+)\s*(?:seconds|second|sec|s)\b/i.exec(message)?.[1];
    const parsed = secs ? Number.parseInt(secs, 10) : NaN;
    return { reason: 'machine-cooldown', retryAfterMs: Number.isFinite(parsed) ? Math.min(3600000, Math.max(60000, parsed * 1000)) : 600000 };
  }
  if (/503|waking|wake|temporarily unavailable/i.test(message)) {
    return { reason: 'machine-waking', retryAfterMs: 120000 };
  }
  if (/429|too many requests|queue.*full|concurrency/i.test(message)) {
    return { reason: 'remote-queue-full', retryAfterMs: 120000 };
  }
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|connect/i.test(message)) {
    return { reason: 'remote-connect-failed', retryAfterMs: 600000 };
  }
  return null;
}

export interface RemoteBrowserTierOptions {
  navigationTimeoutMs?: number;
  totalTimeoutMs?: number;
  robotsAllowed?: (url: string) => Promise<'allow' | 'disallow' | 'budget'>;
  resolveHost?: DnsResolver;
}

/**
 * Attempt the remote Browserless/Chromium tier for one seed with full
 * interaction (scroll + evidence-control clicks + popup capture) and
 * full-document extraction. Never throws.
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
  let browser: { contexts: () => Array<{ newPage: () => Promise<unknown>; route: (p: string, h: (r: { request: () => { url: () => string; resourceType: () => string }; abort: () => Promise<unknown>; continue: () => Promise<unknown> }) => Promise<void>) => Promise<void> }>; newContext: () => Promise<{ newPage: () => Promise<unknown>; route: (p: string, h: (r: { request: () => { url: () => string; resourceType: () => string }; abort: () => Promise<unknown>; continue: () => Promise<unknown> }) => Promise<void>) => Promise<void> }>; close: () => Promise<void> } | null = null;
  try {
    const playwright = await import('playwright');
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      browser = await Promise.race([
        (playwright as { chromium: { connectOverCDP: (url: string) => Promise<unknown> } }).chromium.connectOverCDP(config.endpoint),
        new Promise<never>((_resolve, reject) => {
          connectTimer = setTimeout(() => reject(new Error('REMOTE_CONNECT_TIMEOUT')), config.connectTimeoutMs);
        }),
      ]).finally(() => { if (connectTimer) clearTimeout(connectTimer); }) as typeof browser;
    } catch (error) {
      const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
      const capacity = classifyRemoteCapacityError(message) || { reason: 'remote-connect-failed', retryAfterMs: 600000 };
      return { kind: 'deferred', reason: capacity.reason, retryAfterMs: capacity.retryAfterMs };
    }
    if (!browser) return { kind: 'deferred', reason: 'remote-connect-failed', retryAfterMs: 600000 };
    const context = (typeof browser.contexts === 'function' && browser.contexts()[0])
      ? browser.contexts()[0] as {
          newPage: () => Promise<{
            goto: (url: string, opts: unknown) => Promise<unknown>;
            waitForTimeout: (ms: number) => Promise<unknown>;
            content: () => Promise<string>;
            evaluate: <T>(fn: () => T) => Promise<T>;
            mouse: { click: (x: number, y: number) => Promise<unknown> };
            on: (event: string, handler: (page: { url: () => string }) => void) => void;
            url: () => string;
            title: () => Promise<string>;
            frames?: () => Array<{ url: () => string }>;
            close: () => Promise<void>;
          }>;
          route: (pattern: string, handler: (route: { request: () => { url: () => string; resourceType: () => string }; abort: () => Promise<unknown>; continue: () => Promise<unknown> }) => Promise<void>) => Promise<void>;
        }
      : await browser.newContext() as never;
    await bounded(context.route('**/*', async (route) => {
      try {
        const request = route.request();
        const dest = await assessPublicDestination(request.url(), options.resolveHost);
        if (!dest.allowed) { await route.abort().catch(() => { /* settled */ }); return; }
        const resourceType = typeof request.resourceType === 'function' ? request.resourceType() : '';
        if (resourceType === 'document' && options.robotsAllowed) {
          const verdict = await options.robotsAllowed(request.url());
          if (verdict !== 'allow') { await route.abort().catch(() => { /* settled */ }); return; }
        }
        await route.continue().catch(() => { /* settled */ });
      } catch {
        await route.abort().catch(() => { /* settled */ });
      }
    }));
    const page = await bounded(context.newPage());
    const popupUrls: string[] = [];
    try { page.on('popup', (popup) => { try { popupUrls.push(popup.url()); } catch { /* ignore */ } }); } catch { /* popup capture best-effort */ }
    try {
      const navTimeout = Math.max(0, Math.min(
        45000,
        options.navigationTimeoutMs && options.navigationTimeoutMs > 0 ? options.navigationTimeoutMs : 45000,
        deadlineAt - Date.now(),
      ));
      if (navTimeout <= 0) return { kind: 'deferred', reason: 'budget-exhausted', retryAfterMs: 60000 };
      try {
        await bounded(page.goto(seedUrl, { waitUntil: 'domcontentloaded', timeout: navTimeout }));
      } catch (error) {
        const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
        const capacity = classifyRemoteCapacityError(message);
        if (capacity) return { kind: 'deferred', reason: capacity.reason, retryAfterMs: capacity.retryAfterMs };
        return { kind: 'incomplete', reason: 'goto-failed' };
      }
      await bounded(page.waitForTimeout(1200)).catch(() => { /* settle best-effort */ });
      const finalUrl = page.url();
      const finalDest = await assessPublicDestination(finalUrl, options.resolveHost);
      if (!finalDest.allowed) return { kind: 'incomplete', reason: 'private-final-url', finalUrl };
      // Interaction pass: scroll, then click up to 3 evidence controls.
      let clicked = 0;
      try {
        await page.evaluate(() => window.scrollTo(0, document.body?.scrollHeight || 0)).catch(() => { /* scroll best-effort */ });
        await bounded(page.waitForTimeout(700)).catch(() => { /* settle best-effort */ });
        const targets = await bounded(page.evaluate(() => [...document.querySelectorAll('a,button,[role="button"]')]
          .filter(el => /discord|community|join|sign up|register/i.test(((el as HTMLElement).textContent || '') + ' ' + (el.getAttribute('aria-label') || '')))
          .slice(0, 3)
          .map(el => { const r = (el as HTMLElement).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })
          .filter(t => t.x > 0 && t.y > 0))).catch(() => [] as Array<{ x: number; y: number }>);
        for (const t of targets as Array<{ x: number; y: number }>) {
          await page.mouse.click(t.x, t.y).catch(() => { /* click best-effort */ });
          clicked++;
          await bounded(page.waitForTimeout(1000)).catch(() => { /* settle best-effort */ });
        }
      } catch { /* interaction is additive; extraction below is authoritative */ }
      const html = await bounded(page.content()).catch(() => '');
      const hrefs = await bounded(page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => (a as HTMLAnchorElement).href))).catch(() => [] as string[]);
      const title = await page.title().catch(() => '');
      if (looksLikeBotWall(title, html)) return { kind: 'bot-wall', finalUrl };
      const hrefText = [...hrefs, ...popupUrls].join('\n');
      const htmlBudget = Math.max(0, 8 * 1024 * 1024 - hrefText.length);
      const truncated = html.length > htmlBudget;
      const text = `${hrefText}\n${html.slice(0, htmlBudget)}`;
      const candidates = extractDiscordCandidates(text, 'CREATOR_WEBSITES', finalUrl)
        .filter(candidate => candidate.nativeInviteCode);
      if (candidates.length > 0) return { kind: 'hit', candidates, finalUrl, truncated };
      if (truncated) return { kind: 'incomplete', reason: 'truncated', finalUrl };
      return { kind: 'complete-no-match', finalUrl, interactiveEvidence: clicked > 0 };
    } finally {
      await page.close().catch(() => { /* page close is best-effort */ });
    }
  } catch (error) {
    const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
    const capacity = classifyRemoteCapacityError(message);
    if (capacity) return { kind: 'deferred', reason: capacity.reason, retryAfterMs: capacity.retryAfterMs };
    if (/REMOTE_PAGE_TIMEOUT/.test(message)) return { kind: 'incomplete', reason: 'page-timeout' };
    return { kind: 'incomplete', reason: 'page-error' };
  } finally {
    if (browser) await browser.close().catch(() => { /* session release best-effort */ });
    remoteSemaphore.release();
  }
}
