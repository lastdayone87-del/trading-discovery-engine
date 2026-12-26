/**
 * YouTube.js (InnerTube) discovery provider — fully ACTIVE production retrieval
 * provider alongside the official YouTube Data API v3 path.
 *
 * Capability contract (mirrors server/youtube.ts discovery behavior):
 * - CHANNEL lane: genuine InnerTube channel search; bio description,
 *   matchedDocument{type:'CHANNEL', locator:'youtube:channel:<id>'}.
 * - VIDEO lane: genuine InnerTube video search; per-video titles/descriptions,
 *   channels attributed via the video author id, description left empty (the
 *   About bio is unknown until official enrichment hydrates it — same rule as
 *   the official provider), matchedDocument{type:'VIDEO', locator:'youtube:video:<id>'}.
 * - Ordering: InnerTube exposes no sort-by-date; every search runs in native
 *   relevance order and the actual ordering is recorded truthfully in provider
 *   event metadata (never misreported as DATE). InnerTube video timestamps are
 *   relative display text, so matchedDocument.publishedAt is left unset; the
 *   downstream staleness triage treats a missing timestamp as non-stale
 *   (fail-open toward inspection, never a wrongful withhold).
 *
 * Isolation contract: this module shares NO runtime state with
 * server/youtube.ts — no key pool, no scheduler, no quota ledger, no cooldown
 * flags. It spends zero official API quota (own costDomain), emits its own
 * provider_call_events under provider='youtube-innertube' so the official
 * provider's telemetry stays pure, and never falls back to (or borrows from)
 * the official API. Failures are reported with INNERTUBE_* codes and
 * propagate to the caller; Phase 9 treats them like any other provider
 * failure. A missing required continuation fails the page — the previous
 * page is never returned as fresh successful data.
 */
import { randomUUID } from 'node:crypto';
import { Innertube, YT, YTNodes } from 'youtubei.js';
import { appendProviderCallEvent } from './db';
import {
  registerRetrievalExecutor,
  type ProviderAllocation,
  type RetrievalPage,
  type RetrievalRequest,
} from './providerAwareRetrieval';
import type { DiscoveredChannelRaw } from './youtube';

export const YOUTUBE_INNERTUBE_PROVIDER_KEY = 'youtube-innertube';
export const YOUTUBE_INNERTUBE_SURFACE = 'YOUTUBE_NATIVE';
export const YOUTUBE_INNERTUBE_CAPABILITY = 'SEARCH_YOUTUBE';
export const YOUTUBE_INNERTUBE_COST_DOMAIN = 'YOUTUBE_INNERTUBE_FREE';

export const YOUTUBE_INNERTUBE_PROVIDER: ProviderAllocation = Object.freeze({
  providerKey: YOUTUBE_INNERTUBE_PROVIDER_KEY,
  retrievalSurface: YOUTUBE_INNERTUBE_SURFACE,
  capability: YOUTUBE_INNERTUBE_CAPABILITY,
  costDomain: YOUTUBE_INNERTUBE_COST_DOMAIN,
  continuationOwner: 'PHASE_9',
});

/** InnerTube channel/video search never needs an API key; sessions are quota-free. */
export const YOUTUBE_INNERTUBE_DEFAULT_MAX_PAGES = 50;
/**
 * Backwards-compatible default used by older callers/tests. Runtime page
 * bounding is owned by `autonomous_pagination_max_pages`; this constant must
 * never become a provider exhaustion signal again.
 */
export const YOUTUBE_INNERTUBE_MAX_PAGES = YOUTUBE_INNERTUBE_DEFAULT_MAX_PAGES;
/** Absolute cursor sanity ceiling, deliberately above the per-run safety cap. */
export const YOUTUBE_INNERTUBE_CURSOR_MAX_PAGES = 1000;
/**
 * Deepest numeric (no-token) rewalk that fits the 30s page deadline with 500ms
 * pacing and real response latency. A live page-10 rewalk measured 16.8s;
 * deeper walks are unsafe. This bound applies only to provider handoffs that
 * have no InnerTube token (for example official-quota fallback), never to the
 * token-resumed discovery ceiling.
 */
export const YOUTUBE_INNERTUBE_REWALK_SAFE_PAGES = 10;
/** First-page result count is provider-determined (~20); official pages request up to 25. */
export const YOUTUBE_INNERTUBE_PAGE_SIZE = 20;

/** Re-walk cursors can exceed the per-run ceiling in linked segments. */
export function innertubeCursorMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.YOUTUBE_INNERTUBE_CURSOR_MAX_PAGES || String(YOUTUBE_INNERTUBE_CURSOR_MAX_PAGES));
  return Number.isFinite(parsed) && parsed >= 1
    ? Math.min(YOUTUBE_INNERTUBE_CURSOR_MAX_PAGES, Math.floor(parsed))
    : YOUTUBE_INNERTUBE_CURSOR_MAX_PAGES;
}

export const INNERTUBE_RATE_LIMITED_CODE = 'INNERTUBE_API_RATE_LIMIT_429';
export const INNERTUBE_TIMEOUT_CODE = 'INNERTUBE_API_TIMEOUT';
export const INNERTUBE_NETWORK_FAILURE_CODE = 'INNERTUBE_API_NETWORK_FAILURE';
export const INNERTUBE_FAILURE_CODE = 'INNERTUBE_API_FAILURE';
export const INNERTUBE_CONTINUATION_UNAVAILABLE_CODE = 'INNERTUBE_API_CONTINUATION_UNAVAILABLE';

const CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;

/**
 * Timeout contract: YOUTUBE_INNERTUBE_TIMEOUT_MS is the maximum wall-clock
 * duration of an ENTIRE retrieval page — session creation, pacing waits, the
 * initial search, and every continuation walk step share ONE absolute
 * deadline established when executeInnertubeRetrievalPage starts. It is NOT
 * a per-request budget: a page can never consume N x timeout no matter how
 * many provider operations it performs. Token cursors make the normal case
 * one request; only legacy numeric cursors re-walk. This bounds worker hold
 * time on the unofficial endpoint, where stalls (hung session/search/
 * continuation) would otherwise stack per-operation timeouts severalfold.
 */
export function innertubeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.YOUTUBE_INNERTUBE_TIMEOUT_MS || '30000');
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 30000;
}

export function innertubeCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.YOUTUBE_INNERTUBE_COOLDOWN_MS || '90000');
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 90000;
}

/**
 * Minimum spacing between InnerTube search requests (process-wide). The
 * official path paces via its priority scheduler to protect precious quota;
 * InnerTube quota is free, but unpaced concurrent bursts invite IP-level
 * throttling on an unofficial endpoint, so a light default interval applies.
 * Tune or disable (0) via YOUTUBE_INNERTUBE_MIN_INTERVAL_MS.
 */
export function innertubeMinIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.YOUTUBE_INNERTUBE_MIN_INTERVAL_MS || '500');
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 500;
}

export interface InnertubeStageTiming {
  sessionAttemptId: number | null;
  sessionWaitMs: number;
  pacingWaitMs: number;
  rpcMs: number;
  pacingQueueDepth: number;
  rpcAttempted: boolean;
}

function createInnertubeStageTiming(): InnertubeStageTiming {
  return {
    sessionAttemptId: null,
    sessionWaitMs: 0,
    pacingWaitMs: 0,
    rpcMs: 0,
    pacingQueueDepth: 0,
    rpcAttempted: false,
  };
}

function stageTimingMetadata(timing: InnertubeStageTiming): Record<string, string> {
  return {
    sessionAttemptId: timing.sessionAttemptId == null ? 'none' : String(timing.sessionAttemptId),
    sessionWaitMs: String(Math.max(0, Math.round(timing.sessionWaitMs))),
    pacingWaitMs: String(Math.max(0, Math.round(timing.pacingWaitMs))),
    rpcMs: String(Math.max(0, Math.round(timing.rpcMs))),
    pacingQueueDepth: String(Math.max(0, timing.pacingQueueDepth)),
  };
}

let innertubeNextAllowedAtMs = 0;
let innertubePacingChain: Promise<void> = Promise.resolve();
let innertubePacingQueueDepth = 0;
/** Test-only count of pacing-gate acquisitions since the last reset. */
let innertubePacingGatePasses = 0;
/**
 * Pacing generation: bumped by the test reset so a stale pace run abandoned
 * via page-deadline (its wait still sleeping in the background) can never
 * write a stale nextAllowed over newer state when it finally wakes.
 * Production never resets, so the guard is a no-op outside tests.
 */
