import assert from 'node:assert/strict';
import { assessCrawlAdmission, isAuxiliaryForOutcome, acquisitionOwnershipUrl } from './communitySurfacePolicy';

export const COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE = 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE';
/** Generic retry code for real inspection work that must run again without
 * being a capacity deferral. It is deliberately not attempt-free: the prior
 * inspection executed acquisition work (or must validate a stored locator),
 * so each durable attempt consumes budget. */
export const COMMUNITY_ACQUISITION_REQUIRED = 'COMMUNITY_ACQUISITION_REQUIRED';

export const COMMUNITY_RETRY_REASON = {
  NO_SURFACE: 'NO_SURFACE',
  BROWSER_RUNTIME_UNAVAILABLE: 'BROWSER_RUNTIME_UNAVAILABLE',
  COMMUNITY_REQUIRED_ACQUISITION_FAILURE: 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE',
  UPSTREAM_REQUIRED_ACQUISITION_FAILURE: 'UPSTREAM_REQUIRED_ACQUISITION_FAILURE'
} as const;

export type CommunityRetryReason = typeof COMMUNITY_RETRY_REASON[keyof typeof COMMUNITY_RETRY_REASON];
export type CommunityRetryReconciliationStatus = 'NONE' | 'RECONCILIATION_REQUIRED';
export type CommunityRetrySource = 'INSPECTION' | 'RECOVERY' | 'LEGACY';

export interface CommunityRetryObservation {
  required?: boolean;
  surface?: string;
  outcome: string;
  retryable: boolean;
  retryAt?: number;
  failureClass?: string;
  requestedUrl?: string;
  rootUrl?: string;
  relevanceTier?: string;
  telemetry?: {
    pagesInspected?: unknown;
    requestsStarted?: unknown;
    redirectsFollowed?: unknown;
  };
}

export interface CommunityRetryDirective {
  /**
   * Channel-level accounting: an attempt-free directive schedules a durable
   * retry without incrementing the channel's `scan_attempts`. This does NOT
   * decide job-level execution accounting — the retry worker grants
   * attempt-free *execution* (claim increment undone) only when `retryReason`
   * is BROWSER_RUNTIME_UNAVAILABLE, i.e. every retry-owning failure proves no
   * acquisition work started. Genuine failures consume one job attempt each.
   */
  attemptFree: boolean;
  code: string;
  retryAt?: number;
  reason: string;
  retryReason: CommunityRetryReason;
  /** Per-seed rendered click-window progress durably carried into the next
   * retry. Keys are normalized seed URLs; values count controls already
   * examined. Omitted when no rendered window progressed. */
  clickOffsets?: Record<string, number>;
}

export interface CommunityRetryJobMetadata {
  retryLifecycleVersion: 2;
  retryReason: CommunityRetryReason;
  retryCode: string;
  retrySource: CommunityRetrySource;
  retryObservedAt: string;
  reconciliationStatus: CommunityRetryReconciliationStatus;
  reconciliationReason?: string;
  reconciliationObservedAt?: string;
  /** Durable per-seed click-window progress (see CommunityRetryDirective). */
  clickOffsets?: Record<string, number>;
  reconciliationHistory?: Array<{
    status: CommunityRetryReconciliationStatus;
    reason: string;
    observedAt: string;
  }>;
}

