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
 * connection-establishment failures against the Browserless endpoint —
 * never to target-site navigation errors (those are genuine inspection
 * failures owned by the target, not remote capacity).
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
type RemoteContext = {
  newPage: () => Promise<RemotePage>;
  route: (pattern: string, handler: (route: RemoteRoute) => Promise<void>) => Promise<void>;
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
  try {
    // Connect phase (the ONLY phase whose errors classify as capacity).
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const connectRaceMs = Math.min(config.connectTimeoutMs, Math.max(1000, deadlineAt - Date.now()));
    const connectPromise = chromium.connectOverCDP(config.endpoint) as unknown as Promise<RemoteBrowser>;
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
      const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
      const capacity = classifyRemoteCapacityError(message) || { reason: 'remote-connect-failed', retryAfterMs: 600000 };
      return { kind: 'deferred', reason: capacity.reason, retryAfterMs: capacity.retryAfterMs };
    }
    if (!browser) return { kind: 'deferred', reason: 'remote-connect-failed', retryAfterMs: 600000 };
    const context = (typeof browser.contexts === 'function' && browser.contexts()[0])
      ? browser.contexts()[0]
      : await bounded(browser.newContext());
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
    const page: RemotePage = await bounded(context.newPage());
    const popups: RemotePopupPage[] = [];
    try { page.on('popup', (popup) => { popups.push(popup); }); } catch { /* popup capture best-effort */ }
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
      } catch {
        return { kind: 'incomplete', reason: 'goto-failed' };
      }
      const gotoStatus = typeof gotoResp?.status === 'function' ? gotoResp.status() : undefined;
      await bounded(page.waitForTimeout(1200)).catch(() => { /* settle best-effort */ });
      const preFinalUrl = page.url();
      const preRemaining = deadlineAt - Date.now();
      if (preRemaining <= 0) return { kind: 'incomplete', reason: 'budget-exhausted', finalUrl: preFinalUrl };
      const preDest = await assessPublicDestination(preFinalUrl, options.resolveHost, Math.max(1, preRemaining));
      if (!preDest.allowed) return { kind: 'incomplete', reason: 'private-final-url', finalUrl: preFinalUrl };
      // Pre-click snapshot: retain original evidence before any interaction.
      let preHtml = '';
      let preHrefs: string[] = [];
      try {
        preHtml = await bounded(page.content());
        preHrefs = await bounded(page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => (a as HTMLAnchorElement).href)));
      } catch {
        return { kind: 'incomplete', reason: 'extract-failed', finalUrl: preFinalUrl };
      }
      // Interaction pass: scroll, then click up to 3 evidence controls.
      let matchingCount = 0;
      try {
        await bounded(page.evaluate(() => window.scrollTo(0, document.body?.scrollHeight || 0))).catch(() => { /* scroll best-effort */ });
        await bounded(page.waitForTimeout(700)).catch(() => { /* settle best-effort */ });
        matchingCount = await bounded(page.evaluate(() => [...document.querySelectorAll('a,button,[role="button"]')]
          .filter(el => {
            const btn = el as HTMLButtonElement;
            if (btn.type === 'submit' || btn.type === 'reset') return false;
            if (el.hasAttribute('download')) return false;
            return /discord|community|join|sign up|register/i.test(((el as HTMLElement).textContent || '') + ' ' + (el.getAttribute('aria-label') || ''));
          }).length)).catch(() => 0);
        const targets = await bounded(page.evaluate(() => [...document.querySelectorAll('a,button,[role="button"]')]
          .filter(el => {
            const btn = el as HTMLButtonElement;
            if (btn.type === 'submit' || btn.type === 'reset') return false;
            if (el.hasAttribute('download')) return false;
            return /discord|community|join|sign up|register/i.test(((el as HTMLElement).textContent || '') + ' ' + (el.getAttribute('aria-label') || ''));
          })
          .slice(0, 3)
          .map(el => { const r = (el as HTMLElement).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })
          .filter(t => t.x > 0 && t.y > 0))).catch(() => [] as Array<{ x: number; y: number }>);
        for (const t of targets) {
          await bounded(page.mouse.click(t.x, t.y)).catch(() => { /* click best-effort */ });
          await bounded(page.waitForTimeout(1000)).catch(() => { /* settle best-effort */ });
        }
      } catch { /* interaction is additive; extraction below is authoritative */ }
      // Popup documents opened by clicks: extract before closing.
      const popupTexts: string[] = [];
      let popupOverflow = false;
      for (const popup of popups) {
        try {
          await bounded(popup.waitForLoadState('domcontentloaded', { timeout: 10000 })).catch(() => { /* best-effort */ });
          const pUrl = popup.url();
          if (pUrl && pUrl !== 'about:blank') popupTexts.push(pUrl);
          const pHtml = await bounded(popup.content()).catch(() => '');
          if (pHtml) popupTexts.push(pHtml);
          const pHrefs = await bounded(popup.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => (a as HTMLAnchorElement).href))).catch(() => [] as string[]);
          popupTexts.push(...pHrefs);
          if (popupTexts.join('\n').length > 1024 * 1024) { popupOverflow = true; popupTexts.splice(0, popupTexts.length); }
        } catch { /* popup extraction best-effort */ }
        await popup.close().catch(() => { /* popup close best-effort */ });
      }
      const finalUrl = page.url() || preFinalUrl;
      const finalRemaining = deadlineAt - Date.now();
      if (finalRemaining <= 0) return { kind: 'incomplete', reason: 'budget-exhausted', finalUrl };
      const finalDest = await assessPublicDestination(finalUrl, options.resolveHost, Math.max(1, finalRemaining));
      if (!finalDest.allowed) return { kind: 'incomplete', reason: 'private-final-url', finalUrl };
      const frames = (page.frames?.() || []).slice(0, 20);
      for (const frame of frames) {
        const frameUrl = frame.url();
        if (!frameUrl || frameUrl === 'about:blank') continue;
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) return { kind: 'incomplete', reason: 'budget-exhausted', finalUrl };
        const frameDest = await assessPublicDestination(frameUrl, options.resolveHost, Math.max(1, remaining));
        if (!frameDest.allowed) return { kind: 'incomplete', reason: 'private-frame-url', finalUrl };
      }
      let html = '';
      let hrefs: string[] = [];
      try {
        html = await bounded(page.content());
        hrefs = await bounded(page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => (a as HTMLAnchorElement).href)));
      } catch {
        return { kind: 'incomplete', reason: 'extract-failed', finalUrl };
      }
      const title = await bounded(page.title()).catch(() => '');
      if (looksLikeBotWall(title, html)) return { kind: 'bot-wall', finalUrl };
      const popupJoined = popupTexts.join('\n').slice(0, 1024 * 1024);
      const popupTruncated = popupOverflow;
      const hrefText = [...preHrefs, ...hrefs, popupJoined].join('\n');
      const htmlBudget = Math.max(0, 8 * 1024 * 1024 - hrefText.length - preHtml.length);
      const truncated = html.length > htmlBudget || popupTruncated || preHtml.length > htmlBudget;
      const candidates = [
        ...extractDiscordCandidates(`${preHrefs.join('\n')}\n${preHtml.slice(0, htmlBudget)}`, 'CREATOR_WEBSITES', preFinalUrl),
        ...extractDiscordCandidates(`${popupTexts.join('\n')}\n${html.slice(0, htmlBudget)}`, 'CREATOR_WEBSITES', finalUrl),
      ].filter(candidate => candidate.nativeInviteCode);
      if (candidates.length > 0) return { kind: 'hit', candidates, finalUrl, truncated };
      if (gotoStatus !== undefined && gotoStatus >= 400 && gotoStatus !== 404 && gotoStatus !== 410) {
        return { kind: 'incomplete', reason: `http-${gotoStatus}`, finalUrl };
      }
      if (truncated) return { kind: 'incomplete', reason: 'truncated', finalUrl };
      if (typeof matchingCount === 'number' && matchingCount > 3) {
        return { kind: 'incomplete', reason: 'controls-unexamined', finalUrl };
      }
      return { kind: 'complete-no-match', finalUrl, interactiveEvidence: false };
    } finally {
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
    const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
    if (/REMOTE_PAGE_TIMEOUT/.test(message)) return { kind: 'incomplete', reason: 'page-timeout' };
    return { kind: 'incomplete', reason: 'page-error' };
  } finally {
    await closeSession();
    remoteSemaphore.release();
  }
}