let innertubePacingGeneration = 0;
export function resetInnertubePacingForTests(): void {
  innertubeNextAllowedAtMs = 0;
  innertubePacingChain = Promise.resolve();
  innertubePacingQueueDepth = 0;
  innertubePacingGatePasses = 0;
  innertubePacingGeneration += 1;
}
/** Test-only read of pacing-gate acquisitions (one per actual outbound request). */
export function innertubePacingGatePassesForTests(): number {
  return innertubePacingGatePasses;
}
/** Test-only read of the current process-wide pacing deadline timestamp. */
export function innertubeNextAllowedAtMsForTests(): number {
  return innertubeNextAllowedAtMs;
}
/** Test-only read of waiters currently queued on the pacing chain. */
export function innertubePacingQueueDepthForTests(): number {
  return innertubePacingQueueDepth;
}
export function paceInnertubeRequest(minIntervalMs: number, deadlineAtMs?: number): Promise<boolean> {
  // Already expired before entering the chain: skip immediately without
  // incrementing gate passes, sleeping, or pushing innertubeNextAllowedAtMs.
  if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
    return Promise.resolve(false);
  }
  // One gate acquisition per non-expired call; every caller below is an actual
  // outbound provider request (initial search, continuation, or metadata call).
  innertubePacingGatePasses += 1;
  innertubePacingQueueDepth += 1;
  const generation = innertubePacingGeneration;
  const run = innertubePacingChain.then(async () => {
    try {
      const nowMs = Date.now();
      // Caller timed out while queued behind an earlier link: exit immediately
      // without sleeping or advancing innertubeNextAllowedAtMs.
      if (deadlineAtMs !== undefined && nowMs >= deadlineAtMs) return false;
      const waitMs = Math.max(0, innertubeNextAllowedAtMs - nowMs);
      if (deadlineAtMs !== undefined && nowMs + waitMs >= deadlineAtMs) return false;
      if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
      const wakeMs = Date.now();
      if (deadlineAtMs !== undefined && wakeMs >= deadlineAtMs) return false;
      if (generation === innertubePacingGeneration) {
        innertubeNextAllowedAtMs = wakeMs + minIntervalMs;
      }
      return true;
    } finally {
      if (generation === innertubePacingGeneration) {
        innertubePacingQueueDepth = Math.max(0, innertubePacingQueueDepth - 1);
      }
    }
  });
  // Chain stays alive across rejections; callers observe only their own run.
  innertubePacingChain = run.then(() => undefined, () => undefined);
  return run;
}

async function runPacedInnertubeCall<T>(
  work: () => Promise<T>,
  deadlineAtMs: number,
  timing?: InnertubeStageTiming,
): Promise<T> {
  const paceStartedAt = Date.now();
  if (timing) timing.pacingQueueDepth = Math.max(timing.pacingQueueDepth, innertubePacingQueueDepth);
  let acquired = false;
  try {
    acquired = await withInnertubeRemaining(paceInnertubeRequest(innertubeMinIntervalMs(), deadlineAtMs), deadlineAtMs);
  } finally {
    if (timing) timing.pacingWaitMs += Date.now() - paceStartedAt;
  }
  if (!acquired || Date.now() >= deadlineAtMs) throw innertubeTimeoutError();
  if (timing) timing.rpcAttempted = true;
  const rpcStartedAt = Date.now();
  try {
    return await withInnertubeRemaining(work(), deadlineAtMs);
  } finally {
    if (timing) timing.rpcMs += Date.now() - rpcStartedAt;
  }
}

/**
 * Every provider request — initial search and each continuation — passes
 * through pacing first, so bursts (including multi-page walks) never hit the
 * unofficial endpoint unthrottled. Pacing waits run INSIDE the page deadline
 * (they consume the same budget via withInnertubeRemaining), so the timeout
 * contract bounds total wall-clock time including queueing, not just I/O.
 */
async function pacedSearch(
  session: InnertubeSession,
  query: string,
  searchType: string,
  deadlineAtMs: number,
  timing?: InnertubeStageTiming,
): Promise<InnertubeFeedLike> {
  return runPacedInnertubeCall(() => session.search(query, { type: searchType }), deadlineAtMs, timing);
}

async function pacedContinuation(
  feed: InnertubeFeedLike,
  deadlineAtMs: number,
  timing?: InnertubeStageTiming,
): Promise<unknown> {
  return runPacedInnertubeCall(() => feed.getContinuation!(), deadlineAtMs, timing);
}

async function pacedTokenContinuation(
  session: InnertubeSession,
  continuationToken: string,
  deadlineAtMs: number,
  timing?: InnertubeStageTiming,
): Promise<InnertubeFeedLike> {
  const paceStartedAt = Date.now();
  if (timing) timing.pacingQueueDepth = Math.max(timing.pacingQueueDepth, innertubePacingQueueDepth);
  let acquired = false;
  try {
    acquired = await withInnertubeRemaining(paceInnertubeRequest(innertubeMinIntervalMs(), deadlineAtMs), deadlineAtMs);
  } finally {
    if (timing) timing.pacingWaitMs += Date.now() - paceStartedAt;
  }
  if (!acquired || Date.now() >= deadlineAtMs) throw innertubeTimeoutError();
  if (typeof session.resumeSearch !== 'function') {
    throw Object.assign(
      new Error('InnerTube session cannot resume a persisted continuation token.'),
      { code: INNERTUBE_CONTINUATION_UNAVAILABLE_CODE, retryable: true },
    );
  }
  if (timing) timing.rpcAttempted = true;
  const rpcStartedAt = Date.now();
  const resumed = await withInnertubeRemaining(
    session.resumeSearch(continuationToken),
    deadlineAtMs,
  ).finally(() => {
    if (timing) timing.rpcMs += Date.now() - rpcStartedAt;
  });
  if (!resumed) {
    throw Object.assign(
      new Error('InnerTube token continuation returned no feed.'),
      { code: INNERTUBE_CONTINUATION_UNAVAILABLE_CODE, retryable: true },
    );
  }
  return resumed;
}

/**
 * Extract the body continuation token from a parsed search feed. youtubei.js
 * does not expose this as a public cursor, but the parsed ContinuationItem
 * carries the same token its own getContinuation() would send. Persisting it
 * is what makes deep pagination one request per page instead of an N-page
 * re-walk. Any shape mismatch degrades to the numeric REWALK cursor, never to
 * a fabricated continuation.
 */
export function innertubeContinuationToken(feed: InnertubeFeedLike | null | undefined): string | null {
  const memo = feed?.memo;
  if (!memo || typeof memo.getType !== 'function') return null;
  try {
    const items = memo.getType(YTNodes.ContinuationItem, YTNodes.ContinuationItemView) || [];
    for (const item of items) {
      const token = item?.endpoint?.payload?.token;
      if (typeof token === 'string' && token.trim()) return token;
    }
  } catch {
    // A parser-version change must not turn a successful page into a failure.
  }
  return null;
}

/**
 * In-process (replica-local) backpressure flag. Module-private: the official
 * provider's pool cannot see it.
 *
 * Replica-locality is intentional and matches the official YouTube provider's
 * model (server/youtubeProviderCooldown.ts keeps per-key rate-limit, daily,
 * and suspension state in memory Maps): a 429 arms a short local quarantine
 * so the hot replica stops hammering the endpoint immediately, without a
 * cross-replica round-trip on the failure path.
 *
 * Cross-replica safety and observability come from the persisted ledger, not
 * this flag: every InnerTube attempt (SUCCESS, TRANSIENT_ERROR, RATE_LIMITED)
 * is appended to provider_call_events under provider='youtube-innertube' with
 * zero official cost, and both allocation sites (frontier allocator rotation
 * and ordinary scheduling rotation) exclude providers with a recent
 * RATE_LIMITED ledger row while a healthy alternative remains
 * (providerCooldownObservationWindowSecs window — 300s floor or the
 * configured YOUTUBE_INNERTUBE_COOLDOWN_MS when longer — fail-open to the full
 * pool). Persisted events therefore remain the sufficient, queryable record
 * for dashboards, rotation, and post-incident review; this flag is only the
 * fast local backpressure layer on top.
 */
let innertubeCooldownUntilMs = 0;
export function innertubeCooldownRemainingMs(nowMs: number = Date.now()): number {
  return Math.max(0, innertubeCooldownUntilMs - nowMs);
}
/** Test-only reset for the in-process cooldown. */
export function resetInnertubeCooldownForTests(): void {
  innertubeCooldownUntilMs = 0;
}

export interface InnertubeTextLike { text?: unknown }
export interface InnertubeThumbnailLike { url?: unknown; width?: unknown }
export interface InnertubeAuthorLike {
  id?: unknown;
  name?: unknown;
  thumbnails?: InnertubeThumbnailLike[];
  avatar_thumbnail_url?: unknown;
}
export interface InnertubeChannelLike {
  id?: unknown;
  author?: InnertubeAuthorLike;
  subscriber_count?: InnertubeTextLike;
  subscribers?: InnertubeTextLike;
  description_snippet?: InnertubeTextLike;
}
export interface InnertubeVideoLike {
  video_id?: unknown;
  title?: InnertubeTextLike;
  author?: InnertubeAuthorLike;
  description_snippet?: InnertubeTextLike;
  thumbnails?: InnertubeThumbnailLike[];
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string') {
    return (value as { text: string }).text;
  }
  return '';
}

function bestThumbnailUrl(thumbnails: InnertubeThumbnailLike[] | undefined): string {
  if (!Array.isArray(thumbnails)) return '';
  let best = '';
  let bestWidth = -1;
  for (const thumb of thumbnails) {
    if (typeof thumb?.url !== 'string' || !thumb.url) continue;
    const width = Number(thumb.width);
    if (Number.isFinite(width) ? width > bestWidth : !best) {
      best = thumb.url;
      bestWidth = Number.isFinite(width) ? width : 0;
    }
  }
  return best;
}

