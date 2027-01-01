import { createHash } from 'node:crypto';
import type { SiteInspectionRow, upsertSiteInspection } from './dbCore';
import { canonicalSiteIdentity, type SiteIdentity } from './siteIdentity';

/** Persistence seam for global site-inspection dedup. Production uses the
 * site_inspections / creator_site_links tables; tests inject an in-memory
 * fake. All methods are best-effort at call sites: any failure falls back
 * to crawling exactly as before (fail open toward inspection). */
export interface SiteInspectionStore {
  read(identities: string[]): Promise<SiteInspectionRow[]>;
  write(row: Parameters<typeof upsertSiteInspection>[0]): Promise<void>;
  recordLinks(channelId: string, links: Array<{ siteIdentity: string; sourceSurface: string; sourceUrl: string }>): Promise<void>;
}

/** Freshness windows grounded in established roadmap semantics (never
 * invented): 30 days matches COMMUNITY_FRESHNESS_INTERVAL_EXPIRED
 * (communityRecovery.ts), 24 hours matches the HIGH_CREATOR_ACTIVITY
 * reactivation cooldown scale for retryable failures. */
export const SITE_INSPECTION_FRESH_TTL_MS = 30 * 24 * 60 * 60_000;
export const SITE_INSPECTION_RETRYABLE_FAILURE_TTL_MS = 24 * 60 * 60_000;
export const SITE_INSPECTION_POLICY_VERSION = 'site-inspection-cache-v1';

/** Durable cache->queue claim handshake (E2). Rows written with candidates
 * start PENDING; the queue flips them to CLAIMED once admission committed
 * (candidates either persist+claim or are globally discarded), or DISCARDED
 * when an execution explicitly discards the candidates. NONE marks
 * candidate-free rows where no handshake is needed. PENDING rows are never
 * reusable: a crash/quota window between cache write and admission forces a
 * recrawl that re-admits idempotently instead of silently losing discovery. */
export const SITE_INSPECTION_CLAIM_STATUS = {
  NONE: 'NONE',
  PENDING: 'PENDING',
  CLAIMED: 'CLAIMED',
  DISCARDED: 'DISCARDED',
} as const;
export type SiteInspectionClaimStatus = typeof SITE_INSPECTION_CLAIM_STATUS[keyof typeof SITE_INSPECTION_CLAIM_STATUS];

/** Minimal structural view of a site_inspections row (DB mapping lives in
 * dbCore.ts). Candidates/observations are the raw crawl outputs:
 * ownership is always re-inferred per borrower, never stored. */
export interface CachedSiteInspection {
  siteIdentity: string;
  identityTier: string;
  canonicalUrl: string;
  finalUrl: string | null;
  outcome: string;
  retryable: boolean;
  httpStatus: number | null;
  failureClass: string;
  detail: string;
  payloadChecksum: string | null;
  candidates: Array<Record<string, unknown>>;
  observations: Array<Record<string, unknown>>;
  /** Platform-community evidence observed by the original crawl. Replayed on
   * cache hits so a borrow cannot turn a community into "no community found". */
  communityIntents?: Array<Record<string, unknown>>;
  renderedCovered: boolean;
  lastObservedAt: string | null;
  /** Recording channel for same-owner candidate recovery; null on legacy rows. */
  sourceChannelId?: string | null;
  /** Claim handshake state; absent/unknown is treated as not-claimable
   * (fail closed) whenever candidates are present. */
  claimStatus?: string | null;
  /** Per-channel unclaimed candidates (migration 150). Non-empty means the
   * row is PENDING for at least one recording channel and is never reusable
   * as borrowed coverage. */
  pendingClaims?: Record<string, Array<Record<string, unknown>>>;
  /** Site-fact provenance. `coverageBorrowable: false` marks a terminal
   * country-rejected crawl whose unclaimed discoveries were discarded: other
   * creators must recrawl rather than borrow FOUND coverage and miss them. */
  provenance?: Record<string, unknown>;
}