const ATTEMPT_FREE_CODES = new Set([
  'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE',
  'BROWSER_RUNTIME_UNAVAILABLE',
  'REMOTE_BROWSER_UNAVAILABLE',
  'BROWSER_BINARY_MISSING',
  'BROWSER_LINUX_DEPENDENCY_MISSING',
  'BROWSER_PERMISSION_DENIED',
  'BROWSER_LAUNCH_FAILED',
  'YOUTUBE_PROVIDERS_COOLING_DOWN',
  'YOUTUBE_PROVIDER_POOL_EXHAUSTED',
  'YOUTUBE_RUNTIME_RATE_PRESSURE',
  'YOUTUBE_RECENT_VIDEO_ACQUISITION_FAILED',
  'PROVIDER_COOLDOWN',
  'PROVIDER_CONCURRENCY_CAP_EXCEEDED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const ATTEMPT_FREE_CLASSES = new Set(['TIMEOUT', 'RATE_LIMIT', 'TRANSIENT', 'CREDENTIALS_EXHAUSTED']);
const BROWSER_RUNTIME_FAILURES = new Set([
  'BROWSER_BINARY_MISSING',
  // Remote Browserless deferral (cooldown/waking/queue-full/connect): no
  // acquisition work started on the target, so it defers attempt-free like
  // other browser-runtime/capacity waits.
  'REMOTE_BROWSER_UNAVAILABLE',
  'BROWSER_LINUX_DEPENDENCY_MISSING',
  'BROWSER_PERMISSION_DENIED',
  'BROWSER_LAUNCH_FAILED',
  'BROWSER_RUNTIME_UNAVAILABLE',
  // Browser-gate saturation rejects the crawl before admission: no acquisition
  // work started. Classified here (not via browser-capability marking, which
  // stays healthy) so saturation defers attempt-free like other capacity.
  'RENDERED_FALLBACK_SATURATED'
]);

export function isBrowserRuntimeFailureClass(value: unknown): boolean {
  return BROWSER_RUNTIME_FAILURES.has(String(value || '').toUpperCase());
}

const UPSTREAM_ACQUISITION_SURFACES = new Set([
  'YOUTUBE_ABOUT',
  'RECENT_VIDEO_DESCRIPTIONS',
]);

/**
 * Surface-aware retry attribution (PR #434 item 7). Browser/runtime crashes
 * are operationally distinct; YouTube About / recent-video-description
 * acquisition failures are upstream YouTube failures; everything else —
 * creator websites, social profiles, channel external links, Discord
 * validation — is a community-owned acquisition failure. The `surface`
 * parameter is optional for backward compatibility: an unknown surface
 * classifies non-browser failures as COMMUNITY (the retryable acquisition
 * surface set is community-owned by default; upstream must be proven by
 * surface, never assumed by default).
 */
export function surfaceAwareRetryReason(surface: unknown, failureClass: unknown): CommunityRetryReason {
  if (isBrowserRuntimeFailureClass(failureClass)) {
    return COMMUNITY_RETRY_REASON.BROWSER_RUNTIME_UNAVAILABLE;
  }
  if (UPSTREAM_ACQUISITION_SURFACES.has(String(surface || ''))) {
    return COMMUNITY_RETRY_REASON.UPSTREAM_REQUIRED_ACQUISITION_FAILURE;
  }
  return COMMUNITY_RETRY_REASON.COMMUNITY_REQUIRED_ACQUISITION_FAILURE;
}

export function retryReasonForFailureClass(failureClass: unknown, surface?: unknown): CommunityRetryReason {
  if (surface === undefined) {
    return isBrowserRuntimeFailureClass(failureClass)
      ? COMMUNITY_RETRY_REASON.BROWSER_RUNTIME_UNAVAILABLE
      : COMMUNITY_RETRY_REASON.COMMUNITY_REQUIRED_ACQUISITION_FAILURE;
  }
  return surfaceAwareRetryReason(surface, failureClass);
}

function normalizedErrorCodes(error: any): string[] {
  return [error?.code, error?.cause?.code]
    .map(value => String(value ?? '').trim().toUpperCase())
    .filter(Boolean);
}

function normalizedErrorClasses(error: any): string[] {
  return [error?.errorClass, error?.cause?.errorClass]
    .map(value => String(value ?? '').trim().toUpperCase())
    .filter(Boolean);
}

export function retryReasonFromError(error: any, surface?: unknown): CommunityRetryReason {
  // Wrapped errors may carry a generic top-level code while the cause holds
  // the authoritative browser-runtime class. Prefer any browser-runtime value
  // across both code fields before falling back to the first available one.
  const candidates = [
    error?.code,
    error?.cause?.code,
    error?.errorClass,
    error?.cause?.errorClass,
  ].filter(value => value !== undefined && value !== null && value !== '');
  const failureClass = candidates.find(value => isBrowserRuntimeFailureClass(value)) ?? candidates[0];
  return retryReasonForFailureClass(failureClass, surface);
}

export function buildCommunityRetryJobMetadata(args: {
  code: string;
  retryReason: CommunityRetryReason;
  retrySource?: CommunityRetrySource;
  observedAt?: string;
  clickOffsets?: Record<string, number>;
}): CommunityRetryJobMetadata {
  return {
    retryLifecycleVersion: 2,
    retryReason: args.retryReason,
    retryCode: args.code,
    retrySource: args.retrySource || 'INSPECTION',
    retryObservedAt: args.observedAt || new Date().toISOString(),
    reconciliationStatus: 'NONE',
    ...(args.clickOffsets && Object.keys(args.clickOffsets).length ? { clickOffsets: { ...args.clickOffsets } } : {})
  };
}

/** Standard priority for older community acquisition retries. */
export const COMMUNITY_ACQUISITION_RETRY_PRIORITY = 15;
/** Higher priority for freshly confirmed admissions so new creators crawl ahead of old retries (below manual 25 and VERIFY 30). */
export const COMMUNITY_ACQUISITION_FRESH_PRIORITY = 20;

export function communityAcquisitionRetryKey(channelId: string): string {
  return `community-acquisition-retry:${channelId}`;
}

export interface CommunityCachedMetadata {
  channelName?: string;
  youtubeUrl?: string;
  description?: string;
  videoTitles?: string[];
  videoDescriptions?: string[];
  videoDescriptionsAuthoritative?: boolean;
  aboutEvidenceAuthoritative?: boolean;
  aboutEvidenceObservedAt?: string;
  videos?: Array<{ id?: string; title?: string; description?: string }>;
  channelLinks?: string[];
  playlists?: Array<{ id?: string; name: string; description?: string }>;
  locationTag?: string;
  subscriberCount?: string;
  channelThumbnailUrl?: string;
  countryMetadataStatus?: string;
  detectedLanguages?: Array<{ language: string; confidence?: number; source?: string }>;
  queryRunId?: string;
  queryPageNumber?: number;
}

const MAX_CACHED_DESCRIPTION_CHARS = 4_000;
const MAX_CACHED_VIDEO_ITEMS = 10;
const MAX_CACHED_VIDEO_TITLES = 15;
const MAX_CACHED_VIDEO_TITLE_CHARS = 200;
const MAX_CACHED_VIDEO_DESC_CHARS = 2_000;
const MAX_CACHED_LINKS = 30;
const MAX_CACHED_LINK_CHARS = 500;
const MAX_CACHED_PLAYLISTS = 10;
const MAX_CACHED_URL_CHARS = 1_000;
const MAX_CACHED_LANGUAGES = 5;

const COMMUNITY_URL_PRIORITY_PATTERN = /(discord\.(?:gg|com\/invite)|discordapp\.com\/invite|whop\.com|skool\.com|circle\.so|patreon\.com|t\.me|telegram\.me|linktr\.ee|beacons\.ai|stan\.store|bio\.link|solo\.to)/i;

function trimText(value: unknown, maxChars: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/**
 * Authoritative untruncated YouTube About evidence (bio + external links) is
 * reusable for 30 days. PR A 1h live telemetry showed retries re-fetching About
 * on 91.4% of attempts (336/hr) when the window was 24h, saturating Node CPU
 * at 100.6% of 1 core (eventLoopLagMaxMs p90 5.9s) while pacer wait was only 1.3%.
 */
export const ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function isFreshAuthoritativeAboutEvidence(input: {
  aboutEvidenceAuthoritative?: unknown;
  aboutEvidenceObservedAt?: unknown;
  nowMs?: number;
  maxAgeMs?: number;
}): boolean {
  if (input.aboutEvidenceAuthoritative !== true) return false;
  if (typeof input.aboutEvidenceObservedAt !== 'string' || !input.aboutEvidenceObservedAt.trim()) return false;
  const observedMs = Date.parse(input.aboutEvidenceObservedAt);
  if (!Number.isFinite(observedMs)) return false;
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const maxAgeMs = typeof input.maxAgeMs === 'number' && Number.isFinite(input.maxAgeMs) && input.maxAgeMs > 0
    ? input.maxAgeMs
    : ADMISSION_ABOUT_EVIDENCE_MAX_AGE_MS;
  const ageMs = nowMs - observedMs;
  return ageMs >= 0 && ageMs <= maxAgeMs;
}

function prioritizeCommunityLinksWithStatus(rawLinks: unknown[]): { links: string[]; truncated: boolean } {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const item of rawLinks) {
    if (typeof item !== 'string') continue;
    const link = item.trim();
    if (!link) continue;
    if (link.length > MAX_CACHED_LINK_CHARS) {
      truncated = true;
      continue;
    }
    if (seen.has(link)) continue;
    seen.add(link);
    cleaned.push(link);
  }
  const priority = cleaned.filter(link => COMMUNITY_URL_PRIORITY_PATTERN.test(link));
  const rest = cleaned.filter(link => !COMMUNITY_URL_PRIORITY_PATTERN.test(link));
  const merged = [...priority, ...rest];
  if (merged.length > MAX_CACHED_LINKS) truncated = true;
  return { links: merged.slice(0, MAX_CACHED_LINKS), truncated };
}

/**
 * Bound creator evidence carried on a RETRY_COMMUNITY_ACQUISITION job payload
 * so Gate 3 can reuse cached bio/video/link metadata (avoiding forceLiveFetch)
 * without bloating the jobs table. If any video description had to be
 * truncated, `videoDescriptionsAuthoritative` is cleared so Gate 3 never
 * treats truncated text as complete acquisition evidence. Likewise, if the
 * channel bio or links list was truncated (or timestamp invalid),
 * `aboutEvidenceAuthoritative` is cleared so Gate 3 still fetches live About.
 */
export function boundCommunityCachedRawDetails(candidate: {
  channelName?: string;
  youtubeUrl?: string;
  description?: string;
  videoTitles?: string[];
  videoDescriptions?: string[];
  videoDescriptionsAuthoritative?: boolean;
  aboutEvidenceAuthoritative?: boolean;
  aboutEvidenceObservedAt?: string;
  videos?: Array<{ id?: string; title?: string; description?: string }>;
  channelLinks?: string[];
  playlists?: Array<{ id?: string; name: string; description?: string }>;
  locationTag?: string;
  subscriberCount?: string;
  channelThumbnailUrl?: string;
  countryMetadataStatus?: string;
  detectedLanguages?: Array<{ language: string; confidence?: number; source?: string }>;
  queryRunId?: string;
  queryPageNumber?: number;
}): CommunityCachedMetadata {
  let descriptionsTruncated = false;
  const rawDescription = typeof candidate.description === 'string' ? candidate.description.trim() : '';
  const descriptionTruncated = rawDescription.length > MAX_CACHED_DESCRIPTION_CHARS;
  const description = trimText(candidate.description, MAX_CACHED_DESCRIPTION_CHARS);
  const videoTitles = Array.isArray(candidate.videoTitles)
    ? candidate.videoTitles
      .filter((title): title is string => typeof title === 'string')
      .map(title => trimText(title, MAX_CACHED_VIDEO_TITLE_CHARS))
      .filter(Boolean)
      .slice(0, MAX_CACHED_VIDEO_TITLES)
    : [];
  const rawVideoDescs = Array.isArray(candidate.videoDescriptions) ? candidate.videoDescriptions : [];
  if (rawVideoDescs.length > MAX_CACHED_VIDEO_ITEMS) descriptionsTruncated = true;
  const videoDescriptions = rawVideoDescs
    .slice(0, MAX_CACHED_VIDEO_ITEMS)
    .filter((desc): desc is string => typeof desc === 'string')
    .map((desc) => {
      const trimmed = desc.trim();
      if (trimmed.length > MAX_CACHED_VIDEO_DESC_CHARS) {
        descriptionsTruncated = true;
        return trimmed.slice(0, MAX_CACHED_VIDEO_DESC_CHARS);
      }
      return trimmed;
    })
    .filter(Boolean);
  const rawVideos = candidate.videoDescriptionsAuthoritative && Array.isArray(candidate.videos)
    ? candidate.videos
    : undefined;
  if (rawVideos && rawVideos.length > MAX_CACHED_VIDEO_ITEMS) descriptionsTruncated = true;
  const videos = rawVideos
    ? rawVideos.slice(0, MAX_CACHED_VIDEO_ITEMS).map(video => {
      const rawDesc = typeof video?.description === 'string' ? video.description.trim() : '';
      if (rawDesc.length > MAX_CACHED_VIDEO_DESC_CHARS) descriptionsTruncated = true;
      return {
        ...(video?.id ? { id: trimText(String(video.id), 64) } : {}),
        ...(video?.title ? { title: trimText(String(video.title), MAX_CACHED_VIDEO_TITLE_CHARS) } : {}),
        ...(rawDesc ? { description: rawDesc.slice(0, MAX_CACHED_VIDEO_DESC_CHARS) } : {}),
      };
    })
    : undefined;
  const linkResult = Array.isArray(candidate.channelLinks)
    ? prioritizeCommunityLinksWithStatus(candidate.channelLinks)
    : { links: [], truncated: false };
  const channelLinks = linkResult.links;
  const playlists = Array.isArray(candidate.playlists)
    ? candidate.playlists
      .filter(p => p && typeof p === 'object' && typeof p.name === 'string' && p.name.trim())
      .slice(0, MAX_CACHED_PLAYLISTS)
      .map(p => ({
        ...(p.id ? { id: trimText(String(p.id), 120) } : {}),
        name: trimText(p.name, MAX_CACHED_VIDEO_TITLE_CHARS),
        ...(p.description ? { description: trimText(String(p.description), 300) } : {}),
      }))
    : undefined;
  const detectedLanguages = Array.isArray(candidate.detectedLanguages)
    ? candidate.detectedLanguages
      .filter(lang => lang && typeof lang === 'object' && typeof lang.language === 'string' && lang.language.trim())
      .slice(0, MAX_CACHED_LANGUAGES)
      .map(lang => ({
        language: trimText(lang.language, 40),
        ...(typeof lang.confidence === 'number' && Number.isFinite(lang.confidence) ? { confidence: lang.confidence } : {}),
        ...(typeof lang.source === 'string' && lang.source.trim() ? { source: trimText(lang.source, 60) } : {}),
      }))
    : [];
  const authoritativePreserved = candidate.videoDescriptionsAuthoritative === true && !descriptionsTruncated;
  const observedAtValid = typeof candidate.aboutEvidenceObservedAt === 'string'
    && candidate.aboutEvidenceObservedAt.trim().length > 0
    && Number.isFinite(Date.parse(candidate.aboutEvidenceObservedAt));
  const aboutAuthoritativePreserved =
    candidate.aboutEvidenceAuthoritative === true
    && observedAtValid
    && !descriptionTruncated
    && !linkResult.truncated;
  return {
    ...(candidate.channelName ? { channelName: trimText(candidate.channelName, 200) } : {}),
    ...(candidate.youtubeUrl ? { youtubeUrl: trimText(String(candidate.youtubeUrl), MAX_CACHED_URL_CHARS) } : {}),
    ...(description ? { description } : {}),
    ...(videoTitles.length ? { videoTitles } : {}),
    ...(videoDescriptions.length ? { videoDescriptions } : {}),
    ...(authoritativePreserved ? { videoDescriptionsAuthoritative: true } : {}),
    ...(aboutAuthoritativePreserved
      ? {
          aboutEvidenceAuthoritative: true,
          aboutEvidenceObservedAt: new Date(Date.parse(candidate.aboutEvidenceObservedAt!)).toISOString(),
        }
      : {}),
    ...(videos && videos.length ? { videos } : {}),
    ...(channelLinks.length ? { channelLinks } : {}),
    ...(playlists && playlists.length ? { playlists } : {}),
    ...(candidate.locationTag ? { locationTag: trimText(candidate.locationTag, 120) } : {}),
    ...(candidate.subscriberCount ? { subscriberCount: trimText(candidate.subscriberCount, 60) } : {}),
    ...(candidate.channelThumbnailUrl ? { channelThumbnailUrl: trimText(String(candidate.channelThumbnailUrl), MAX_CACHED_URL_CHARS) } : {}),
    ...(candidate.countryMetadataStatus ? { countryMetadataStatus: trimText(String(candidate.countryMetadataStatus), 80) } : {}),
    ...(detectedLanguages.length ? { detectedLanguages } : {}),
    ...(candidate.queryRunId ? { queryRunId: trimText(String(candidate.queryRunId), 120) } : {}),
    ...(typeof candidate.queryPageNumber === 'number' && Number.isFinite(candidate.queryPageNumber)
      ? { queryPageNumber: Math.trunc(candidate.queryPageNumber) }
      : {}),
  };
}

/**
 * Reconstruct DiscoveredChannelRaw for inspectAndValidateChannel from a
 * RETRY_COMMUNITY_ACQUISITION payload carrying bounded cachedMetadata.
 * Validates field shapes strictly and returns undefined when no valid
 * cachedMetadata is present so malformed or legacy payloads never crash workers.
 */
export function rawDetailsFromCommunityRetryPayload(
  channel: { channel_id: string; channel_name: string; youtube_url: string; subscriber_count?: string; channel_thumbnail_url?: string },
  payload: Record<string, any> | null | undefined,
): Record<string, any> | undefined {
  const cached = payload?.cachedMetadata as Record<string, any> | undefined;
  if (!cached || typeof cached !== 'object' || Array.isArray(cached)) return undefined;
  const stringArray = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
  const videos = Array.isArray(cached.videos)
    ? cached.videos
      .filter((v): v is Record<string, any> => Boolean(v) && typeof v === 'object' && !Array.isArray(v))
      .map(v => ({
        ...(typeof v.id === 'string' && v.id.trim() ? { id: v.id } : {}),
        ...(typeof v.title === 'string' ? { title: v.title } : {}),
        ...(typeof v.description === 'string' ? { description: v.description } : {}),
      }))
    : undefined;
  const playlists = Array.isArray(cached.playlists)
    ? cached.playlists
      .filter((p): p is Record<string, any> => Boolean(p) && typeof p === 'object' && !Array.isArray(p) && typeof p.name === 'string' && p.name.trim().length > 0)
      .map(p => ({
        ...(typeof p.id === 'string' && p.id.trim() ? { id: p.id } : {}),
        name: p.name,
        ...(typeof p.description === 'string' ? { description: p.description } : {}),
      }))
    : undefined;
  const detectedLanguages = Array.isArray(cached.detectedLanguages)
    ? cached.detectedLanguages
      .filter((l): l is Record<string, any> => Boolean(l) && typeof l === 'object' && !Array.isArray(l) && typeof l.language === 'string' && l.language.trim().length > 0)
      .map(l => ({
        language: l.language,
        ...(typeof l.confidence === 'number' && Number.isFinite(l.confidence) ? { confidence: l.confidence } : {}),
        ...(typeof l.source === 'string' ? { source: l.source } : {}),
      }))
    : undefined;
  const restoredDescription = typeof cached.description === 'string' ? cached.description : '';
  const restoredLinks = stringArray(cached.channelLinks);
  const rawCachedLinksCount = Array.isArray(cached.channelLinks) ? cached.channelLinks.length : 0;
  const restoredAboutWithinBounds =
    restoredDescription.trim().length <= MAX_CACHED_DESCRIPTION_CHARS
    && rawCachedLinksCount <= MAX_CACHED_LINKS
    && restoredLinks.length <= MAX_CACHED_LINKS
    && restoredLinks.every(link => link.length <= MAX_CACHED_LINK_CHARS);
  return {
    channelId: channel.channel_id,
    channelName: typeof cached.channelName === 'string' && cached.channelName.trim() ? cached.channelName : channel.channel_name,
    youtubeUrl: typeof cached.youtubeUrl === 'string' && cached.youtubeUrl.trim() ? cached.youtubeUrl : channel.youtube_url,
    description: restoredDescription,
    videoTitles: stringArray(cached.videoTitles),
    videoDescriptions: stringArray(cached.videoDescriptions),
    videoDescriptionsAuthoritative: cached.videoDescriptionsAuthoritative === true,
    ...(cached.aboutEvidenceAuthoritative === true
      && restoredAboutWithinBounds
      && typeof cached.aboutEvidenceObservedAt === 'string'
      && cached.aboutEvidenceObservedAt.trim().length > 0
      && Number.isFinite(Date.parse(cached.aboutEvidenceObservedAt))
      ? {
          aboutEvidenceAuthoritative: true,
          aboutEvidenceObservedAt: new Date(Date.parse(cached.aboutEvidenceObservedAt)).toISOString(),
        }
      : {}),
    ...(videos && videos.length ? { videos } : {}),
    channelLinks: restoredLinks,
    ...(playlists && playlists.length ? { playlists } : {}),
    ...(typeof cached.locationTag === 'string' ? { locationTag: cached.locationTag } : {}),
    subscriberCount: typeof cached.subscriberCount === 'string' ? cached.subscriberCount : channel.subscriber_count,
    channelThumbnailUrl: typeof cached.channelThumbnailUrl === 'string' ? cached.channelThumbnailUrl : channel.channel_thumbnail_url,
    ...(typeof cached.countryMetadataStatus === 'string' ? { countryMetadataStatus: cached.countryMetadataStatus } : {}),
    ...(detectedLanguages && detectedLanguages.length ? { detectedLanguages } : {}),
    ...(typeof cached.queryRunId === 'string' ? { queryRunId: cached.queryRunId } : {}),
    ...(typeof cached.queryPageNumber === 'number' && Number.isFinite(cached.queryPageNumber) ? { queryPageNumber: Math.trunc(cached.queryPageNumber) } : {}),
  };
}

export function isAttemptFreeCommunityFailure(error: any): boolean {
  if (!error) return false;
  const codes = normalizedErrorCodes(error);
  const errorClasses = normalizedErrorClasses(error);
  const status = Number(error.status ?? error.statusCode ?? error.response?.status ?? error.cause?.status);
  return error.retryable === true && (
    codes.some(code => ATTEMPT_FREE_CODES.has(code)) ||
    errorClasses.some(errorClass => ATTEMPT_FREE_CLASSES.has(errorClass)) ||
    [408, 425, 429, 500, 502, 503, 504].includes(status)
  );
}

/**
 * Ceiling for provider-requested retry delays. Matches failJob's own backoff
 * ceiling (900s): a single Retry-After header or provider timestamp must
 * never park a retry job beyond the queue's own maximum backoff horizon.
 * Unbounded values previously produced PENDING jobs with far-future run_after
 * that read as permanently stuck at attempts=0.
 */
export const MAX_COMMUNITY_RETRY_DELAY_MS = 900_000;

export function clampRetryAtTimestamp(value: number | undefined, now = Date.now()): number | undefined {
  if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) return undefined;
  if (!Number.isFinite(value)) return now + MAX_COMMUNITY_RETRY_DELAY_MS;
  if (value <= now) return value;
  return Math.min(value, now + MAX_COMMUNITY_RETRY_DELAY_MS);
}

export function retryAtFromUnknown(error: any, now = Date.now()): number | undefined {
  const direct = Number(error?.retryAt ?? error?.cause?.retryAt);
  if (Number.isFinite(direct) && direct > 0) return clampRetryAtTimestamp(direct, now);
  const retryAfterMs = Number(error?.retryAfterMs ?? error?.cause?.retryAfterMs);
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return clampRetryAtTimestamp(now + retryAfterMs, now);
  return undefined;
}

/**
 * Bound a persisted retry timestamp (number epoch-ms or parseable date string)
 * to the same 15-minute ceiling used by queue backoff. Invalid/out-of-range
 * values are dropped rather than producing an Invalid Date or an unbounded
 * future run_after.
 */
export function clampPersistedRetryAt(value: unknown, now = Date.now()): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const numeric = typeof value === 'number'
    ? value
    : (() => { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : NaN; })();
  if (!Number.isFinite(numeric) || Math.abs(numeric) > 8640000000000000) return undefined;
  const clamped = clampRetryAtTimestamp(numeric, now);
  return clamped === undefined ? undefined : new Date(clamped).toISOString();
}