function channelIdOf(authorId: string, nodeId: string): string {
  if (CHANNEL_ID_PATTERN.test(authorId)) return authorId;
  if (CHANNEL_ID_PATTERN.test(nodeId)) return nodeId;
  return '';
}

/**
 * Pure CHANNEL-lane mapping from InnerTube channel-search nodes.
 * Nodes without a resolvable UC channel id are dropped (never fabricated).
 * Subscriber text is count-validated at the source: channel handles
 * ('@name', with or without digits) and digit-free text are never stored in
 * the subscriberCount field — they would poison the low-audience gate, which
 * treats unparseable values as unknown and fail-opens.
 */
export function sanitizedSubscriberCountText(value: unknown): string | undefined {
  const raw = textOf(value);
  const text = raw.trim();
  if (!text) return undefined;
  if (text.startsWith('@')) return undefined;
  if (!/[0-9]/.test(text)) return undefined;
  return text;
}
export function mapInnertubeChannelsToRaw(
  nodes: InnertubeChannelLike[],
  _country: string,
): DiscoveredChannelRaw[] {
  const out: DiscoveredChannelRaw[] = [];
  for (const node of nodes || []) {
    const authorId = typeof node?.author?.id === 'string' ? node.author.id : '';
    const nodeId = typeof node?.id === 'string' ? node.id : '';
    const channelId = channelIdOf(authorId, nodeId);
    if (!channelId) continue;
    const authorName = typeof node?.author?.name === 'string' && node.author.name.trim()
      ? node.author.name.trim()
      : channelId;
    const description = textOf(node?.description_snippet);
    const avatar = typeof node?.author?.avatar_thumbnail_url === 'string'
      ? node.author.avatar_thumbnail_url
      : bestThumbnailUrl(node?.author?.thumbnails);
    out.push({
      channelId,
      channelName: authorName,
      youtubeUrl: `https://www.youtube.com/channel/${channelId}`,
      description,
      videoTitles: [],
      videoDescriptions: [],
      subscriberCount: sanitizedSubscriberCountText(node?.subscriber_count) ?? sanitizedSubscriberCountText(node?.subscribers),
      channelThumbnailUrl: avatar || undefined,
      matchedDocument: {
        type: 'CHANNEL',
        providerNativeId: channelId,
        title: authorName,
        description,
        locator: `youtube:channel:${channelId}`,
      },
    });
  }
  return out;
}

/**
 * Pure VIDEO-lane mapping from InnerTube video-search nodes. Videos sharing
 * an author channel are merged into one entry (titles/descriptions
 * accumulated, first video's matchedDocument kept) — mirroring the official
 * provider's per-channel merge — so downstream channel dedupe cannot silently
 * discard legitimate video evidence. videoTitles and videoDescriptions are
 * kept index-parallel (a missing description contributes ''), because
 * downstream ingestion pairs them by index; omitting empties would shift a
 * later video's description onto an earlier title. matchedDocument.publishedAt
 * is intentionally unset: InnerTube exposes only relative display text
 * ("3 days ago"), never a timestamp, and a fabricated timestamp would corrupt
 * the downstream staleness triage (which fail-opens on a missing value).
 */
export function mapInnertubeVideosToRaw(nodes: InnertubeVideoLike[]): DiscoveredChannelRaw[] {
  const byChannel = new Map<string, DiscoveredChannelRaw>();
  for (const node of nodes || []) {
    const authorId = typeof node?.author?.id === 'string' ? node.author.id : '';
    const channelId = channelIdOf(authorId, '');
    if (!channelId) continue;
    const videoId = typeof node?.video_id === 'string' ? node.video_id : '';
    const title = textOf(node?.title);
    if (!videoId || !title) continue;
    const videoDescription = textOf(node?.description_snippet);
    const existing = byChannel.get(channelId);
    if (existing) {
      existing.videoTitles.push(title);
      // Always push (even ''): titles and descriptions stay index-parallel so
      // a missing description can never shift a later video's description
      // onto this title downstream.
      (existing.videoDescriptions ??= []).push(videoDescription);
      continue;
    }
    const authorName = typeof node?.author?.name === 'string' && node.author.name.trim()
      ? node.author.name.trim()
      : channelId;
    byChannel.set(channelId, {
      channelId,
      channelName: authorName,
      youtubeUrl: `https://www.youtube.com/channel/${channelId}`,
      // VIDEO search snippets describe the video; the channel About bio is
      // unknown until official enrichment hydrates it (official rule).
      description: '',
      videoTitles: [title],
      // Index-parallel with videoTitles from the start: a missing first
      // description is '' rather than omitted (see the merge branch above).
      videoDescriptions: [videoDescription],
      // VIDEO-search snippets are retrieval-selected, not a recent-channel
      // sample: they must never vote in the aggregated-language country path.
      videoDescriptionsAuthoritative: false,
      channelThumbnailUrl: bestThumbnailUrl(node?.thumbnails) || undefined,
      matchedDocument: {
        type: 'VIDEO',
        providerNativeId: videoId,
        title,
        description: videoDescription,
        locator: `youtube:video:${videoId}`,
      },
    });
  }
  return [...byChannel.values()];
}

/**
 * Opaque continuation-token cursor. The page number stays in the cursor for
 * telemetry and sanity bounding; the token is what actually resumes the feed.
 * Legacy numeric cursors remain valid and re-walk from page 1 for one page
 * (for example an in-flight row written before token cursors existed).
 */
export const INNERTUBE_TOKEN_CURSOR_PREFIX = 'it1.';

export interface InnertubeCursorState {
  pageNumber: number;
  continuationToken: string | null;
}

function boundedInnertubePage(page: number, maxPages: number): number {
  return Math.min(Math.max(1, page), Math.max(1, maxPages));
}

export function encodeInnertubeCursor(
  pageNumber: number,
  continuationToken?: string | null,
  maxPages = innertubeCursorMaxPages(),
): string {
  const page = boundedInnertubePage(
    Number.isFinite(pageNumber) ? Math.floor(pageNumber) : 1,
    maxPages,
  );
  const token = typeof continuationToken === 'string' ? continuationToken.trim() : '';
  if (!token) return String(page);
  return `${INNERTUBE_TOKEN_CURSOR_PREFIX}${page}.${Buffer.from(token, 'utf8').toString('base64url')}`;
}

export function parseInnertubeCursorState(
  cursor: string | null | undefined,
  maxPages = innertubeCursorMaxPages(),
): InnertubeCursorState {
  if (!cursor) return { pageNumber: 1, continuationToken: null };
  const text = String(cursor);
  if (text.startsWith(INNERTUBE_TOKEN_CURSOR_PREFIX)) {
    const rest = text.slice(INNERTUBE_TOKEN_CURSOR_PREFIX.length);
    const separator = rest.indexOf('.');
    if (separator > 0) {
      const page = Math.floor(Number(rest.slice(0, separator)));
      const encoded = rest.slice(separator + 1);
      if (Number.isInteger(page) && page >= 1 && encoded) {
        try {
          const token = Buffer.from(encoded, 'base64url').toString('utf8');
          // Reject malformed base64 instead of handing a garbage token to the
          // provider. Round-tripping is cheap and keeps the read path total.
          if (token && Buffer.from(token, 'utf8').toString('base64url') === encoded) {
            return { pageNumber: boundedInnertubePage(page, maxPages), continuationToken: token };
          }
        } catch {
          // Fall through to the safe page-1 numeric cursor.
        }
      }
    }
    return { pageNumber: 1, continuationToken: null };
  }
  const page = Math.floor(Number(text));
  return {
    pageNumber: Number.isInteger(page) && page >= 1
      ? boundedInnertubePage(page, maxPages)
      : 1,
    continuationToken: null,
  };
}

export function parseInnertubeCursor(cursor: string | null | undefined, maxPages = innertubeCursorMaxPages()): number {
  return parseInnertubeCursorState(cursor, maxPages).pageNumber;
}

type InnertubeFeedLike = {
  channels?: unknown;
  videos?: unknown;
  has_continuation?: boolean;
  getContinuation?: () => Promise<unknown>;
  memo?: {
    getType: (...types: unknown[]) => Array<{
      endpoint?: { payload?: { token?: unknown } };
    }>;
  };
};

type InnertubeSession = {
  search: (query: string, filters?: Record<string, unknown>) => Promise<InnertubeFeedLike>;
  /**
   * Resume search results directly from a persisted continuation token. This
   * is the production path for page N; it costs one provider request instead
   * of re-running the search and walking N-1 continuations under a single
   * page deadline. Absent only on legacy/test stubs.
   */
  resumeSearch?: (continuationToken: string) => Promise<InnertubeFeedLike>;
  getChannel?: (channelId: string) => Promise<{
    getVideos?: () => Promise<{ videos?: unknown }>;
    getPlaylists?: () => Promise<{ playlists?: unknown }>;
    getAbout?: () => Promise<unknown>;
  }>;
  getBasicInfo?: (videoId: string) => Promise<{ basic_info?: { short_description?: unknown } }>;
};