export interface BorrowedSiteInspection {
  /** The covering row with candidates explicitly stripped: the borrow result
   * is candidate-free at the API boundary so no future caller can reintroduce
   * cross-creator candidate propagation through `borrowed.row.candidates`. */
  row: CachedSiteInspection;
  /** Borrowed observations reuse the cached outcome verbatim — including
   * PARTIALLY_INSPECTED and ACQUISITION_FAILED — so downstream retry and
   * freshness policy treats a borrow exactly like a fresh crawl with the
   * same result. Existing maxAttempts/terminal safeguards terminate
   * repeated borrows of still-failing sites.
   * Cross-creator invariant: borrows carry coverage observations ONLY.
   * Cached discovery candidates are never returned here and must never be
   * merged into another creator's investigation. */
  observations: Array<Record<string, unknown>>;
  /** Same-owner candidate recovery (E3): populated ONLY when the borrower is
   * the row's recording channel (`sourceChannelId`). The caller feeds these
   * through the normal admission path (persist -> global claim -> validation),
   * so ownership and validation still decide; cross-creator borrows always
   * receive an empty list. */
  recoveredCandidates: Array<Record<string, unknown>>;
  /** Site-level platform-community evidence from the cached inspection.
   * Extraction-only: it never becomes an invite or a registry claim. */
  communityIntents: Array<Record<string, unknown>>;
}

const ageMs = (lastObservedAt: string | null, nowMs: number): number | null => {
  const parsed = lastObservedAt ? Date.parse(lastObservedAt) : NaN;
  return Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : null;
};

/** Whether a cached site inspection may be reused instead of crawling.
 * Borrows never refresh last_observed_at (only real crawls upsert), so a
 * popular site cannot pin a stale row fresh forever: it expires on the
 * original crawl's clock and the next borrower recrawls. */
export function isSiteInspectionReusable(row: CachedSiteInspection | null | undefined, nowMs: number = Date.now()): boolean {
  if (!row || !row.siteIdentity) return false;
  // A redirect-limit failure inspected no page and deliberately owns no retry
  // work, so an identical static refetch cannot complete. It is still
  // incomplete coverage, not a conclusive fact about the destination: a later
  // inspection must be able to recrawl and reach the normal rendered-
  // escalation decision (a browser can follow JS/meta navigation the static
  // follower never saw). Keep the pre-existing 24h window instead of letting
  // the non-retryable bit promote it to the 30-day clean TTL.
  const redirectLimitIncomplete = row.outcome === 'ACQUISITION_FAILED'
    && row.failureClass === 'REDIRECT_LIMIT';
  // A country-rejected crawl discarded this channel's unclaimed candidates
  // without admitting them. Its FOUND observations are still fresh, but they
  // must not become borrowed coverage for an allowed creator: the invite is
  // available and only a real recrawl can re-admit it under the new owner.
  if (row.provenance?.coverageBorrowable === false) return false;
  // PENDING is never reusable, even when a later writer replaced the row-level
  // candidate array: the per-channel pending map still owns unclaimed
  // discoveries that must be recovered before anyone borrows this coverage.
  if (row.claimStatus === SITE_INSPECTION_CLAIM_STATUS.PENDING) return false;
  if (row.pendingClaims && Object.values(row.pendingClaims).some(candidates => Array.isArray(candidates) && candidates.length > 0)) return false;
  const hasCandidates = Array.isArray(row.candidates) && row.candidates.length > 0;
  if (hasCandidates) {
    // Write-invariant repair gate (E1): a negative row that still carries
    // candidates contradicts itself. Never reuse it; a recrawl repairs the
    // aggregate outcome on write.
    if (row.outcome !== 'FOUND') return false;
    // Durable claim handshake (E2): a FOUND row with unclaimed candidates is
    // not reusable until admission committed. Same-owner recovery handles the
    // recording channel separately; everyone else recrawls.
    if (row.claimStatus !== SITE_INSPECTION_CLAIM_STATUS.CLAIMED && row.claimStatus !== SITE_INSPECTION_CLAIM_STATUS.DISCARDED) return false;
  }
  const age = ageMs(row.lastObservedAt, nowMs);
  if (age === null) return false;
  // Trust-level TTL (E4): retryable rows and partial-coverage rows keep the
  // short 24h window regardless of outcome — retryable negatives,
  // interaction-gap FOUND rows, unresolved required gaps, and redirect-limit
  // failures must never pin 30-day "freshness" to incomplete coverage.
  if (row.retryable === true || row.outcome === 'PARTIALLY_INSPECTED' || redirectLimitIncomplete) {
    return age <= SITE_INSPECTION_RETRYABLE_FAILURE_TTL_MS;
  }
  return age <= SITE_INSPECTION_FRESH_TTL_MS;
}

