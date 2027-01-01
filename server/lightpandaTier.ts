/**
 * Lightpanda lightweight tier (Phase 3 pipeline position 3, local).
 *
 * Sits between Moli and remote Browserless: absorbs residual JavaScript/DOM
 * workload locally so the scarce remote Chromium tier is reserved for
 * interactive cases. Lightpanda supports a single CDP browser context, so
 * pages share one context (each attempt still gets its own page). Completion
 * semantics mirror the Moli tier outcome taxonomy (structurally identical
 * `LightweightTierOutcome` from browserCommunityFallback).
 *
 * SSRF note: a context route guard is installed fail-closed (the tier
 * returns `route-guard-unavailable` without it) and re-resolves + validates
 * every request at interception time via assessPublicDestination (mixed
 * public/private answers rejected); the governed caller assesses the seed
 * before escalation and final/frame URLs are revalidated after navigation.
 * Residual window: unlike the Moli/Chromium paths there is no IP-pinning
 * egress proxy for the Lightpanda daemon (no verified daemon proxy flag to
 * wire), so a rebinding flip between the guard's resolution and the
 * daemon's own resolution cannot be fully excluded the way pinning excludes
 * it. Production images attempt fail-open installation of the daemon
 * (Dockerfile download, silently skipped on failure) and container startup
 * launches it whenever the binary is present, so on deployments where the
 * install succeeded this tier is live — pair such deployments with
 * daemon-level egress pinning when available.
 * Env kill-switch: LIGHTPANDA_ENABLED=false/0/off/no/disabled.
 */
import { assessPublicDestination, type DnsResolver } from './publicDestination';
import { chromium } from 'playwright';
import { extractDiscordCandidates, type DiscordCandidate } from './discordCandidates';
import { hasCommunityLinkEvidence } from './multilingualCommunityLexicon';

export type LightpandaTierOutcome =
  | { kind: 'hit'; candidates: DiscordCandidate[]; finalUrl: string; truncated: boolean }
  | { kind: 'complete-no-match'; finalUrl: string; interactiveEvidence: boolean }
  | { kind: 'incomplete'; reason: string; finalUrl?: string }
  | { kind: 'transient-failure'; reason: string }
  | { kind: 'bot-wall'; finalUrl?: string }
  | { kind: 'deferred'; reason: string; retryAfterMs?: number };

export interface LightpandaTierConfig {
  enabled: boolean;
  cdpUrl: string;
  concurrency: number;
  pageTimeoutMs: number;
  connectTimeoutMs: number;
}

export function lightpandaTierConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LightpandaTierConfig {
  const flag = String(env.LIGHTPANDA_ENABLED ?? '').trim().toLowerCase();
  const enabled = !(flag === 'false' || flag === '0' || flag === 'off' || flag === 'no' || flag === 'disabled');
  const concRaw = Number.parseInt(String(env.LIGHTPANDA_CONCURRENCY || ''), 10);
  const concurrency = Number.isFinite(concRaw) ? Math.min(8, Math.max(1, concRaw)) : 4;
  const timeoutRaw = Number.parseInt(String(env.LIGHTPANDA_PAGE_TIMEOUT_MS || ''), 10);
  const pageTimeoutMs = Number.isFinite(timeoutRaw) ? Math.min(120000, Math.max(5000, timeoutRaw)) : 30000;
  return {
    enabled,
    cdpUrl: String(env.LIGHTPANDA_CDP_URL || 'http://127.0.0.1:9222').trim() || 'http://127.0.0.1:9222',
    concurrency,
    pageTimeoutMs,
    connectTimeoutMs: 3000,
  };
}