/**
 * Preserve the specific remote-capacity code through the queue's direct
 * catch path; every other attempt-free failure keeps the generic capacity
 * deferral code. Case-insensitive because wrapped errors may carry either
 * casing in `code`/`cause.code`.
 */
export function communityDeferralCodeForError(error: any): string {
  return normalizedErrorCodes(error).includes('REMOTE_BROWSER_UNAVAILABLE')
    ? 'REMOTE_BROWSER_UNAVAILABLE'
    : COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE;
}

/**
 * Failure classes that are deterministically permanent under the existing
 * acquisition model: refetching the same URL cannot change the outcome, so
 * they must never own community retry work. Narrow by design — transient
 * failures (network failures, timeouts, 429s, 5xx/transient HTTP, browser
 * runtime/capacity classes) are NOT in this set and stay retryable.
 */
const DETERMINISTICALLY_PERMANENT_FAILURE_CLASSES = new Set([
  'UNSUPPORTED_CONTENT_TYPE',
  // Confirmed permanent barriers are terminal: refetching the identical
  // login form / paywall cannot produce community evidence. Rate limits,
  // 403s, 999s, NO_PAGE, transient/network/bot failures stay retryable per
  // bounded policy (uncertain barrier → retryable; conclusive → terminal).
  'LOGIN_WALL',
  'PAYWALL_WALL',
  // Conclusive permanent block established over bounded identical retries
  // (see permanentBlockDetection.ts): terminal, never owns retry.
  'PERMANENT_ACCESS_BLOCK',
  // The crawler's redirect budget is fixed (CRAWLER_MAX_REDIRECT_HOPS) and the
  // same URL deterministically exhausts it, so an identical refetch cannot
  // complete. Backlog observations persisted with retryable:true before this
  // became non-retryable must also stop owning retry. The hop cap and per-hop
  // SSRF checks are unchanged; only retry spend is removed.
  'REDIRECT_LIMIT',
]);