/** True only when this channel has recoverable unclaimed candidates on the
 * row: either its own migration-150 pending entry, or a legacy single-owner
 * PENDING row. A pending map for other channels never grants candidate
 * recovery to a borrower, and final CLAIMED/DISCARDED rows are not replayed. */
export function hasSameOwnerPendingCandidates(
  row: CachedSiteInspection | null | undefined,
  channelId?: string | null,
): boolean {
  if (!row || !channelId) return false;
  const pendingClaims = row.pendingClaims && typeof row.pendingClaims === 'object' ? row.pendingClaims : {};
  const pendingChannels = Object.keys(pendingClaims);
  const own = pendingClaims[channelId];
  if (Array.isArray(own) && own.length > 0) return true;
  if (pendingChannels.length > 0) return false;
  return row.claimStatus !== SITE_INSPECTION_CLAIM_STATUS.CLAIMED
    && row.claimStatus !== SITE_INSPECTION_CLAIM_STATUS.DISCARDED
    && typeof row.sourceChannelId === 'string'
    && row.sourceChannelId === channelId
    && Array.isArray(row.candidates)
    && row.candidates.length > 0;
}

/** Builds the borrower's per-creator observations from a cached row. The
 * requested/root URLs and observedAt reflect THIS inspection (fresh audit
 * trail); outcome, retryable, failure class, telemetry, and the cached
 * final URL are site-facts carried over. Required flags are preserved
 * verbatim: the borrowing call has identical structure to the original, so
 * retry attribution matches a fresh crawl. Provenance marks the borrow so
 * crawled vs reused evidence stays distinguishable downstream.
 * Cross-creator candidates are deliberately excluded; only this channel's
 * unclaimed pending-map entry may be recovered by the caller. */
export function buildBorrowedSiteInspection(
  row: CachedSiteInspection,
  borrower: { requestedUrl: string; surface: string; required: boolean; wrapperUrl?: string; observedAt: string; channelId?: string },
): BorrowedSiteInspection {
  const rawObservations = Array.isArray(row.observations) ? row.observations : [];
  const targetKey = normalizeCoverageKey(borrower.requestedUrl);
  // Multi-path clean rows merge observations from distinct seeds (e.g. /a and
  // /b). Replay only the observations matching the requested URL so a borrow
  // for /a never reports visiting /b or borrows /b's finalUrl/timestamp. Fall
  // back to the full array when no observation matches directly (e.g. legacy
  // rows or cross-path FOUND borrows).
  const matchedObservations = targetKey
    ? rawObservations.filter(item => {
        if (!item || typeof item !== 'object') return false;
        const source = item as Record<string, unknown>;
        return [source.requestedUrl, source.rootUrl, source.finalUrl].some(
          candidate => typeof candidate === 'string' && normalizeCoverageKey(candidate) === targetKey,
        );
      })
    : [];
  const selectedObservations = matchedObservations.length > 0 ? matchedObservations : rawObservations;
  const hasMatchedPath = matchedObservations.length > 0;
  const observations = selectedObservations.map(item => {
    const source = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const sourceFinalUrl = typeof source.finalUrl === 'string' && source.finalUrl.length > 0
      ? source.finalUrl
      : undefined;
    const sourceObservedAt = typeof source.observedAt === 'string' && source.observedAt.length > 0
      ? source.observedAt
      : undefined;
    return {
      ...source,
      requestedUrl: borrower.requestedUrl,
      rootUrl: borrower.requestedUrl,
      finalUrl: sourceFinalUrl ?? (typeof row.finalUrl === 'string' ? row.finalUrl : source.finalUrl),
      wrapperUrl: borrower.wrapperUrl ?? source.wrapperUrl,
      surface: borrower.surface,
      // Each observation keeps its own required flag (static seeds are
      // non-required, rendered escalations required): the borrowing call
      // has identical structure to the original, so retry attribution
      // matches a fresh crawl exactly.
      required: typeof source.required === 'boolean' ? source.required : borrower.required,
      observedAt: borrower.observedAt,
      siteCacheHit: true,
      siteIdentity: row.siteIdentity,
      siteObservedAt: hasMatchedPath ? (sourceObservedAt ?? row.lastObservedAt) : row.lastObservedAt,
    };
  });
  // Same-owner candidate recovery (E3): candidates flow back ONLY to the
  // channel that recorded them. Migration 150 keeps one pending list per
  // channel, so a site rewritten by another creator still returns exactly this
  // channel's unclaimed discoveries. Ownership is re-inferred and the global
  // claim still decides during normal admission; cross-creator borrowers stay
  // candidate-free by construction. Legacy rows (no pending map) fall back to
  // the single sourceChannelId pair.
  const pendingClaims = row.pendingClaims && typeof row.pendingClaims === 'object' ? row.pendingClaims : {};
  const hasPendingMap = Object.keys(pendingClaims).length > 0;
  const ownPending = typeof borrower.channelId === 'string' && borrower.channelId
    ? pendingClaims[borrower.channelId]
    : undefined;
  const legacyOwnCandidates = !hasPendingMap &&
    typeof borrower.channelId === 'string' && borrower.channelId.length > 0 &&
    typeof row.sourceChannelId === 'string' && row.sourceChannelId.length > 0 &&
    row.sourceChannelId === borrower.channelId;
  const recoveredCandidates = Array.isArray(ownPending)
    ? ownPending.filter(item => item && typeof item === 'object')
    : legacyOwnCandidates && Array.isArray(row.candidates)
      ? row.candidates.filter(item => item && typeof item === 'object')
      : [];
  const communityIntents = Array.isArray(row.communityIntents)
    ? row.communityIntents.filter(item => item && typeof item === 'object')
    : [];
  return { row: { ...row, candidates: [], pendingClaims: {} }, observations, recoveredCandidates, communityIntents };
}