let sessionPromise: Promise<InnertubeSession> | null = null;
let currentSessionAttemptId = 0;
let consecutiveInnertubeTimeouts = 0;
let lastSessionRotationAtMs = 0;
/** Attempts that already settled (success or failure) — never invalidated. */
const settledSessionAttempts = new WeakSet<Promise<InnertubeSession>>();
const sessionAttemptIds = new WeakMap<Promise<InnertubeSession>, number>();
let sessionFactory: (() => Promise<InnertubeSession>) | null = null;
/** Test seam: inject a stub session so no test ever touches the network. */
export function setInnertubeSessionFactoryForTests(factory: (() => Promise<InnertubeSession>) | null): void {
  sessionFactory = factory;
  sessionPromise = null;
  consecutiveInnertubeTimeouts = 0;
  lastSessionRotationAtMs = 0;
}

export function innertubeSessionTimeoutRotateThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.YOUTUBE_INNERTUBE_SESSION_ROTATE_TIMEOUTS || '5');
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 5;
}

export function innertubeSessionRotateCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.YOUTUBE_INNERTUBE_SESSION_ROTATE_COOLDOWN_MS || '60000');
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 60_000;
}

export function resetInnertubeSessionStateForTests(): void {
  sessionPromise = null;
  consecutiveInnertubeTimeouts = 0;
  lastSessionRotationAtMs = 0;
}

/** Test-only: drop the cached session promise without clearing consecutiveTimeouts. */
export function clearInnertubeSessionPromiseForTests(): void {
  sessionPromise = null;
}

export function innertubeSessionDiagnosticsForTests(): {
  currentAttemptId: number;
  consecutiveTimeouts: number;
  lastRotationAtMs: number;
  hasSession: boolean;
} {
  return {
    currentAttemptId: currentSessionAttemptId,
    consecutiveTimeouts: consecutiveInnertubeTimeouts,
    lastRotationAtMs: lastSessionRotationAtMs,
    hasSession: sessionPromise !== null,
  };
}

function recordInnertubeSessionSuccess(attempt: Promise<InnertubeSession> | null): void {
  if (attempt && sessionPromise === attempt) {
    consecutiveInnertubeTimeouts = 0;
  }
}

function recordInnertubeSessionTimeout(attempt: Promise<InnertubeSession> | null): boolean {
  if (!attempt || sessionPromise !== attempt) return false;
  consecutiveInnertubeTimeouts += 1;
  const threshold = innertubeSessionTimeoutRotateThreshold();
  const cooldownMs = innertubeSessionRotateCooldownMs();
  const nowMs = Date.now();
  if (consecutiveInnertubeTimeouts < threshold) return false;
  if (lastSessionRotationAtMs > 0 && nowMs - lastSessionRotationAtMs < cooldownMs) return false;
  sessionPromise = null;
  consecutiveInnertubeTimeouts = 0;
  lastSessionRotationAtMs = nowMs;
  return true;
}

type EmitSink = (event: Parameters<typeof appendProviderCallEvent>[0]) => Promise<void>;
let emitSink: EmitSink | null = null;
/** Test seam: observe emitted provider_call_events without a database. */
export function setInnertubeEmitSinkForTests(sink: EmitSink | null): void {
  emitSink = sink;
}
/**
 * Persist one provider_call_events row. Never rejects — not even when the
 * sink throws synchronously — so a telemetry outage can never turn a
 * successful provider retrieval into a provider failure. Failures are logged
 * with correlation identity (provider/operation/run/page) instead of being
 * swallowed, keeping the observability chain diagnosable in production logs.
 */
async function emit(event: Parameters<typeof appendProviderCallEvent>[0]): Promise<void> {
  try {
    await (emitSink ? emitSink(event) : appendProviderCallEvent(event));
  } catch (error) {
    console.error(JSON.stringify({
      event: 'innertube_telemetry_persist_failed',
      provider: event.provider,
      operation: event.operation,
      runId: event.runId ?? null,
      jobId: event.jobId ?? null,
      status: event.status,
      error: error instanceof Error ? error.message : String(error ?? 'unknown'),
    }));
  }
}

function wrapInnertubeSession(session: Innertube): InnertubeSession {
  const wrapped = session as unknown as InnertubeSession;
  wrapped.resumeSearch = async (continuationToken: string): Promise<InnertubeFeedLike> => {
    const raw = await session.actions.execute('search', {
      continuation: continuationToken,
      parse: true,
    });
    if (!raw) throw new Error('InnerTube continuation returned no response payload.');
    return new YT.Search(session.actions, raw, true) as unknown as InnertubeFeedLike;
  };
  return wrapped;
}

/**
 * Returns the shared session promise itself (NOT an async wrapper), so
 * callers can compare its identity — the stuck-attempt invalidation in
 * executeInnertubeRetrievalPage relies on object identity with the cached
 * attempt. An `async` wrapper would hand out a fresh promise per call and
 * silently defeat that check.
 */
function getInnertubeSession(): Promise<InnertubeSession> {
  if (!sessionPromise) {
    const attemptId = ++currentSessionAttemptId;
    consecutiveInnertubeTimeouts = 0;
    const attempt: Promise<InnertubeSession> = (sessionFactory
      ? sessionFactory()
      : Innertube.create({ retrieve_player: false }).then((session) => wrapInnertubeSession(session))
    ).then(
      (session) => {
        settledSessionAttempts.add(attempt);
        return session;
      },
      (error) => {
        settledSessionAttempts.add(attempt);
        if (sessionPromise === attempt) sessionPromise = null;
        throw error;
      },
    );
    sessionAttemptIds.set(attempt, attemptId);
    sessionPromise = attempt;
  }
  return sessionPromise;
}

function sessionAttemptIdOf(attempt: Promise<InnertubeSession>): number | null {
  return sessionAttemptIds.get(attempt) ?? null;
}

/**
 * Drops a stuck session attempt after a page-deadline timeout so later pages
 * can create a fresh session instead of reusing a permanently pending
 * promise (which would disable InnerTube until process restart). Narrow by
 * construction: only the still-current attempt is cleared (an older timed-out
 * request can never clear a newer attempt), and settled attempts — including
 * a successfully initialized shared session — are always preserved here
 * (settled rotation is gated separately by recordInnertubeSessionTimeout).
 */
function invalidateStuckSessionAttempt(attempt: Promise<InnertubeSession>): void {
  if (sessionPromise === attempt && !settledSessionAttempts.has(attempt)) {
    sessionPromise = null;
  }
}

export function innertubeTimeoutError(): Error & { code?: string; retryable?: boolean } {
  return Object.assign(
    new Error('YouTube.js InnerTube search exceeded its wall-clock deadline.'),
    { code: INNERTUBE_TIMEOUT_CODE, retryable: true },
  );
}

/**
 * Races provider work against a timeout budget. Whichever settles
 * first wins; a late loser is ignored, so a timed-out operation can never
 * emit success telemetry after the fact. Both sides carry handlers, so late
 * rejections are never unhandled.
 *
 * Cancellation limitation (verified against the installed youtubei.js
 * 18.0.0 API surface): `Innertube.create`, `search`, and `getContinuation`
 * accept no AbortSignal and expose no cancel operation, so a timed-out
 * operation is NOT cancelled — it may still complete in the background.
 * That is safe by construction here: its result is discarded (never
 * emitted, never returned), its rejection is already handled (never
 * unhandled), a late session success is not cached (the timed-out attempt
 * was already invalidated), and the page still rejects with
 * INNERTUBE_API_TIMEOUT inside the absolute page budget. No fake
 * cancellation is introduced: there is nothing to signal.
 *
 * This is the per-operation primitive. Page execution never calls it with the
 * full configured timeout directly — it goes through withInnertubeRemaining
 * so every operation shares the page's single absolute deadline.
 */
export function withInnertubeDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(innertubeTimeoutError()), timeoutMs);
  });
  const guarded = work.then(
    (value) => { if (timer) clearTimeout(timer); return value; },
    (error) => { if (timer) clearTimeout(timer); throw error; },
  );
  return Promise.race([guarded, timeout]);
}

/**
 * Page-deadline enforcement: races work against the time REMAINING until the
 * page's absolute deadline (established once in executeInnertubeRetrievalPage
 * from the configured timeout). Each successive provider operation therefore
 * gets a shrinking budget, and the page as a whole can never exceed the
 * configured timeout no matter how many operations it performs. An already-
 * exhausted deadline rejects immediately with the standard timeout error
 * (classified INNERTUBE_API_TIMEOUT downstream, like any other expiry).
 */
export function withInnertubeRemaining<T>(work: Promise<T>, deadlineAtMs: number): Promise<T> {
  const remainingMs = deadlineAtMs - Date.now();
  if (!(remainingMs > 0)) return Promise.reject(innertubeTimeoutError());
  return withInnertubeDeadline(work, remainingMs);
}