/**
 * Static budget-gap partials that may own bounded retry when the
 * partial-static flag enables them. Independent of relevance: relevance
 * never decides retry eligibility for these rows.
 */
export const STATIC_BUDGET_GAP_FAILURE_CLASS = 'STATIC_BUDGET_GAP';

/**
 * Failure classes on FOUND rows that may still own bounded recovery: the
 * run retained invite(s) but left a retryable required gap outstanding
 * (FOUND_REQUIRED_GAP). Ordinary FOUND rows (no failure class) never retry.
 * Callers additionally apply consecutive-tail suppression by seed URL.
 * Exported so scheduler wiring uses the identical set (single source).
 */
export const FOUND_GAP_RETRYABLE_FAILURE_CLASSES = new Set([
  'REQUIRED_UNVISITED_BUDGET_GAP',
  'RENDERED_TIMEOUT',
  // Page-budget exhaustion with eligible requests still queued: the retained
  // invite is kept while the unchecked pages own bounded recovery.
  'RENDERED_BUDGET_EXPIRED',
  'RENDERED_PARTIAL_COVERAGE',
  // Interaction gap: invite(s) retained but an evidence-bearing control
  // (join button/tab/accordion) failed or was skipped, so content was never
  // examined. Unlike ordinary FOUND rows this gap owns bounded recovery.
  'RENDERED_INTERACTION_GAP',
]);