/** Strongest-observation aggregate for a seed's cache row (E1): array
 * position must never decide the stored outcome. Candidates or any FOUND
 * observation -> FOUND; else any PARTIALLY_INSPECTED -> PARTIALLY_INSPECTED;
 * else an ACQUISITION_FAILED that processed pages -> PARTIALLY_INSPECTED
 * (uncertain coverage, never a clean negative); else a zero-page
 * ACQUISITION_FAILED -> ACQUISITION_FAILED; else INSPECTED_NO_MATCH.
 * Pure. */
export function aggregateSeedOutcome(
  observations: Array<{ outcome?: unknown; telemetry?: unknown }>,
  candidateCount: number,
): string {
  if (Number(candidateCount) > 0) return 'FOUND';
  let sawPartial = false;
  let sawFailure = false;
  let sawFailureWithPages = false;
  for (const item of Array.isArray(observations) ? observations : []) {
    if (!item || typeof item !== 'object') continue;
    const outcome = String((item as { outcome?: unknown }).outcome || '');
    if (!outcome) continue;
    if (outcome === 'FOUND') return 'FOUND';
    if (outcome === 'PARTIALLY_INSPECTED') sawPartial = true;
    if (outcome === 'ACQUISITION_FAILED') {
      sawFailure = true;
      const telemetry = (item as { telemetry?: unknown }).telemetry;
      const pages = telemetry && typeof telemetry === 'object'
        ? Number((telemetry as { pagesInspected?: unknown }).pagesInspected) || 0
        : 0;
      if (pages > 0) sawFailureWithPages = true;
    }
  }
  if (sawPartial || sawFailureWithPages) return 'PARTIALLY_INSPECTED';
  if (sawFailure) return 'ACQUISITION_FAILED';
  return 'INSPECTED_NO_MATCH';
}

/** Root-page terminal for coverage rows: reflects ONLY the root page's own
 * evidence (direct-in-URL candidates and children live on their own rows).
 * An invite found solely on a child never marks the root FOUND. Pure. */