function classifyInnertubeError(error: unknown): Error & { code?: string; retryable?: boolean } {
  const existingCode = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (typeof existingCode === 'string' && existingCode.startsWith('INNERTUBE_API_')) {
    // Provider-raised errors (timeout, missing continuation, cooldown) keep
    // their specific codes so callers and retry policy can distinguish them.
    return error as Error & { code?: string; retryable?: boolean };
  }
  // Explicitly non-retryable input errors (missing channel id, session
  // without channel methods) must never be reclassified as retryable:
  // scheduling futile retries for them wastes queue attempts.
  if ((error as { retryable?: unknown })?.retryable === false) {
    return error as Error & { code?: string; retryable?: boolean };
  }
  const message = error instanceof Error ? error.message : String(error);
  const typed = new Error(`YouTube.js InnerTube search failed: ${message.slice(0, 300)}`) as Error & {
    code?: string;
    retryable?: boolean;
  };
  if (/429|too many requests|rate.?limit/i.test(message)) {
    typed.code = INNERTUBE_RATE_LIMITED_CODE;
    typed.retryable = true;
    return typed;
  }
  if (/ENOTFOUND|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network/i.test(message)) {
    typed.code = INNERTUBE_NETWORK_FAILURE_CODE;
    typed.retryable = true;
    return typed;
  }
  typed.code = INNERTUBE_FAILURE_CODE;
  typed.retryable = true;
  return typed;
}

export async function executeInnertubeRetrievalPage(request: RetrievalRequest): Promise<RetrievalPage> {
  // Single absolute page deadline: session creation, pacing, the initial
  // search, and every continuation share this one budget (see the timeout
  // contract on innertubeTimeoutMs). Operations arriving after it expired get
  // zero budget and fail immediately with INNERTUBE_API_TIMEOUT.
  const timeoutMs = innertubeTimeoutMs();
  const deadlineAtMs = Date.now() + timeoutMs;
  const remainingMs = innertubeCooldownRemainingMs();
  if (remainingMs > 0) {
    throw Object.assign(
      new Error(`YouTube.js provider cooling down for ${remainingMs}ms.`),
      { code: INNERTUBE_RATE_LIMITED_CODE, retryable: true, retryAfterMs: remainingMs },
    );
  }
  const lane = request.lane === 'VIDEO' ? 'VIDEO' : 'CHANNEL';
  const requestedOrdering = request.ordering === 'DATE' ? 'DATE' : 'RELEVANCE';
  // InnerTube search has no sort-by-date: relevance is the only available
  // order. Recorded truthfully; never misreported as DATE downstream.
  const actualOrdering = 'RELEVANCE';
  const rawCursor = request.cursor == null ? '' : String(request.cursor);
  const cursor = parseInnertubeCursorState(request.cursor);
  const pageNumber = cursor.pageNumber;
  const started = Date.now();
  // Telemetry identity: provider_call_events.id is UUID PRIMARY KEY, so it
  // must always be a valid UUID. The semantic request attribution lives in
  // requestId/runId/jobId/metadata — never in the UUID primary key.
  const base = {
    id: randomUUID(),
    provider: 'youtube-innertube',
    operation: 'search',
    requestId: `${request.queryRunId || 'adhoc'}:youtube-innertube:${lane.toLowerCase()}:p${pageNumber}`,
    runId: request.queryRunId,
    jobId: request.jobId,
    requestMetadata: {
      innertubePage: String(pageNumber),
      innertubeLane: lane,
      innertubeCursorMode: cursor.continuationToken ? 'TOKEN' : 'PAGE',
      requestedOrdering,
      innertubeOrdering: actualOrdering,
      ...(requestedOrdering === 'DATE' ? { orderingFallback: 'RELEVANCE_FALLBACK' } : {}),
    },
    attempt: 1,
    reservedCost: 0,
    policyVersion: 'provider-resilience-v1',
  };
  const timing = createInnertubeStageTiming();
  let sessionAttempt: Promise<InnertubeSession> | null = null;
  try {
    // A cursor that claims to be a token cursor but cannot be decoded must
    // never silently rewalk page 1 and persist its results as page N.
    if (rawCursor.startsWith(INNERTUBE_TOKEN_CURSOR_PREFIX) && !cursor.continuationToken) {
      throw Object.assign(
        new Error('InnerTube token cursor is malformed; refusing to rewalk page 1.'),
        // Deterministic input defect: retrying the same cursor cannot heal it.
        { code: INNERTUBE_CONTINUATION_UNAVAILABLE_CODE, retryable: false },
      );
    }
    // Exactly one pacing slot per actual outbound request: the initial search
    // is paced inside pacedSearch and each continuation inside
    // pacedContinuation. No pacing here — a second admission would halve
    // throughput and could expire queued pages before they search. Session
    // creation still consumes the page deadline below.
    sessionAttempt = getInnertubeSession();
    timing.sessionAttemptId = sessionAttemptIdOf(sessionAttempt);
    const sessionWaitStarted = Date.now();
    let session: InnertubeSession;
    try {
      session = await withInnertubeRemaining(sessionAttempt, deadlineAtMs);
    } catch (error) {
      // A deadline expiry during session creation must not wedge the shared
      // session forever: drop the attempt so the next page creates a fresh
      // session. Narrow: only the still-current pending attempt is cleared
      // (never a newer attempt, never a settled session).
      invalidateStuckSessionAttempt(sessionAttempt);
      throw error;
    } finally {
      timing.sessionWaitMs = Date.now() - sessionWaitStarted;
    }
    // Page N resumes directly from the persisted continuation token: ONE
    // provider request, independent of depth. Re-walking from page 1 would
    // spend (N-1) x 500ms of pacing alone before network time and cannot
    // reach deep pages inside the 30s page deadline (page 50 needs 24.5s of
    // pacing plus 50 responses). Numeric cursors are legacy/fallback only and
    // still walk live continuations for one page.
    //
    // APPROVED LIMITATION (P14): youtubei.js exposes no partial feed,
    // AbortSignal, or cancellation API. If the page deadline fires before the
    // one page-N request resolves, no page-N results exist to persist; the
    // provider must propagate INNERTUBE_API_TIMEOUT and the worker resumes
    // from the durable cursor instead of fabricating an empty page.
    const searchType = lane === 'VIDEO' ? 'video' : 'channel';
    let feed: InnertubeFeedLike | null;
    if (cursor.continuationToken) {
      feed = await pacedTokenContinuation(session, cursor.continuationToken, deadlineAtMs, timing);
    } else {
      feed = await pacedSearch(session, request.query, searchType, deadlineAtMs, timing);
      for (let walked = 1; walked < pageNumber; walked++) {
        if (!feed?.has_continuation || typeof feed.getContinuation !== 'function') {
          throw Object.assign(
            new Error(`YouTube.js InnerTube continuation unavailable for page ${pageNumber} (walk stopped at ${walked}).`),
            { code: INNERTUBE_CONTINUATION_UNAVAILABLE_CODE, retryable: true },
          );
        }
        // Rejections propagate with their original classification (429s arm
        // the cooldown, network errors stay network errors); only a genuinely
        // empty (null/undefined) continuation becomes CONTINUATION_UNAVAILABLE.
        // The walk shares the page deadline, so a stalled continuation cannot
        // stack another full timeout on top of the search that preceded it.
        const next = (await pacedContinuation(feed, deadlineAtMs, timing)) as InnertubeFeedLike | null;
        if (!next) {
          throw Object.assign(
            new Error(`YouTube.js InnerTube continuation returned no feed for page ${pageNumber}.`),
            { code: INNERTUBE_CONTINUATION_UNAVAILABLE_CODE, retryable: true },
          );
        }
        feed = next;
      }
    }
    const rawNodes = (lane === 'VIDEO' ? feed?.videos : feed?.channels) ?? [];
    const nodes: Array<InnertubeChannelLike & InnertubeVideoLike> = Array.isArray(rawNodes) ? rawNodes : [];
    // rawResultCount counts raw InnerTube results BEFORE mapping drops
    // invalid/unresolvable nodes — same metric semantics as the official
    // provider (items.length), which downstream yield math relies on.
    const rawResultCount = nodes.length;
    const channels = lane === 'VIDEO'
      ? mapInnertubeVideosToRaw(nodes)
      : mapInnertubeChannelsToRaw(nodes, request.country);
    // Never suppress a real continuation at the safety ceiling. The queue
    // policy turns the ceiling into PAGE_CEILING and hands the token cursor to
    // a linked TOKEN segment; only an actually absent continuation is
    // PROVIDER_EXHAUSTED.
    const hasMore = feed?.has_continuation === true;
    const continuationToken = hasMore ? innertubeContinuationToken(feed) : null;
    if (hasMore && !continuationToken) {
      // A parser change that hides the token must be visible: the numeric
      // fallback rewalks and is safe only for shallow pages.
      console.warn(JSON.stringify({
        event: 'innertube_continuation_token_missing',
        provider: 'youtube-innertube',
        runId: request.queryRunId ?? null,
        jobId: request.jobId ?? null,
        pageNumber,
        lane,
        timestamp: new Date().toISOString(),
      }));
    }
    recordInnertubeSessionSuccess(sessionAttempt);
    await emit({
      ...base, status: 'SUCCESS', latencyMs: Date.now() - started,
      actualCost: 0, occurredAt: new Date().toISOString(),
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing) },
    });
    return {
      channels,
      rawResultCount,
      // Token cursors make every page a single request. The numeric fallback
      // preserves legacy behavior if youtubei.js stops exposing the parsed
      // continuation item; it is never misreported as provider exhaustion.
      nextPageToken: hasMore
        ? encodeInnertubeCursor(pageNumber + 1, continuationToken)
        : null,
      providerCostUsd: 0,
      providerRequestId: request.queryRunId ? `${request.queryRunId}:youtube-innertube:${lane.toLowerCase()}:p${pageNumber}` : undefined,
    };
  } catch (error) {
    const typed = classifyInnertubeError(error);
    if (typed.code === INNERTUBE_RATE_LIMITED_CODE && !String(typed.message).includes('cooling down')) {
      innertubeCooldownUntilMs = Date.now() + innertubeCooldownMs();
    }
    const rotated = typed.code === INNERTUBE_TIMEOUT_CODE && timing.rpcAttempted && recordInnertubeSessionTimeout(sessionAttempt);
    await emit({
      ...base,
      status: typed.code === INNERTUBE_RATE_LIMITED_CODE ? 'RATE_LIMITED' : 'TRANSIENT_ERROR',
      latencyMs: Date.now() - started,
      actualCost: 0,
      errorClass: typed.code === INNERTUBE_RATE_LIMITED_CODE ? 'RATE_LIMIT' : typed.code === INNERTUBE_TIMEOUT_CODE ? 'TIMEOUT' : 'TRANSIENT',
      occurredAt: new Date().toISOString(),
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), ...(rotated ? { sessionRotated: 'true' } : {}) },
    });
    throw typed;
  }
}

