/**
 * Phase 1 admission routing (browser-acquisition architecture, 2026-12-14).
 *
 * Pure, conservative, fail-open routing of a candidate URL BEFORE any
 * inspection resource is spent. Three routes:
 *
 * - REJECT_CLEARLY_UNRELATED: deterministic unrelated destinations (app
 *   stores, reference/documentation hosts, Spotify app pages) with NO
 *   positive signal. Skipped entirely: no static fetch, no render, no
 *   retry ownership. Discovery evidence is preserved by the caller.
 * - STATIC_ONLY: inspected statically (incl. HTTP redirect resolution and
 *   the existing full-HTML/embedded-content extraction) but NEVER escalated
 *   to a browser tier. Covers binary/document files (PDFs measure zero
 *   recoverable invites via rendering), social profile hosts measured to
 *   yield no invites under any engine (login walls), generic shorteners
 *   (opaque destinations resolved by the static redirect follow), news
 *   article paths without positive signals, and low-priority/no-context
 *   URLs.
 * - BROWSER_ELIGIBLE: everything else, including all creator-owned sites
 *   and link-in-bio / community platforms.
 *
 * Guard precedence (highest first, conflicts resolve conservatively):
 *   1. Binary/document URLs are STATIC_ONLY even when creator-canonical:
 *      a PDF cannot contain a clickable invite a renderer recovers better
 *      than text extraction, and measured rendering yields zero links.
 *   2. Measured-zero-yield social hosts are STATIC_ONLY even when
 *      creator-linked.
 *   3. Explicit caller positive signals (creator-canonical host, community
 *      path/host hint, trusted context match, redirect wrapper) force
 *      BROWSER_ELIGIBLE and override auth/payment, REJECT, and STATIC_ONLY
 *      below. A creator site linking TO an unrelated destination never
 *      taints the creator site itself: routing is strictly per-URL.
 *   3b. Structural auth/SSO and payment/checkout surfaces are STATIC_ONLY
 *      even on community/broker host families (e.g. whop.com/checkout/* vs
 *      whop.com/<group>, sso.ftmo.com/auth/...).
 *   3c. Host-family guards (link-hub / community-platform / broker families)
 *      force BROWSER_ELIGIBLE and override REJECT/STATIC_ONLY below.
 *   4. REJECT only for the deterministic unrelated families with no
 *      positive signal. Generic shopping/gaming/unknown domains are never
 *      rejected on URL shape alone (cannot be determined pre-fetch).
 *   5. STATIC_ONLY demotions (shorteners, news paths, low priority without
 *      context).
 *   6. Default BROWSER_ELIGIBLE (fail-open on parse errors/missing data).
 *
 * This module performs no I/O. Callers wire REJECT behind the existing
 * relevance-enforcement flag until production enablement is approved.
 */
import { FORM_HOSTS, isNonTradingReferenceOrApplicationUrl } from './acquisitionRelevance';

export type AdmissionRoute = 'REJECT_CLEARLY_UNRELATED' | 'STATIC_ONLY' | 'BROWSER_ELIGIBLE';

export const ADMISSION_ROUTING_POLICY_VERSION = 'admission-routing-v2';

export interface AdmissionRouteInput {
  url: string;
  source?: string;
  /** Trusted-source trading-context match (creator-linked, about/description evidence). */
  contextMatches?: boolean;
  /** Host (or registrable domain) is the creator's own website. */
  creatorCanonical?: boolean;
  /** Strong community evidence in host/path (caller-derived). */
  communityHint?: boolean;
  /** URL arrived via a redirect wrapper (needs acquisition to resolve). */
  wrapperPresent?: boolean;
  /** Acquisition priority (url_state scale, default 100). */
  priority?: number;
}

export interface AdmissionRouteDecision {
  route: AdmissionRoute;
  reason: string;
  policyVersion: string;
}

/** Binary/document extensions that must never enter a browser tier. */
const BINARY_EXTENSIONS = new Set([
  'pdf', 'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar',
  'dmg', 'pkg', 'deb', 'rpm', 'exe', 'msi', 'apk', 'ipa', 'bin', 'iso', 'img',
  'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'odt', 'ods', 'odp', 'rtf', 'epub',
  'mp3', 'wav', 'flac', 'ogg', 'mp4', 'mov', 'avi', 'mkv', 'webm', 'm4v', 'wma',
]);

/** Social hosts measured (2026-12-14) to yield zero Discord invites under
 * every engine (static, lightweight, Chromium): login/bot walls. Static
 * inspection + redirect resolution only. Deliberately NOT youtube.com:
 * channel pages are a first-class creator surface inspected elsewhere. */
const STATIC_ONLY_SOCIAL_HOSTS = new Set([
  'instagram.com', 'www.instagram.com',
  'tiktok.com', 'www.tiktok.com',
  'x.com', 'www.x.com', 'twitter.com', 'www.twitter.com',
  'facebook.com', 'www.facebook.com', 'fb.com', 'www.fb.com', 'm.facebook.com',
]);