export function rootCoverageTerminal(rootYield: number, truncated: boolean): 'FOUND' | 'PARTIALLY_INSPECTED' | 'INSPECTED_NO_MATCH' {
  if (Math.max(0, Math.trunc(rootYield) || 0) > 0) return 'FOUND';
  if (truncated) return 'PARTIALLY_INSPECTED';
  return 'INSPECTED_NO_MATCH';
}

/** Whether a rendered run counts as sufficient rendered coverage for the
 * site cache. Attempted is not covered: timeouts, interruptions, partial
 * page processing, interaction gaps, and zero-page runs must never satisfy
 * renderedCovered — only a complete, processed, fully-interacted run does.
 * Retryable partial results stay retryable through the row's own retryable
 * flag, not through this bit. */
export function isSufficientRenderedCoverage(
  rendered: { complete?: unknown; timedOut?: unknown; interactionGap?: unknown; coverageReason?: unknown },
  processed: boolean,
): boolean {
  // A non-COMPLETE coverage reason is never sufficient even if an older
  // producer left complete=true: the navigation surface was observed but not
  // examined. Undefined preserves legacy producers that predate P0.2.
  const coverageComplete = rendered.coverageReason === undefined || rendered.coverageReason === 'COMPLETE';
  return processed === true && rendered.complete === true && rendered.timedOut !== true && rendered.interactionGap !== true && coverageComplete;
}

/** Normalized page key for coverage checks: scheme plus lowercased host
 * plus non-default port plus pathname (trailing slash trimmed, empty path
 * normalized to root). Scheme and port are load-bearing: http vs https and
 * distinct ports can serve different content and follow different
 * redirects, so they must never share a coverage identity. Query strings
 * are kept verbatim: query-driven content differences fail toward recrawl,
 * never toward assuming coverage. Fragments are dropped. Returns null for
 * unparsable input (callers treat that as uncovered and crawl). */