export function isCommunityRetryableObservation(item: CommunityRetryObservation): boolean {
  // Both failed and partially-inspected required community observations own
  // retries: partial coverage is recoverable/inconclusive, never a terminal
  // negative. YouTube About / recent-video-description surfaces stay upstream.
  // R6 retry boundary (narrow): candidates rejected by the crawl admission
  // gate (malformed, asset/resource) and deterministically permanent failure
  // classes never enter the retry loop — including backlog observations that
  // predate the gate. A missing requestedUrl cannot be judged and stays
  // eligible, preserving existing behavior for older callers; an explicitly
  // stored empty string is invalid input and can never own retry work.
  const requestedUrl = (item as { requestedUrl?: unknown }).requestedUrl;
  if (requestedUrl === '') return false;
  if (typeof requestedUrl === 'string' && requestedUrl) {
    try {
      if (!assessCrawlAdmission(requestedUrl).eligible) return false;
    } catch {
      return false;
    }
  }
  if (DETERMINISTICALLY_PERMANENT_FAILURE_CLASSES.has(String(item.failureClass || '').toUpperCase())) {
    return false;
  }
  // Clearly-unrelated (BLOCK) and low-value demoted (DEMOTE) tiers never
  // own retry. Independent: when the classifier is disabled, errored, or
  // missing, no observation carries either tier, so existing PR #504 behavior
  // is byte-identical. This check never makes an otherwise ineligible
  // observation eligible. Demoted static gaps stay non-owning: their bounded
  // static evidence is retained, but low-value incompleteness must not spend
  // worker retries unless existing acquisition semantics (FOUND gaps,
  // rendered required failures) genuinely require it through other rows.
  const relevanceTier = (item as { relevanceTier?: unknown }).relevanceTier;
  if (relevanceTier === 'BLOCK' || relevanceTier === 'DEMOTE') return false;
  // Auxiliary/demoted URLs (affiliate, broker, transactional, no-community
  // commerce) never own channel-level retry: their evidence is retained on
  // success and their telemetry stays in the ledger, but a failure there
  // cannot independently determine the Discord outcome or retry. Classified
  // by the shared ownership URL (requested resource, root fallback) so retry
  // ownership can never disagree with final outcome ownership.
  const ownershipUrl = acquisitionOwnershipUrl(item as { rootUrl?: unknown; requestedUrl?: unknown });
  if (ownershipUrl) {
    try {
      if (isAuxiliaryForOutcome(ownershipUrl)) return false;
    } catch {
      return false;
    }
  }
  // FOUND with an outstanding retryable required gap keeps bounded recovery
  // (multi-invite recall): the invite stays retained while the gap re-runs.
  // Ordinary FOUND rows carry no failure class and never retry.
  if (item.outcome === 'FOUND') {
    return item.required !== false &&
      item.retryable === true &&
      FOUND_GAP_RETRYABLE_FAILURE_CLASSES.has(String(item.failureClass || ''));
  }
  // Safe partial-static gaps own bounded retry even though static seeds run
  // with required=false: the ceiling truncated real coverage (queue/depth/
  // explore/response caps or truncated response), so absence is unproven.
  // Independent of relevance; existing budgets/bounds still apply, and retry
  // re-runs static first with browser escalation only per existing policy.
  if (
    item.outcome === 'PARTIALLY_INSPECTED' &&
    String(item.failureClass || '') === STATIC_BUDGET_GAP_FAILURE_CLASS &&
    item.retryable === true &&
    item.surface !== 'YOUTUBE_ABOUT' &&
    item.surface !== 'RECENT_VIDEO_DESCRIPTIONS'
  ) {
    return true;
  }
  return item.required !== false &&
    (item.outcome === 'ACQUISITION_FAILED' || item.outcome === 'PARTIALLY_INSPECTED') &&
    item.retryable &&
    item.surface !== 'YOUTUBE_ABOUT' &&
    item.surface !== 'RECENT_VIDEO_DESCRIPTIONS';
}