registerRetrievalExecutor(YOUTUBE_INNERTUBE_PROVIDER, executeInnertubeRetrievalPage);

export interface InnertubeVideoDescription {
  videoId: string;
  title?: string;
  description: string;
  publishedAt?: string;
}


export type InnertubeAcquisitionStatus =
  | 'AVAILABLE'
  | 'AUTHORITATIVE_EMPTY'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'CONSENT_BLOCKED'
  | 'TEMPORARY_FAILURE'
  | 'INCOMPLETE_RESPONSE';

export interface InnertubeChannelAbout {
  status: InnertubeAcquisitionStatus;
  description?: string;
  links?: string[];
  country?: string;
  subscriberCount?: string;
  reason?: string;
}

/**
 * Keyless channel About fallback. Returns a structured status so temporary
 * provider pressure is retryable and is never mistaken for authoritative
 * empty evidence. Shares the module's cooldown and timeout contract.
 */
export async function fetchChannelAboutViaInnertube(
  channelId: string,
  opts: { jobId?: string } = {},
): Promise<InnertubeChannelAbout> {
  if (!channelId?.trim()) return { status: 'NOT_FOUND', reason: 'CHANNEL_ID_REQUIRED' };
  const started = Date.now();
  const base = {
    id: randomUUID(),
    provider: 'youtube-innertube',
    operation: 'channel-about',
    requestId: `adhoc:youtube-innertube:channel-about:${channelId}`,
    runId: undefined,
    jobId: opts.jobId,
    requestMetadata: { channelId },
    attempt: 1,
    reservedCost: 0,
    policyVersion: 'provider-resilience-v1',
  };
  const timing = createInnertubeStageTiming();
  const remainingMs = innertubeCooldownRemainingMs();
  if (remainingMs > 0) {
    await emit({
      ...base,
      status: 'RATE_LIMITED',
      latencyMs: Date.now() - started,
      actualCost: 0,
      occurredAt: new Date().toISOString(),
      errorClass: 'RATE_LIMIT' as const,
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), errorClass: 'COOLDOWN' },
    }).catch(() => undefined);
    return { status: 'RATE_LIMITED', reason: `COOLDOWN_${remainingMs}MS` };
  }
  const deadlineAtMs = Date.now() + innertubeTimeoutMs();
  let sessionAttempt: Promise<InnertubeSession> | null = null;
  const pacedCall = <T>(work: () => Promise<T>): Promise<T> => runPacedInnertubeCall(work, deadlineAtMs, timing);
  try {
    sessionAttempt = getInnertubeSession();
    timing.sessionAttemptId = sessionAttemptIdOf(sessionAttempt);
    const sessionWaitStarted = Date.now();
    let session: InnertubeSession;
    try {
      session = await withInnertubeRemaining(sessionAttempt, deadlineAtMs);
    } catch (error) {
      invalidateStuckSessionAttempt(sessionAttempt);
      throw error;
    } finally {
      timing.sessionWaitMs = Date.now() - sessionWaitStarted;
    }
    const getChannel = session.getChannel;
    if (typeof getChannel !== 'function') {
      await emit({
        ...base, status: 'TRANSIENT_ERROR' as const, latencyMs: Date.now() - started,
        actualCost: 0, occurredAt: new Date().toISOString(),
        errorClass: 'TRANSIENT' as const,
        requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), errorClass: 'CHANNEL_UNAVAILABLE' },
      }).catch(() => undefined);
      return { status: 'TEMPORARY_FAILURE', reason: 'INNERTUBE_CHANNEL_UNAVAILABLE' };
    }
    const channel = await pacedCall<any>(() => getChannel.call(session, channelId) as Promise<any>);
    if (!channel) {
      recordInnertubeSessionSuccess(sessionAttempt);
      await emit({
        ...base,
        status: 'SUCCESS',
        latencyMs: Date.now() - started,
        actualCost: 0,
        occurredAt: new Date().toISOString(),
        requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), acquisitionStatus: 'NOT_FOUND' },
      }).catch(() => undefined);
      return { status: 'NOT_FOUND', reason: 'CHANNEL_NOT_FOUND' };
    }
    let aboutNode: any = null;
    if (typeof channel.getAbout === 'function') {
      try {
        aboutNode = await pacedCall(() => channel.getAbout!());
      } catch (error) {
        // A missing About tab is authoritative empty; any other error is a
        // provider failure that must stay retryable.
        if (!/tab\s+"[^"]*"\s+not found/i.test(String((error as Error)?.message || ''))) throw error;
      }
    }
    const metadata = aboutNode?.metadata || aboutNode;
    const description = String(metadata?.description || '').trim();
    const rawLinks = Array.isArray(metadata?.links) || typeof metadata?.links?.map === 'function'
      ? metadata.links
      : [];
    const links = Array.from(rawLinks as Array<unknown>)
      .map((link: any) => typeof link === 'string'
        ? link.trim()
        : String(link?.link || link?.url || link?.target || link?.canonical_url || '').trim())
      .filter(Boolean);
    const country = String(metadata?.country || '').trim() || undefined;
    const subscriberCount = String(metadata?.subscriber_count || '').trim() || undefined;
    const status: InnertubeAcquisitionStatus = description || links.length || subscriberCount || country
      ? 'AVAILABLE'
      : 'AUTHORITATIVE_EMPTY';
    recordInnertubeSessionSuccess(sessionAttempt);
    await emit({
      ...base,
      status: 'SUCCESS',
      latencyMs: Date.now() - started,
      actualCost: 0,
      occurredAt: new Date().toISOString(),
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), acquisitionStatus: status },
    });
    return { status, description: description || undefined, links: links.length ? links : undefined, country, subscriberCount };
  } catch (error) {
    const typed = classifyInnertubeError(error);
    if (typed.code === INNERTUBE_RATE_LIMITED_CODE) {
      innertubeCooldownUntilMs = Date.now() + innertubeCooldownMs();
      await emit({
        ...base, status: 'RATE_LIMITED', latencyMs: Date.now() - started,
        actualCost: 0, occurredAt: new Date().toISOString(),
        errorClass: 'RATE_LIMIT' as const,
        requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), errorClass: 'RATE_LIMIT' },
      }).catch(() => undefined);
      return { status: 'RATE_LIMITED', reason: typed.message };
    }
    if (typed.code === INNERTUBE_TIMEOUT_CODE) {
      const rotated = timing.rpcAttempted && recordInnertubeSessionTimeout(sessionAttempt);
      await emit({
        ...base, status: 'TRANSIENT_ERROR' as const, latencyMs: Date.now() - started,
        actualCost: 0, occurredAt: new Date().toISOString(),
        errorClass: 'TIMEOUT' as const,
        requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), errorClass: 'TIMEOUT', ...(rotated ? { sessionRotated: 'true' } : {}) },
      }).catch(() => undefined);
      return { status: 'TEMPORARY_FAILURE', reason: typed.message };
    }
    const notFound = typed.code !== INNERTUBE_NETWORK_FAILURE_CODE && /not.?found|404/i.test(typed.message);
    if (notFound) {
      recordInnertubeSessionSuccess(sessionAttempt);
      await emit({
        ...base,
        status: 'SUCCESS',
        latencyMs: Date.now() - started,
        actualCost: 0,
        occurredAt: new Date().toISOString(),
        requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), acquisitionStatus: 'NOT_FOUND', errorClass: String(typed.code || 'UNKNOWN') },
      }).catch(() => undefined);
      return { status: 'NOT_FOUND', reason: typed.message };
    }
    await emit({
      ...base,
      status: 'TRANSIENT_ERROR' as const,
      latencyMs: Date.now() - started,
      actualCost: 0,
      occurredAt: new Date().toISOString(),
      errorClass: 'TRANSIENT' as const,
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), errorClass: String(typed.code || 'UNKNOWN') },
    }).catch(() => undefined);
    return { status: 'TEMPORARY_FAILURE', reason: typed.message };
  }
}