class LightpandaSemaphore {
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

let lightpandaConnectBlockedUntil = 0;
const LIGHTPANDA_CONNECT_BLOCK_MS = 60000;
let lightpandaSemaphore: LightpandaSemaphore | null = null;
let lightpandaBrowserPromise: Promise<unknown> | null = null;
let lightpandaContextPromise: Promise<unknown> | null = null;
let lightpandaRouteGuardReady = false;
const lightpandaPageOptions = new WeakMap<object, LightpandaTierOptions>();
let lightpandaCurrentOptions: LightpandaTierOptions = {};
/** Attempts currently holding a page from the shared Lightpanda browser.
 * Stalled cleanup must not close the connection while sibling pages are
 * still inspecting; retirement is deferred until the last lease drains. */
let lightpandaActiveLeases = 0;
let lightpandaRetireRequested = false;
let lightpandaDrainWaiters: Array<() => void> = [];

function waitForLightpandaDrain(): Promise<void> {
  if (lightpandaActiveLeases === 0) return Promise.resolve();
  return new Promise<void>(resolve => { lightpandaDrainWaiters.push(resolve); });
}

function resetLightpandaCache(): void {
  lightpandaRetireRequested = false;
  const pending = lightpandaBrowserPromise;
  lightpandaBrowserPromise = null;
  lightpandaContextPromise = null;
  lightpandaRouteGuardReady = false;
  const waiters = lightpandaDrainWaiters.splice(0);
  for (const wake of waiters) wake();
  void pending?.then((browser) => {
    try { void (browser as { close?: () => Promise<void> }).close?.(); } catch { /* cache reset only */ }
  }).catch(() => { /* ignore */ });
}

function looksLikeBotWall(title: string, html: string): boolean {
  if (/cloudflare|just a moment|attention required|verify you are (a )?human|checking your browser/i.test(title)) return true;
  return html.length < 8000
    && /cloudflare|just a moment|attention required|verify you are|enable javascript and cookies|challenge-platform/i.test(html.slice(0, 8000));
}

export interface LightpandaTierOptions {
  navigationTimeoutMs?: number;
  totalTimeoutMs?: number;
  robotsAllowed?: (url: string) => Promise<'allow' | 'disallow' | 'budget'>;
  resolveHost?: DnsResolver;
}

export function isLightpandaTierCoolingDown(nowMs: number = Date.now()): boolean {
  return nowMs < lightpandaConnectBlockedUntil;
}

/**
 * Attempt the Lightpanda tier for one seed. Never throws; page-level
 * failures never reset the shared daemon connection (only connection
 * failures do).
 */
export async function attemptLightpandaTier(
  seedUrl: string,
  options: LightpandaTierOptions = {},
): Promise<LightpandaTierOutcome> {
  const config = lightpandaTierConfigFromEnv();
  if (!config.enabled) return { kind: 'incomplete', reason: 'disabled' };
  if (Date.now() < lightpandaConnectBlockedUntil) return { kind: 'transient-failure', reason: 'cooldown' };
  const tierStartedAt = Date.now();
  const totalBudgetMs = options.totalTimeoutMs && options.totalTimeoutMs > 0
    ? options.totalTimeoutMs
    : config.pageTimeoutMs + 15000;
  const deadlineAt = tierStartedAt + totalBudgetMs + config.connectTimeoutMs;
  if (!lightpandaSemaphore) lightpandaSemaphore = new LightpandaSemaphore(config.concurrency);
  lightpandaSemaphore.max = config.concurrency;
  const queueWaitMs = Math.min(15000, Math.max(0, deadlineAt - Date.now()));
  const acquired = await lightpandaSemaphore.acquire(queueWaitMs).catch(() => false);
  if (!acquired) return { kind: 'incomplete', reason: 'semaphore-timeout' };
  if (Date.now() < lightpandaConnectBlockedUntil) {
    lightpandaSemaphore.release();
    return { kind: 'transient-failure', reason: 'cooldown' };
  }
  // A stalled sibling cleanup marks the shared connection for retirement.
  // Wait for its leases to drain (bounded) before creating a page that would
  // be closed with the old generation.
  if (lightpandaRetireRequested) {
    const waitMs = Math.min(5000, Math.max(0, deadlineAt - Date.now()));
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drained = waitMs > 0 && await Promise.race([
      waitForLightpandaDrain().then(() => true),
      new Promise<boolean>(resolve => { drainTimer = setTimeout(() => resolve(false), waitMs); }),
    ]).finally(() => { if (drainTimer) clearTimeout(drainTimer); });
    if (!drained) {
      lightpandaSemaphore.release();
      return { kind: 'incomplete', reason: 'browser-retire-timeout' };
    }
    // The drain may have been woken by a sibling connection failure, which
    // resets the cache and only then sets the cooldown: recheck it before
    // reconnecting, or this attempt would immediately retry a down daemon.
    if (Date.now() < lightpandaConnectBlockedUntil) {
      lightpandaSemaphore.release();
      return { kind: 'transient-failure', reason: 'cooldown' };
    }
    if (lightpandaRetireRequested) resetLightpandaCache();
  }
  lightpandaCurrentOptions = options;
  const bounded = async <T>(pending: Promise<T>): Promise<T> => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('LIGHTPANDA_PAGE_TIMEOUT');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('LIGHTPANDA_PAGE_TIMEOUT')), remaining);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  let leaseHeld = false;
  let pageCleanupIncomplete = false;
  try {
    if (!lightpandaBrowserPromise) {
      lightpandaBrowserPromise = chromium.connectOverCDP(config.cdpUrl) as Promise<unknown>;
    }
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const browser = await Promise.race([
      lightpandaBrowserPromise,
      new Promise<never>((_resolve, reject) => {
        connectTimer = setTimeout(() => reject(new Error('LIGHTPANDA_CONNECT_TIMEOUT')), config.connectTimeoutMs);
      }),
    ]).finally(() => { if (connectTimer) clearTimeout(connectTimer); }) as {
      newContext: () => Promise<unknown>;
      contexts: () => unknown[];
    };
    lightpandaActiveLeases++;
    leaseHeld = true;
    if (!lightpandaContextPromise) {
      // Lightpanda supports a single browser context: create once, share.
      // A rejected setup must not poison the cache: clear it so the next
      // attempt can retry against the still-healthy browser connection.
      lightpandaContextPromise = (async () => {
        const existing = typeof browser.contexts === 'function' ? browser.contexts()[0] : null;
        return existing || await browser.newContext();
      })().catch((error) => {
        lightpandaContextPromise = null;
        throw error;
      });
    }
    const context = await bounded(lightpandaContextPromise) as {
      newPage: () => Promise<{
        goto: (url: string, opts: unknown) => Promise<unknown>;
        waitForTimeout: (ms: number) => Promise<unknown>;
        content: () => Promise<string>;
        evaluate: <T>(fn: () => T) => Promise<T>;
        url: () => string;
        title: () => Promise<string>;
        frames?: () => Array<{ url: () => string }>;
        route: (pattern: string, handler: (route: {
          request: () => { url: () => string; resourceType: () => string };
          abort: () => Promise<unknown>;
          continue: () => Promise<unknown>;
        }) => Promise<void>) => Promise<void>;
        on: (event: string, handler: (page: unknown) => void) => void;
        close: () => Promise<void>;
      }>;
      route: (pattern: string, handler: (route: {
        request: () => { url: () => string; resourceType: () => string };
        abort: () => Promise<unknown>;
        continue: () => Promise<unknown>;
      }) => Promise<void>) => Promise<void>;
    };
    const page = await bounded(context.newPage());
    try {
      // Context-wide guard with per-page dispatch: popup/new-tab first
      // requests are covered too, and each attempt's options are selected
      // by originating page (registered below + on popup events). Fail
      // closed when interception cannot be installed at all.
      lightpandaPageOptions.set(page, options);
      try { page.on('popup', (popup: unknown) => { lightpandaPageOptions.set(popup as object, options); }); } catch { /* popup registration best-effort */ }
      if (!lightpandaRouteGuardReady) {
        try {
          await bounded(context.route('**/*', async (route) => {
            try {
              const request = route.request();
              let pageOptions = lightpandaCurrentOptions;
              try {
                const framePage = (request as unknown as { frame?: () => { page?: () => object } }).frame?.().page?.();
                if (framePage) pageOptions = lightpandaPageOptions.get(framePage) || pageOptions;
              } catch { /* fall back to current attempt options */ }
              const dest = await assessPublicDestination(request.url(), pageOptions.resolveHost);
              if (!dest.allowed) { await route.abort().catch(() => { /* settled */ }); return; }
              const resourceType = typeof request.resourceType === 'function' ? request.resourceType() : '';
              if (resourceType === 'document' && pageOptions.robotsAllowed) {
                const verdict = await pageOptions.robotsAllowed(request.url());
                if (verdict !== 'allow') { await route.abort().catch(() => { /* settled */ }); return; }
              }
              await route.continue().catch(() => { /* settled */ });
            } catch {
              await route.abort().catch(() => { /* settled */ });
            }
          }));
          lightpandaRouteGuardReady = true;
        } catch {
          return { kind: 'incomplete', reason: 'route-guard-unavailable' };
        }
      }
      const navTimeout = Math.max(0, Math.min(
        config.pageTimeoutMs,
        options.navigationTimeoutMs && options.navigationTimeoutMs > 0 ? options.navigationTimeoutMs : config.pageTimeoutMs,
        deadlineAt - Date.now(),
      ));
      if (navTimeout <= 0) return { kind: 'incomplete', reason: 'budget-exhausted' };
      let gotoStatus: number | undefined;
      try {
        const gotoResp = await bounded(page.goto(seedUrl, { waitUntil: 'domcontentloaded', timeout: navTimeout })) as { status?: () => number } | null;
        gotoStatus = typeof gotoResp?.status === 'function' ? gotoResp.status() : undefined;
      } catch (error) {
        const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
        if (/Target page, context or browser has been closed|Connection closed|browser has been closed|Protocol error/i.test(message)) throw error;
        return { kind: 'transient-failure', reason: 'goto-timeout' };
      }
      try {
        await bounded(page.waitForTimeout(1200));
      } catch (error) {
        const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
        if (/LIGHTPANDA_PAGE_TIMEOUT/.test(message)) throw error;
      }
      const finalUrl = page.url();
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
      let title = '';
      try {
        title = await bounded(page.title());
      } catch (error) {
        const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
        if (/LIGHTPANDA_PAGE_TIMEOUT/.test(message)) throw error;
        title = '';
      }
      if (looksLikeBotWall(title, html)) return { kind: 'bot-wall', finalUrl };
      const hrefText = hrefs.join('\n');
      const htmlBudget = Math.max(0, 8 * 1024 * 1024 - hrefText.length);
      const truncated = html.length > htmlBudget;
      const text = `${hrefText}\n${html.slice(0, htmlBudget)}`;
      const candidates = extractDiscordCandidates(text, 'CREATOR_WEBSITES', finalUrl)
        .filter(candidate => candidate.nativeInviteCode);
      if (candidates.length > 0) return { kind: 'hit', candidates, finalUrl, truncated };
      if (gotoStatus !== undefined && gotoStatus >= 400 && gotoStatus !== 404 && gotoStatus !== 410) {
        return { kind: 'incomplete', reason: `http-${gotoStatus}`, finalUrl };
      }
      if (truncated) return { kind: 'incomplete', reason: 'truncated', finalUrl };
      let interactiveEvidence = false;
      try {
        interactiveEvidence = (await bounded(page.evaluate(() => {
          const controls = [...document.querySelectorAll('button,[role="button"],a')];
          return controls.some(el => /discord|community|join|sign up|register/i.test(((el as HTMLElement).textContent || '') + ' ' + (el.getAttribute('aria-label') || '')));
        }))) === true;
      } catch (error) {
        const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
        if (/LIGHTPANDA_PAGE_TIMEOUT/.test(message)) throw error;
        // Controls could not be examined: fail closed instead of certifying
        // a clean absence from an incomplete interaction probe.
        return { kind: 'incomplete', reason: 'interaction-probe-failed', finalUrl };
      }
      return {
        kind: 'complete-no-match',
        finalUrl,
        interactiveEvidence: interactiveEvidence || hasCommunityLinkEvidence(hrefs),
      };
    } finally {
      // Bound cleanup so a stalled CDP close cannot hold the semaphore slot.
      // If the close cannot finish, retire the shared connection: the page is
      // still alive in the single shared context and must not accumulate.
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => page.close()).catch(() => { pageCleanupIncomplete = true; }),
          new Promise<void>(resolve => {
            closeTimer = setTimeout(() => { pageCleanupIncomplete = true; resolve(); }, 3000);
          }),
        ]);
      } finally {
        if (closeTimer) clearTimeout(closeTimer);
      }
    }
  } catch (error) {
    const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
    if (/Target page, context or browser has been closed|Connection closed|browser has been closed|Protocol error|ECONNREFUSED|ECONNRESET|socket hang up|LIGHTPANDA_CONNECT_TIMEOUT/i.test(message)) {
      resetLightpandaCache();
      lightpandaConnectBlockedUntil = Date.now() + LIGHTPANDA_CONNECT_BLOCK_MS;
      return { kind: 'transient-failure', reason: 'connect-failed' };
    }
    if (/LIGHTPANDA_PAGE_TIMEOUT/.test(message)) return { kind: 'transient-failure', reason: 'page-timeout' };
    return { kind: 'incomplete', reason: 'page-error' };
  } finally {
    // Retire a connection whose page cleanup stalled, but only when every
    // sibling page lease has drained; closing it earlier aborts unrelated
    // inspections that share the single Lightpanda browser.
    if (pageCleanupIncomplete) lightpandaRetireRequested = true;
    if (leaseHeld) {
      lightpandaActiveLeases = Math.max(0, lightpandaActiveLeases - 1);
      if (lightpandaActiveLeases === 0 && lightpandaRetireRequested) resetLightpandaCache();
    }
    lightpandaSemaphore.release();
  }
}