function normalizeCoverageKey(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return null;
  const looksLikeBareHostPort = /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+|\d{1,3}(?:\.\d{1,3}){3}):\d+(?:[/?#]|$)/i.test(trimmed);
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !looksLikeBareHostPort;
  const candidate = hasScheme
    ? trimmed
    : trimmed.startsWith('//')
      ? `https:${trimmed}`
      : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}${path}${parsed.search}`;
}

/** Whether a cached row actually covers the requested surface/path.
 * Positive site-facts (FOUND rows) are borrowed regardless of path — the
 * invite genuinely exists on the site and ownership is always recomputed
 * per borrower. Negative outcomes (INSPECTED_NO_MATCH, PARTIALLY_INSPECTED,
 * ACQUISITION_FAILED) assert absence, so they are only reusable where the
 * cached crawl demonstrably went: any observation requested/root/final URL,
 * the row's canonical/final URLs, or a retained candidate's source URL.
 * Uncovered negatives force acquisition instead of masquerading as complete
 * coverage of another page. REDIRECTED alias rows are never borrowed
 * directly; resolve them with redirectBindingFor first. */
export function siteInspectionCoversRequest(
  row: Pick<CachedSiteInspection, 'outcome' | 'canonicalUrl' | 'finalUrl' | 'observations' | 'candidates'>,
  requestedUrl: string,
  options?: { strictFoundCoverage?: boolean; nowMs?: number },
): boolean {
  // Path-aware FOUND borrowing (R6 follow-up, explicit opt-in by caller):
  // legacy borrows FOUND regardless of path (registrable-domain-only),
  // letting unrelated short-link slugs inherit another URL's FOUND merely
  // via shared domain. Strict mode requires a valid coverage-key/binding
  // match for FOUND too; borrowers without a match fall through to their
  // own acquisition. Same-site brand sharing that spans paths recrawls
  // (recall-safe cost); genuine redirect chains resolve via exact bindings.
  // Default is legacy (opt-in strict): existing callers omitting options keep
  // prior behavior byte-identically; the inspector passes strict explicitly
  // when its flag resolves enabled.
  const strictFound = options?.strictFoundCoverage === true;
  if (row.outcome === 'FOUND' && !strictFound) return true;
  // Strict: FOUND falls through to coverage-key check below.
  const want = normalizeCoverageKey(requestedUrl);
  if (!want) return false;
  const covered = new Set<string>();
  for (const url of [row.canonicalUrl, row.finalUrl]) {
    if (typeof url === 'string' && url) {
      const key = normalizeCoverageKey(url);
      if (key) covered.add(key);
    }
  }
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  for (const item of row.observations || []) {
    const source = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    if (typeof source.observedAt === 'string') {
      const obsMs = Date.parse(source.observedAt);
      if (Number.isFinite(obsMs) && nowMs - obsMs > SITE_INSPECTION_FRESH_TTL_MS) continue;
    }
    for (const field of ['requestedUrl', 'rootUrl', 'finalUrl'] as const) {
      if (typeof source[field] === 'string') {
        const key = normalizeCoverageKey(source[field] as string);
        if (key) covered.add(key);
      }
    }
  }
  for (const item of row.candidates || []) {
    const source = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    if (typeof source.sourceUrl === 'string') {
      const key = normalizeCoverageKey(source.sourceUrl);
      if (key) covered.add(key);
    }
  }
  return covered.has(want);
}

/** Redirect-alias binding stored on REDIRECTED rows. One site identity
 * (e.g. a shared shortener host) can carry many distinct requested-URL ->
 * destination bindings so wrappers never overwrite each other. Resolution
 * is exact requested-URL match only: bindings never merge destinations. */
export const REDIRECT_BINDING_KIND = 'REDIRECT_BINDING';
/** Storage safety bound on bindings per alias row (oldest evicted). */
export const MAX_REDIRECT_BINDINGS = 50;

export type RedirectBinding = {
  kind: typeof REDIRECT_BINDING_KIND;
  requestedUrl: string;
  finalUrl: string;
  observedAt: string;
};

function isRedirectBinding(item: unknown): item is RedirectBinding {
  if (!item || typeof item !== 'object') return false;
  const record = item as Record<string, unknown>;
  return (
    record.kind === REDIRECT_BINDING_KIND &&
    typeof record.requestedUrl === 'string' &&
    typeof record.finalUrl === 'string' &&
    typeof record.observedAt === 'string'
  );
}

/** Merge one binding into an alias row's observations: same requested URL
 * (normalized) replaces in place, otherwise append; oldest evicted past the
 * cap. Pure and deterministic. */
export function mergeRedirectBinding(
  existing: Array<Record<string, unknown>>,
  binding: RedirectBinding,
): Array<Record<string, unknown>> {
  const list = (Array.isArray(existing) ? existing : []).filter(isRedirectBinding);
  const key = normalizeCoverageKey(binding.requestedUrl);
  const slot = key === null ? -1 : list.findIndex(entry => normalizeCoverageKey(entry.requestedUrl) === key);
  const merged = [...list];
  if (slot >= 0) merged[slot] = binding;
  else merged.push(binding);
  while (merged.length > MAX_REDIRECT_BINDINGS) {
    let oldest = 0;
    for (let i = 1; i < merged.length; i++) {
      if (merged[i].observedAt < merged[oldest].observedAt) oldest = i;
    }
    merged.splice(oldest, 1);
  }
  return merged as Array<Record<string, unknown>>;
}

/** Resolve the destination bound to an exact requested URL on a REDIRECTED
 * alias row, or null. Freshness is evaluated per exact binding against the
 * row-independent fresh TTL: one binding refreshing (which rewrites the
 * row's last_observed_at) never extends another binding's window, so stale
 * bindings fall through to normal inspection/re-resolution. Malformed or
 * missing observedAt on a listed binding also fails closed to null. Legacy
 * single-binding rows (canonicalUrl + finalUrl, no bindings list) resolve
 * exactly as before; their freshness remains governed by the row-level
 * reusable check the caller already performs. Never merges destinations. */
export function redirectBindingFor(
  row: Pick<CachedSiteInspection, 'outcome' | 'canonicalUrl' | 'finalUrl' | 'observations'>,
  requestedUrl: string,
  nowMs: number = Date.now(),
): { requestedUrl: string; finalUrl: string; observedAt: string | null } | null {
  if (row.outcome !== 'REDIRECTED') return null;
  const want = normalizeCoverageKey(requestedUrl);
  if (!want) return null;
  const bindings: RedirectBinding[] = [];
  for (const item of Array.isArray(row.observations) ? row.observations : []) {
    if (isRedirectBinding(item)) bindings.push(item);
  }
  for (const binding of bindings) {
    if (normalizeCoverageKey(binding.requestedUrl) !== want || !binding.finalUrl) continue;
    const observedAt = Date.parse(binding.observedAt);
    if (!Number.isFinite(observedAt)) continue;
    if (Math.max(0, nowMs - observedAt) > SITE_INSPECTION_FRESH_TTL_MS) continue;
    return { requestedUrl: binding.requestedUrl, finalUrl: binding.finalUrl, observedAt: binding.observedAt };
  }
  if (bindings.length === 0 && typeof row.finalUrl === 'string' && row.finalUrl) {
    const canonical = typeof row.canonicalUrl === 'string' ? normalizeCoverageKey(row.canonicalUrl) : null;
    if (canonical !== null && canonical === want) {
      return { requestedUrl: row.canonicalUrl, finalUrl: row.finalUrl, observedAt: null };
    }
  }
  return null;
}

/** True for incomplete coverage rows that retry-owned reacquisitions must
 * bypass: retryable failures, PARTIALLY_INSPECTED rows, and non-retryable
 * ACQUISITION_FAILED rows caused by REDIRECT_LIMIT. */
export function isIncompleteSiteInspection(
  row: Pick<CachedSiteInspection, 'outcome' | 'retryable' | 'failureClass'>,
): boolean {
  return Boolean(
    row.retryable === true
    || row.outcome === 'PARTIALLY_INSPECTED'
    || (row.outcome === 'ACQUISITION_FAILED' && row.failureClass === 'REDIRECT_LIMIT'),
  );
}

/** Exact-page cover check for terminal-barrier rows (LOGIN_WALL,
 * PAYWALL_WALL, PERMANENT_ACCESS_BLOCK): the borrower's URL matches the
 * row's canonical/final URL or a previously requested/root URL on the row
 * (same page, e.g. after a login redirect) — never another path on the same
 * host. Uses RFC-3986-aware normalizeCoverageKey so default ports, host casing,
 * dot segments, and fragments normalize consistently. Pure and fail-closed. */
export function isExactBarrierPageCover(
  row: Pick<CachedSiteInspection, 'canonicalUrl' | 'finalUrl' | 'observations'>,
  coverageUrl: string,
): boolean {
  try {
    const want = normalizeCoverageKey(String(coverageUrl || ''));
    if (!want) return false;
    for (const url of [row.canonicalUrl, row.finalUrl]) {
      if (typeof url === 'string' && url && normalizeCoverageKey(url) === want) return true;
    }
    for (const item of row.observations || []) {
      const source = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      for (const field of ['requestedUrl', 'rootUrl'] as const) {
        if (typeof source[field] === 'string' && normalizeCoverageKey(source[field] as string) === want) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Every destination referenced by an alias row (bindings plus legacy
 * finalUrl) for prefetch. Deduped, order-stable. */
export function redirectDestinations(row: Pick<CachedSiteInspection, 'outcome' | 'finalUrl' | 'observations'>): string[] {
  if (row.outcome !== 'REDIRECTED') return [];
  const out: string[] = [];
  for (const item of Array.isArray(row.observations) ? row.observations : []) {
    if (isRedirectBinding(item) && item.finalUrl && !out.includes(item.finalUrl)) out.push(item.finalUrl);
  }
  if (typeof row.finalUrl === 'string' && row.finalUrl && !out.includes(row.finalUrl)) out.push(row.finalUrl);
  return out;
}
/** Stable checksum over site-facts (outcome + sorted invite codes + final
 * URL). Conservative use only: stored for change detection on recrawl,
 * never an identity or ownership input. */
export function checksumSiteFacts(input: { outcome: string; inviteCodes: string[]; finalUrl?: string | null }): string {
  const codes = Array.from(new Set((input.inviteCodes || []).filter(code => typeof code === 'string'))).sort();
  return createHash('sha256').update(JSON.stringify({ outcome: input.outcome, codes, finalUrl: input.finalUrl || null })).digest('hex');
}

export type { SiteIdentity };
export { canonicalSiteIdentity };