export interface InnertubeChannelDescriptions {
  items: InnertubeVideoDescription[];
  videosListed: number;
  videosAttempted: number;
  listingNote?: string;
}

export interface InnertubeChannelPlaylist {
  id?: string;
  name: string;
  description?: string;
}

export interface InnertubeChannelPlaylists {
  status: InnertubeAcquisitionStatus;
  items: InnertubeChannelPlaylist[];
  reason?: string;
}

function innertubeNodeText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const text = (value as { text?: unknown }).text;
    if (typeof text === 'string') return text;
    if (typeof (value as { toString?: unknown }).toString === 'function') {
      const rendered = String(value);
      if (rendered && rendered !== '[object Object]') return rendered;
    }
  }
  return '';
}

/** Pure parser for InnerTube channel playlist nodes (GridPlaylist, Playlist, LockupView). */
export function mapInnertubePlaylistsToEvidence(
  nodes: unknown[],
  maxPlaylists = 10,
): InnertubeChannelPlaylist[] {
  const out: InnertubeChannelPlaylist[] = [];
  const seen = new Set<string>();
  const limit = Math.min(20, Math.max(1, Math.floor(maxPlaylists || 10)));
  for (const raw of Array.isArray(nodes) ? nodes : []) {
    if (!raw || typeof raw !== 'object') continue;
    const node = raw as Record<string, any>;
    const contentType = String(node.content_type || '').toUpperCase();
    if (contentType && !['PLAYLIST', 'ALBUM', 'PODCAST', 'UNSPECIFIED'].includes(contentType)) continue;
    const id = String(node.id || node.content_id || '').trim();
    const name = (
      innertubeNodeText(node.title)
      || innertubeNodeText(node.metadata?.title)
      || innertubeNodeText(node.metadata?.title?.text)
    ).trim();
    if (!name) continue;
    const dedupeKey = id || name.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const description = (
      innertubeNodeText(node.description)
      || innertubeNodeText(node.description_snippet)
      || innertubeNodeText(node.metadata?.description)
    ).trim();
    out.push({ ...(id ? { id } : {}), name, description });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Keyless channel playlist discovery used by enrichment before the legacy
 * 100-unit search.list call. Returns a structured status so an authoritative
 * empty playlist tab does not trigger a paid fallback, while transient
 * failures remain distinguishable. Shares the module's cooldown/telemetry
 * contract and never touches the official API quota pool.
 */
export async function fetchChannelPlaylistsViaInnertube(
  channelId: string,
  opts: { maxPlaylists?: number; jobId?: string } = {},
): Promise<InnertubeChannelPlaylists> {
  if (!channelId?.trim()) return { status: 'NOT_FOUND', items: [], reason: 'CHANNEL_ID_REQUIRED' };
  const started = Date.now();
  const base = {
    id: randomUUID(),
    provider: 'youtube-innertube',
    operation: 'channel-playlists',
    requestId: `adhoc:youtube-innertube:channel-playlists:${channelId}`,
    runId: undefined,
    jobId: opts.jobId,
    requestMetadata: { channelId },
    attempt: 1,
    reservedCost: 0,
    policyVersion: 'provider-resilience-v1',
  };
  const timing = createInnertubeStageTiming();
  const remainingMs = innertubeCooldownRemainingMs();
  if (remainingMs > 0) {
    await emit({
      ...base,
      status: 'RATE_LIMITED',
      latencyMs: Date.now() - started,
      actualCost: 0,
      occurredAt: new Date().toISOString(),
      errorClass: 'RATE_LIMIT' as const,
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), errorClass: 'COOLDOWN' },
    }).catch(() => undefined);
    return { status: 'RATE_LIMITED', items: [], reason: `COOLDOWN_${remainingMs}MS` };
  }
  const deadlineAtMs = Date.now() + innertubeTimeoutMs();
  let sessionAttempt: Promise<InnertubeSession> | null = null;
  const pacedCall = <T>(work: () => Promise<T>): Promise<T> => runPacedInnertubeCall(work, deadlineAtMs, timing);
  try {
    sessionAttempt = getInnertubeSession();
    timing.sessionAttemptId = sessionAttemptIdOf(sessionAttempt);
    const sessionWaitStarted = Date.now();
    let session: InnertubeSession;
    try {
      session = await withInnertubeRemaining(sessionAttempt, deadlineAtMs);
    } catch (error) {
      invalidateStuckSessionAttempt(sessionAttempt);
      throw error;
    } finally {
      timing.sessionWaitMs = Date.now() - sessionWaitStarted;
    }
    if (typeof session.getChannel !== 'function') {
      throw Object.assign(new Error('InnerTube session cannot list channel playlists.'), {
        code: INNERTUBE_FAILURE_CODE,
        retryable: false,
      });
    }
    const channel = await pacedCall<any>(() => session.getChannel!.call(session, channelId) as Promise<any>);
    if (!channel) {
      recordInnertubeSessionSuccess(sessionAttempt);
      await emit({
        ...base,
        status: 'SUCCESS',
        latencyMs: Date.now() - started,
        actualCost: 0,
        occurredAt: new Date().toISOString(),
        requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), acquisitionStatus: 'NOT_FOUND' },
      }).catch(() => undefined);
      return { status: 'NOT_FOUND', items: [], reason: 'CHANNEL_NOT_FOUND' };
    }
    if (typeof channel.getPlaylists !== 'function') {
      throw Object.assign(new Error('InnerTube channel cannot list playlists.'), {
        code: INNERTUBE_FAILURE_CODE,
        retryable: false,
      });
    }
    let nodes: unknown[] = [];
    try {
      const tab = await pacedCall<{ playlists?: unknown }>(() => channel.getPlaylists());
      const raw = tab?.playlists;
      if (!Array.isArray(raw)) {
        // A response without a playlists array is incomplete, never an
        // authoritative empty tab: enrichment must still try its fallback.
        await emit({
          ...base,
          status: 'TRANSIENT_ERROR',
          latencyMs: Date.now() - started,
          actualCost: 0,
          errorClass: 'TRANSIENT',
          occurredAt: new Date().toISOString(),
          requestMetadata: {
            ...base.requestMetadata,
            ...stageTimingMetadata(timing),
            acquisitionStatus: 'INCOMPLETE_RESPONSE',
            errorClass: 'PLAYLISTS_PAYLOAD_MISSING',
          },
        }).catch(() => undefined);
        return { status: 'INCOMPLETE_RESPONSE', items: [], reason: 'PLAYLISTS_PAYLOAD_MISSING' };
      }
      nodes = raw;
    } catch (error) {
      // A channel with no playlists tab is authoritative empty, not an outage.
      if (!/tab\s+"[^"]*"\s+not found/i.test(String((error as Error)?.message || ''))) throw error;
      nodes = [];
    }
    const items = mapInnertubePlaylistsToEvidence(nodes, opts.maxPlaylists ?? 10);
    const status: InnertubeAcquisitionStatus = items.length ? 'AVAILABLE' : 'AUTHORITATIVE_EMPTY';
    recordInnertubeSessionSuccess(sessionAttempt);
    await emit({
      ...base,
      status: 'SUCCESS',
      latencyMs: Date.now() - started,
      actualCost: 0,
      occurredAt: new Date().toISOString(),
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), acquisitionStatus: status, playlistsFound: String(items.length) },
    });
    return { status, items };
  } catch (error) {
    const typed = classifyInnertubeError(error);
    if (typed.code === INNERTUBE_RATE_LIMITED_CODE && !String(typed.message).includes('cooling down')) {
      innertubeCooldownUntilMs = Date.now() + innertubeCooldownMs();
    }
    const rotated = typed.code === INNERTUBE_TIMEOUT_CODE && timing.rpcAttempted && recordInnertubeSessionTimeout(sessionAttempt);
    const notFound =
      typed.code !== INNERTUBE_RATE_LIMITED_CODE &&
      typed.code !== INNERTUBE_TIMEOUT_CODE &&
      typed.code !== INNERTUBE_NETWORK_FAILURE_CODE &&
      /not.?found|404/i.test(String(typed.message || ''));
    if (notFound) recordInnertubeSessionSuccess(sessionAttempt);
    await emit({
      ...base,
      status: typed.code === INNERTUBE_RATE_LIMITED_CODE ? 'RATE_LIMITED' : notFound ? 'SUCCESS' : 'TRANSIENT_ERROR',
      latencyMs: Date.now() - started,
      actualCost: 0,
      ...(notFound ? {} : { errorClass: typed.code === INNERTUBE_RATE_LIMITED_CODE ? 'RATE_LIMIT' as const : typed.code === INNERTUBE_TIMEOUT_CODE ? 'TIMEOUT' as const : 'TRANSIENT' as const }),
      occurredAt: new Date().toISOString(),
      requestMetadata: notFound
        ? { ...base.requestMetadata, ...stageTimingMetadata(timing), acquisitionStatus: 'NOT_FOUND', errorClass: typed.code }
        : { ...base.requestMetadata, ...stageTimingMetadata(timing), errorClass: typed.code, ...(rotated ? { sessionRotated: 'true' } : {}) },
    }).catch(() => undefined);
    return {
      status: typed.code === INNERTUBE_RATE_LIMITED_CODE ? 'RATE_LIMITED' : notFound ? 'NOT_FOUND' : 'TEMPORARY_FAILURE',
      items: [],
      reason: typed.message,
    };
  }
}