const LINK_HUB_HOSTS = new Set([
  'linktr.ee', 'www.linktr.ee', 'beacons.ai', 'www.beacons.ai', 'bio.link', 'www.bio.link',
  'solo.to', 'www.solo.to', 'campsite.bio', 'www.campsite.bio', 'lnk.bio', 'www.lnk.bio',
  'stan.store', 'www.stan.store', 'carrd.co', 'www.carrd.co',
]);

const COMMUNITY_PLATFORM_HOSTS = new Set([
  'skool.com', 'www.skool.com', 'whop.com', 'www.whop.com',
  'circle.so', 'www.circle.so', 'patreon.com', 'www.patreon.com',
]);

const BROKER_LABELS = new Set([
  'binance', 'degiro', 'coinbase', 'kraken', 'bybit', 'etoro', 'fortuneo',
  'ftmo', 'tradingview', 'ctrader', 'metatrader',
]);

/** Structural auth/SSO and payment/checkout signals (subdomain prefix or path
 * segment). Scoped to static-only (never blanket-reject): community hosts like
 * whop.com/<group> remain BROWSER_ELIGIBLE while whop.com/checkout/plan_* and
 * sso.ftmo.com/auth/... stop entering browser retry loops. */
const AUTH_HOST_PREFIX_RE = /^(?:sso|login|auth|signin|accounts?)\./i;
const AUTH_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|sso|oauth2?|auth|ap\/signin)(?:\/|\?|$)/i;
const PAYMENT_HOST_PREFIX_RE = /^(?:checkout|pay|billing)\./i;
const PAYMENT_PLATFORM_HOSTS = new Set(['paypal.com', 'checkout.stripe.com', 'buy.stripe.com']);
const PAYMENT_PATH_RE = /(?:^|\/)(?:checkout|check-out|pay|payment|billing|invoice|webscr)(?:\/|\?|$)/i;

/** Deterministic unrelated app/content destinations. Spotify app pages
 * carry no embeddable invite surface; play/app stores likewise. Matched
 * only after positive-signal guards have had their chance to override. */
const CLEARLY_UNRELATED_HOSTS = new Set([
  'open.spotify.com', 'play.spotify.com',
  'play.google.com', 'apps.apple.com', 'itunes.apple.com',
  'apps.microsoft.com', 'chromewebstore.google.com', 'addons.mozilla.org',
]);

const SHORTENER_HOST_RE = /(^|\.)(bit\.ly|tinyurl\.com|t\.co|goo\.gl|lc\.cx|is\.gd|cutt\.ly|rebrand\.ly|shorturl\.at|tr\.ee|dub\.sh|amzn\.to|sjv\.io)$/;