/**
 * Normalized ledger key for consecutive-timeout suppression matching.
 * Mirrors `normalizeSkipUrl` (trim + https fallback) so inspector seeds and
 * ledger rows meet on one key without importing the DB-backed skip module.
 */
export function timeoutSuppressionKey(rawUrl: unknown): string {
  const url = String(rawUrl || '').trim();
  if (!url) return '';
  const looksLikeBareHostPort = /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+|\d{1,3}(?:\.\d{1,3}){3}):\d+(?:[/?#]|$)/i.test(url);
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(url) && !looksLikeBareHostPort;
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  const withScheme = hasScheme
    ? url
    : url.startsWith('//')
      ? `https:${url}`
      : `https://${url}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return url;
    parsed.hash = '';
    parsed.hostname = parsed.hostname.toLowerCase();
    return parsed.toString();
  } catch {
    return withScheme;
  }
}

/**
 * Shared validation-lifecycle boundary: whether required community
 * acquisition observations own a retry (RETRY_PENDING path). All callers must
 * use this predicate instead of duplicating outcome checks, so FAILED and
 * retryable PARTIALLY_INSPECTED stay consistent across directive building and
 * validation-state projection. `timeoutSuppressedKeys` carries normalized
 * URLs whose consecutive rendered-timeout tail is exhausted (computed by the
 * inspector from loaded failure history); those observations keep their
 * outcome/status accounting and only lose retry ownership.
 */
export function hasRetryableCommunityAcquisitionFailure(
  observations: CommunityRetryObservation[],
  timeoutSuppressedKeys?: Set<string> | string[] | null,
): boolean {
  const suppressed = timeoutSuppressedKeys instanceof Set
    ? timeoutSuppressedKeys
    : new Set(timeoutSuppressedKeys || []);
  return observations.some(
    item =>
      // Eligible static budget gaps own retry despite required=false (see
      // isCommunityRetryableObservation's STATIC_BUDGET_GAP exception);
      // DEMOTE/BLOCK tiers stay excluded via the predicate itself.
      (item.required || String((item as { failureClass?: unknown }).failureClass || '') === STATIC_BUDGET_GAP_FAILURE_CLASS) &&
      isCommunityRetryableObservation(item) &&
      !suppressed.has(timeoutSuppressionKey((item as { requestedUrl?: unknown }).requestedUrl)),
  );
}

export function communityAcquisitionRetryDirective(
  observations: CommunityRetryObservation[],
  timeoutSuppressedKeys?: Set<string> | string[] | null,
): CommunityRetryDirective | undefined {
  const suppressed = timeoutSuppressedKeys instanceof Set
    ? timeoutSuppressedKeys
    : new Set(timeoutSuppressedKeys || []);
  const requiredFailures = observations.filter(
    item =>
      isCommunityRetryableObservation(item) &&
      !suppressed.has(timeoutSuppressionKey((item as { requestedUrl?: unknown }).requestedUrl)),
  );
  if (!requiredFailures.length) return undefined;
  const retryTimes = requiredFailures.map(item => Number(item.retryAt)).filter(value => Number.isFinite(value) && value > 0);
  // Attempt-free capacity classification must be unanimous over proven
  // no-start observations, never existential over bare error classes: a
  // browser-runtime failure AFTER pages were processed is executed work and
  // must consume a bounded attempt. failureClass alone cannot prove no work
  // started, so each retry-owning observation must ALSO carry zero acquisition
  // evidence (same pages/requests/redirects boundary as collapse accounting;
  // telemetry-less rows count as evidenced and consume, since absence of a
  // signal is not a signal of absence).
  const browserRuntimeUnavailable = requiredFailures.every(isProvenUnstartedCapacityObservation);
  // Preserve the remote capacity code in durable metadata when every retry-
  // owning failure is a remote-browser deferral; retryReason stays
  // BROWSER_RUNTIME_UNAVAILABLE so the retry worker's attempt-free gate works.
  const remoteDeferralOnly = browserRuntimeUnavailable
    && requiredFailures.every(item => String(item.failureClass || '').toUpperCase() === 'REMOTE_BROWSER_UNAVAILABLE');
  return {
    attemptFree: true,
    code: remoteDeferralOnly ? 'REMOTE_BROWSER_UNAVAILABLE' : browserRuntimeUnavailable ? 'BROWSER_RUNTIME_UNAVAILABLE' : COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE,
    retryAt: retryTimes.length ? clampRetryAtTimestamp(Math.min(...retryTimes)) : undefined,
    reason: requiredFailures.map(item => item.failureClass || 'TRANSIENT_ACQUISITION_FAILURE').join(', '),
    retryReason: browserRuntimeUnavailable
      ? COMMUNITY_RETRY_REASON.BROWSER_RUNTIME_UNAVAILABLE
      : COMMUNITY_RETRY_REASON.COMMUNITY_REQUIRED_ACQUISITION_FAILURE
  };
}

/**
 * Capacity-only predicate: a browser-runtime/capacity failure class PLUS
 * affirmative zero-evidence telemetry (no pages inspected, no requests
 * started, no redirects followed). Either condition alone is insufficient —
 * the class without evidence could be a post-work crash, and zero evidence
 * without the class is a genuine failure — so both are required.
 */
export function isProvenUnstartedCapacityObservation(item: CommunityRetryObservation): boolean {
  if (!isBrowserRuntimeFailureClass(item.failureClass)) return false;
  const telemetry = item.telemetry;
  if (!telemetry) return false;
  // Require explicit finite numeric zeros in all three counters: absence of a
  // counter is not proof that no work started (matches
  // classifyWorkStartedEvidence), so telemetry-less/partial rows consume an
  // attempt.
  const zero = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value === 0;
  return zero(telemetry.pagesInspected)
    && zero(telemetry.requestsStarted)
    && zero(telemetry.redirectsFollowed);
}

export function attemptFreeDiscordValidation(outcome: string, retryable: boolean): boolean {
  return retryable && outcome !== 'INVALID_OBSERVED';
}

/**
 * Whether a directive represents real community-retry ownership that must be
 * persisted as a durable RETRY_COMMUNITY_ACQUISITION job. Capacity deferrals
 * are attempt-free but still own a job; genuine acquisition failures are
 * attempt-consuming. Only NO_SURFACE/UPSTREAM reasons deliberately do not
 * schedule community retry work here.
 */
export function communityRetryDirectiveOwnsDurableWork(
  directive: Pick<CommunityRetryDirective, 'retryReason'> | null | undefined,
): boolean {
  if (!directive) return false;
  return directive.retryReason === COMMUNITY_RETRY_REASON.BROWSER_RUNTIME_UNAVAILABLE
    || directive.retryReason === COMMUNITY_RETRY_REASON.COMMUNITY_REQUIRED_ACQUISITION_FAILURE;
}

assert.equal(COMMUNITY_RETRY_REASON.NO_SURFACE, 'NO_SURFACE');