function innertubeVideoText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const text = (value as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
}

/**
 * Keyless recent-video descriptions for one channel over the shared
 * InnerTube session (pacing, cooldown, deadlines, and telemetry identical to
 * retrieval pages). One channel browse plus one metadata call per video,
 * bounded by maxVideos. Per-video 404/private/deleted videos are skipped,
 * never fatal; a 429 aborts the whole fetch so the caller can fall back.
 * Never touches the browser runtime or the YouTube Data API quota pool.
 */
export async function fetchChannelVideoDescriptionsViaInnertube(
  channelId: string,
  opts: { maxVideos?: number; jobId?: string } = {},
): Promise<InnertubeChannelDescriptions> {
  if (!channelId?.trim()) {
    throw Object.assign(new Error('InnerTube description fetch requires a channel id.'), {
      code: INNERTUBE_FAILURE_CODE,
      retryable: false,
    });
  }
  const maxVideos = Math.min(10, Math.max(1, Math.floor(opts.maxVideos ?? 10) || 10));
  const timeoutMs = innertubeTimeoutMs();
  const deadlineAtMs = Date.now() + timeoutMs;
  const remainingMs = innertubeCooldownRemainingMs();
  if (remainingMs > 0) {
    throw Object.assign(
      new Error(`YouTube.js provider cooling down for ${remainingMs}ms.`),
      { code: INNERTUBE_RATE_LIMITED_CODE, retryable: true, retryAfterMs: remainingMs },
    );
  }
  const started = Date.now();
  // Same UUID contract as retrieval pages above: id is always a valid UUID;
  // the semantic channel attribution lives in requestId + requestMetadata.
  const base = {
    id: randomUUID(),
    provider: 'youtube-innertube',
    operation: 'channel-video-descriptions',
    requestId: `adhoc:youtube-innertube:channel-descriptions:${channelId}`,
    runId: undefined,
    jobId: opts.jobId,
    requestMetadata: { channelId },
    attempt: 1,
    reservedCost: 0,
    policyVersion: 'provider-resilience-v1',
  };
  const timing = createInnertubeStageTiming();
  let sessionAttempt: Promise<InnertubeSession> | null = null;
  const pacedCall = <T>(work: () => Promise<T>): Promise<T> => runPacedInnertubeCall(work, deadlineAtMs, timing);
  let videosListed = 0;
  let videosAttempted = 0;
  const items: InnertubeVideoDescription[] = [];
  try {
    sessionAttempt = getInnertubeSession();
    timing.sessionAttemptId = sessionAttemptIdOf(sessionAttempt);
    const sessionWaitStarted = Date.now();
    let session: InnertubeSession;
    try {
      session = await withInnertubeRemaining(sessionAttempt, deadlineAtMs);
    } catch (error) {
      invalidateStuckSessionAttempt(sessionAttempt);
      throw error;
    } finally {
      timing.sessionWaitMs = Date.now() - sessionWaitStarted;
    }
    const rawChannel = session.getChannel;
    const rawBasicInfo = session.getBasicInfo;
    if (typeof rawChannel !== 'function' || typeof rawBasicInfo !== 'function') {
      throw Object.assign(new Error('InnerTube session cannot list channel videos.'), {
        code: INNERTUBE_FAILURE_CODE,
        retryable: false,
      });
    }
    const getChannel = rawChannel.bind(session);
    const getBasicInfo = rawBasicInfo.bind(session);
    let nodes: unknown[];
    try {
      const channel = await pacedCall<{ getVideos?: () => Promise<{ videos?: unknown }> }>(() => getChannel(channelId));
      let tab: { videos?: unknown } | null = null;
      try {
        // Missing videos tabs surface as InnertubeError Tab "<name>" not
        // found; match that shape narrowly so unrelated errors mentioning
        // videos still propagate.
        tab = await pacedCall<{ videos?: unknown } | null>(() => channel.getVideos?.() ?? Promise.resolve(null));
      } catch (error) {
        // Narrow match on the library's Tab "<name>" not found shape: a
        // missing videos tab is an empty listing, while any other error
        // (even one mentioning videos) must propagate.
        if (/tab\s+"[^"]*"\s+not found/i.test(String((error as Error)?.message || ''))) {
          tab = null;
        } else {
          throw error;
        }
      }
      const raw = tab?.videos;
      nodes = Array.isArray(raw) ? raw : [];
    } catch (error) {
      throw error;
    }
    const refs = nodes
      .map((node: any) => ({
        id: String(node?.content_id || node?.id || node?.video_id || ''),
        title: innertubeVideoText(node?.metadata?.title).slice(0, 120),
      }))
      .filter(ref => ref.id);
    videosListed = refs.length;
    for (const ref of refs.slice(0, maxVideos)) {
      videosAttempted += 1;
      try {
        const info = await pacedCall(() => getBasicInfo(ref.id));
        const basic = (info as any)?.basic_info;
        const description = String(basic?.short_description || '').trim();
        const publishedAt = String(basic?.publish_date || basic?.published_time || '').trim() || undefined;
        const title = ref.title.trim() || undefined;
        if (title || description) items.push({ videoId: ref.id, title, description, publishedAt });
      } catch (error) {
        // Order matters: service-level failures must never read as
        // per-video unavailability. A numeric non-404 status, or a message
        // carrying transient markers ('Service Unavailable' included),
        // aborts the whole fetch so pressure signals and retries survive.
        // Only a bare 404/private/deleted/removed signal skips one video.
        const status = (error as { status?: unknown })?.status;
        const statusCode = typeof status === 'number' ? status : Number(status);
        const message = String((error as Error)?.message || error || '');
        if (Number.isFinite(statusCode) && statusCode !== 0 && statusCode !== 404) throw error;
        if (/service|server|transient|timeout|network|rate.?limit|too many requests|quota|429|500|502|503|504/i.test(message)) throw error;
        if (/not.?found|private|deleted|removed|unavailable/i.test(message) || statusCode === 404) continue;
        throw error;
      }
    }
    recordInnertubeSessionSuccess(sessionAttempt);
    await emit({
      ...base, status: 'SUCCESS', latencyMs: Date.now() - started,
      actualCost: 0, occurredAt: new Date().toISOString(),
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), videosListed: String(videosListed), videosAttempted: String(videosAttempted), descriptionsRecovered: String(items.length) },
    });
    return { items, videosListed, videosAttempted };
  } catch (error) {
    const typed = classifyInnertubeError(error);
    if (typed.code === INNERTUBE_RATE_LIMITED_CODE && !String(typed.message).includes('cooling down')) {
      innertubeCooldownUntilMs = Date.now() + innertubeCooldownMs();
    }
    const rotated = typed.code === INNERTUBE_TIMEOUT_CODE && timing.rpcAttempted && recordInnertubeSessionTimeout(sessionAttempt);
    await emit({
      ...base,
      status: typed.code === INNERTUBE_RATE_LIMITED_CODE ? 'RATE_LIMITED' : 'TRANSIENT_ERROR',
      latencyMs: Date.now() - started,
      actualCost: 0,
      errorClass: typed.code === INNERTUBE_RATE_LIMITED_CODE ? 'RATE_LIMIT' : typed.code === INNERTUBE_TIMEOUT_CODE ? 'TIMEOUT' : 'TRANSIENT',
      occurredAt: new Date().toISOString(),
      requestMetadata: { ...base.requestMetadata, ...stageTimingMetadata(timing), videosListed: String(videosListed), videosAttempted: String(videosAttempted), descriptionsRecovered: String(items.length), ...(rotated ? { sessionRotated: 'true' } : {}) },
    });
    throw typed;
  }
}

/**
 * Benchmark outcome classifier: local provider-cooldown rejections (thrown
 * before any session or upstream request) must never be reported as YouTube
 * throttling, and their near-zero local latency must never contaminate fetch
 * latency percentiles. Local cooldown is identified by the provider code
 * PLUS the 'cooling down' message (upstream 429s share the code but never
 * the message). Pure and offline-testable.
 */
export type BenchmarkFetchOutcome = 'SUCCESS' | 'UPSTREAM_THROTTLED' | 'LOCAL_COOLDOWN' | 'FAILED';

export function classifyBenchmarkOutcome(error: unknown): Exclude<BenchmarkFetchOutcome, 'SUCCESS'> {
  const code = String((error as { code?: unknown })?.code || '');
  const message = String(error instanceof Error ? error.message : error || '');
  if (code === INNERTUBE_RATE_LIMITED_CODE && message.includes('cooling down')) {
    return 'LOCAL_COOLDOWN';
  }
  if (code === INNERTUBE_RATE_LIMITED_CODE || /429|too many requests|rate.?limit/i.test(message)) {
    return 'UPSTREAM_THROTTLED';
  }
  return 'FAILED';
}