const NEWS_ARTICLE_PATH = /(?:\/|^)(?:news|articles?|blog|press|media|stories|story|insights?|opinion)(?:\/|$|[?#])/i;

/** Priority below this with no context match demotes to static-only.
 * url_state priority defaults to 100; the value is a relative rank. */
export const LOW_PRIORITY_THRESHOLD = 50;

function parseUrl(raw: string): URL | null {
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
}

/** True for URLs whose path names a binary/document payload. Query strings
 * and fragments never count; extension match is on the final path segment.
 * The segment is percent-decoded (bounded, fail-soft) so encoded spellings
 * like /report%2Epdf cannot bypass the guard. */
export function isBinaryOrDocumentUrl(raw: string): boolean {
  const parsed = parseUrl(raw);
  if (!parsed) return false;
  let decodedPath = parsed.pathname;
  try { decodedPath = decodeURIComponent(parsed.pathname); } catch { /* keep raw path */ }
  const lastSegment = decodedPath.split('/').filter(Boolean).pop() || '';
  const dot = lastSegment.lastIndexOf('.');
  if (dot < 0) return false;
  return BINARY_EXTENSIONS.has(lastSegment.slice(dot + 1).toLowerCase());
}

/** Exact-or-subdomain match for platform families (tenant sites such as
 * creator.carrd.co receive the same guard as the bare platform host). */
function hostMatchesFamily(host: string, bases: ReadonlySet<string>): boolean {
  if (bases.has(host)) return true;
  for (const base of bases) {
    if (host.endsWith(`.${base}`)) return true;
  }
  return false;
}

function isBrokerHost(host: string): boolean {
  const labels = host.split('.');
  return labels.length >= 2 && BROKER_LABELS.has(labels[labels.length - 2]);
}

function isFormSurface(host: string, pathname: string): boolean {
  if (host === 'docs.google.com') return pathname === '/forms' || pathname.startsWith('/forms/');
  return FORM_HOSTS.has(host) || hostMatchesFamily(host, new Set(['forms.gle', 'typeform.com']));
}

export function classifyAdmissionRoute(input: AdmissionRouteInput): AdmissionRouteDecision {
  const decision = (route: AdmissionRoute, reason: string): AdmissionRouteDecision => (
    { route, reason, policyVersion: ADMISSION_ROUTING_POLICY_VERSION }
  );
  try {
    const raw = String(input?.url || '');
    if (!raw.trim()) return decision('BROWSER_ELIGIBLE', 'missing-url:fail-open-eligible');
    const parsed = parseUrl(raw);
    if (!parsed) return decision('BROWSER_ELIGIBLE', 'unparseable-url:fail-open-eligible');
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
    if (!host) return decision('BROWSER_ELIGIBLE', 'missing-host:fail-open-eligible');
    const fullHost = parsed.hostname.toLowerCase();
    // Decode pathname once (fail-soft) so percent-encoded auth/payment/news
    // segments (e.g. /%6c%6fgin, /%70ay) cannot bypass structural guards.
    let decodedPath = parsed.pathname;
    try { decodedPath = decodeURIComponent(parsed.pathname); } catch { /* keep raw path */ }

    // 1. Binary/document payloads never enter a browser tier.
    if (isBinaryOrDocumentUrl(raw)) {
      return decision('STATIC_ONLY', 'binary-document:never-browser');
    }
    // 2. Measured zero-yield social hosts: static + redirect resolution only.
    if (STATIC_ONLY_SOCIAL_HOSTS.has(fullHost) || STATIC_ONLY_SOCIAL_HOSTS.has(host)) {
      return decision('STATIC_ONLY', 'social-profile-host:static-only-measured-zero-yield');
    }
    // 3. Explicit caller positive signals force eligibility and override
    // auth/payment, REJECT, and STATIC_ONLY below.
    if (input.creatorCanonical) return decision('BROWSER_ELIGIBLE', 'creator-canonical:guard');
    if (input.communityHint) return decision('BROWSER_ELIGIBLE', 'community-hint:guard');
    if (input.contextMatches) return decision('BROWSER_ELIGIBLE', 'context-match:guard');
    if (input.wrapperPresent) return decision('BROWSER_ELIGIBLE', 'redirect-wrapper:needs-acquisition');
    // 3b. Structural auth/SSO and payment/checkout surfaces: static-only even on
    // broker/community host families (e.g. whop.com/checkout/plan_* vs whop.com/<group>,
    // sso.ftmo.com/auth/...). Non-auth/non-checkout community paths stay eligible.
    if (AUTH_HOST_PREFIX_RE.test(host) || AUTH_PATH_RE.test(decodedPath)) {
      return decision('STATIC_ONLY', 'auth-sso:static-only');
    }
    if (PAYMENT_HOST_PREFIX_RE.test(host)
      || hostMatchesFamily(host, PAYMENT_PLATFORM_HOSTS)
      || PAYMENT_PATH_RE.test(decodedPath)) {
      return decision('STATIC_ONLY', 'payment-checkout:static-only');
    }
    // 3c. Host-family guards override REJECT/STATIC_ONLY below.
    if (hostMatchesFamily(host, LINK_HUB_HOSTS) || hostMatchesFamily(fullHost, LINK_HUB_HOSTS)) {
      return decision('BROWSER_ELIGIBLE', 'link-hub-family:guard');
    }
    if (hostMatchesFamily(host, COMMUNITY_PLATFORM_HOSTS) || hostMatchesFamily(fullHost, COMMUNITY_PLATFORM_HOSTS)) {
      return decision('BROWSER_ELIGIBLE', 'community-platform-family:guard');
    }
    if (isBrokerHost(host)) return decision('BROWSER_ELIGIBLE', 'broker-family:guard');

    // 4. Deterministic unrelated destinations, no positive signal present.
    if (CLEARLY_UNRELATED_HOSTS.has(fullHost)
      || CLEARLY_UNRELATED_HOSTS.has(host)
      || isNonTradingReferenceOrApplicationUrl(parsed.toString())) {
      return decision('REJECT_CLEARLY_UNRELATED', 'deterministic-unrelated-destination:no-positive-signal');
    }
    // 5. Static-only demotions (reusing FORM_HOSTS from acquisitionRelevance.ts).
    if (isFormSurface(host, decodedPath)) {
      return decision('STATIC_ONLY', 'form-surface:static-only');
    }
    if (SHORTENER_HOST_RE.test(host)) {
      return decision('STATIC_ONLY', 'shortener:static-redirect-resolution-only');
    }
    if (NEWS_ARTICLE_PATH.test(decodedPath) && !/\/hc\/[^/]+\/articles(?:\/|$)/i.test(decodedPath)) {
      return decision('STATIC_ONLY', 'news-article-path:static-only');
    }
    if (typeof input.priority === 'number' && Number.isFinite(input.priority)
      && input.priority < LOW_PRIORITY_THRESHOLD) {
      return decision('STATIC_ONLY', 'low-priority-no-context:static-only');
    }
    // 6. Fail-open default.
    return decision('BROWSER_ELIGIBLE', 'default-eligible:fail-open');
  } catch {
    return decision('BROWSER_ELIGIBLE', 'classifier-error:fail-open-eligible');
  }
}
