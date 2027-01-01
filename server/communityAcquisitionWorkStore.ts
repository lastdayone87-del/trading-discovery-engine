/**
 * Durable community-acquisition URL work store.
 *
 * Phase 0 built the pure projection and the `community_acquisition_url_state`
 * table. This module is the Phase 1 bridge: it materializes missing work rows
 * from durable observations, claims bounded URL slices, and writes the result
 * of one inspection back to the ledger.
 *
 * The channel retry job remains the batch owner. The URL ledger owns:
 *   * which URLs still need work;
 *   * how many genuine attempts each URL has consumed;
 *   * whether a URL is pending, parked on capacity, resolved, or exhausted.
 *
 * Capacity/browser waits never consume an attempt. Only direct processed work
 * or a genuine transport/site failure increments `attempts`.
 */
import { getDb } from './db';
import { isCommunityRelevantObservation } from './inspector';
import { classifyAdmissionRoute } from './admissionRouting';
import { assessCrawlAdmission } from './communitySurfacePolicy';
import { isRelevanceEnforcementEnabled } from './r6FollowupFlags';
import { canonicalSiteIdentity } from './siteIdentity';
import {
  isExactBarrierPageCover,
  isSiteInspectionReusable,
  siteInspectionCoversRequest,
  type CachedSiteInspection,
} from './siteInspectionCache';
import {
  COMMUNITY_ACQUISITION_WORK_SURFACES,
  communityAcquisitionWorkKey,
  canonicalCommunityWorkSurface,
  isDirectDiscordInviteUrl,
  billableInspectionAttempts,
  hasBrowserExecution,
  hasDirectProcessedAcquisitionEvidence,
  hasProcessedAcquisitionEvidence,
  isCommunityLedgerWorkObservation,
  isInfrastructureFailureClass,
  isSaturationFailureClass,
  SATURATION_FAILURE_CLASSES,
  isBotWallFailureClass,
  MAX_GENUINE_INSPECTION_ATTEMPTS,
  latestInspectionObservations,
  normalizeCommunityWorkUrl,
  observationOwnsRetry,
  projectCommunityAcquisitionWork,
  selectEffectiveInspectionObservation,
  sharedEvidenceSource,
  telemetryFactsFromProvenance,
  type CommunityWorkObservation,
  type CommunityWorkProjectionRow,
  type CommunityWorkState,
} from './communityAcquisitionWorkLedger';

export interface CommunityWorkDb {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface CommunityWorkRow {
  workKey: string;
  channelId: string;
  url: string;
  normalizedUrl: string;
  surface: string;
  state: CommunityWorkState;
  leaseToken: string | null;
  required: boolean;
  recall: boolean;
  priority: number;
  neverExecuted: boolean;
  neverBrowserExecuted: boolean;
  attempts: number;
  maxAttempts: number;
  firstObservedAt: string;
  lastAttemptAt: string | null;
  nextEligibleAt: string;
  lastFailureClass: string | null;
  lastOutcome: string | null;
  terminalReason: string | null;
  terminalEvidence: Record<string, unknown>;
}

export interface CommunityWorkSummary {
  total: number;
  pending: number;
  pendingDue: number;
  running: number;
  resolved: number;
  parkedInfra: number;
  parkedExternal: number;
  exhausted: number;
  minNextEligibleAt: string | null;
  active: number;
}

const DEFAULT_SLICE_SIZE = 8;
const RUNNING_LEASE_MINUTES = 30;
const CAPACITY_BACKOFF_SECONDS = 300;
const GENUINE_BACKOFF_BASE_SECONDS = 30;
const GENUINE_BACKOFF_MAX_SECONDS = 900;

const TERMINAL_FAILURE_CLASSES = new Set([
  'UNSUPPORTED_CONTENT_TYPE',
  'LOGIN_WALL',
  'PAYWALL_WALL',
  'PERMANENT_ACCESS_BLOCK',
  'SSRF_BLOCKED',
  'REDIRECT_LOOP',
  'INVALID_REDIRECT',
  'REDIRECT_LIMIT',
]);

const TRANSIENT_NET_OR_RATE_CLASSES = new Set([
  'TIMEOUT',
  'NETWORK_FAILURE',
  'RATE_LIMIT',
  'DNS_FAILURE',
  'DNS_TIMEOUT',
  'ECONNRESET',
  'EAI_AGAIN',
  'TRANSIENT_HTTP',
]);

const BROWSER_RETRY_CLASSES = new Set([
  ...SATURATION_FAILURE_CLASSES,
  'RENDERED_TIMEOUT',
  'RENDERED_BUDGET_EXPIRED',
  'RENDERED_CONTEXT_UNREACHABLE',
  'REQUIRED_UNVISITED_BUDGET_GAP',
  'RENDERED_PARTIAL_COVERAGE',
]);

const BARRIER_FAILURE_CLASSES = new Set([
  'LOGIN_WALL',
  'PAYWALL_WALL',
  'PERMANENT_ACCESS_BLOCK',
]);

const UNAMBIGUOUS_STATIC_ONLY_REASONS = new Set([
  'binary-document:never-browser',
  'social-profile-host:static-only-measured-zero-yield',
  'auth-sso:static-only',
  'payment-checkout:static-only',
  'form-surface:static-only',
  'shortener:static-redirect-resolution-only',
]);

export interface LedgerRowPolicyInput {
  url: string;
  priority?: number | null;
  neverExecuted?: boolean;
  lastOutcome?: string | null;
  lastFailureClass?: string | null;
  terminalEvidence?: Record<string, unknown> | null;
  siteInspection?: CachedSiteInspection | null;
  nowMs?: number;
  /** Explicit caller/evidence positive signals (preserved when known). */
  creatorCanonical?: boolean;
  communityHint?: boolean;
  contextMatches?: boolean;
  wrapperPresent?: boolean;
  /** Matches app_settings.relevance_enforcement_enabled; REJECT_CLEARLY_UNRELATED only resolves when true. */
  relevanceEnforcementEnabled?: boolean;
}

export interface LedgerRowPolicyDecision {
  action: 'KEEP_PENDING' | 'RESOLVE';
  terminalReason: string | null;
  admissionRoute: 'REJECT_CLEARLY_UNRELATED' | 'STATIC_ONLY' | 'BROWSER_ELIGIBLE';
  admissionReason: string;
  policyVersion: string;
  eligibleForFinalStaticPass: boolean;
}

export function hasStaticPageInspectionEvidence(observation: CommunityWorkObservation): boolean {
  if (sharedEvidenceSource(observation)) return false;
  if (hasBrowserExecution(observation)) return false;
  return telemetryFactsFromProvenance(observation.provenance).pagesInspected > 0;
}

/**
 * Derive static-page inspection evidence from the same inspection claim
 * (or latest observation batch) independently of effective-outcome selection,
 * so a paired STATIC + RENDERED_FALLBACK_SATURATED claim preserves its
 * completed static evidence.
 */
function hasClaimStaticPageInspectionEvidence(
  observations: CommunityWorkObservation[],
  latest: CommunityWorkObservation | null | undefined,
): boolean {
  if (!latest) return false;
  const claimObservations = latest.workLeaseToken
    ? observations.filter(obs => obs.workLeaseToken === latest.workLeaseToken)
    : latestInspectionObservations(observations);
  return claimObservations.some(hasStaticPageInspectionEvidence);
}

/**
 * Track claim-level FOUND evidence independently of effective-outcome selection:
 * a static FOUND paired with a rendered saturation deferral intentionally selects
 * saturation for attempt accounting, but must still prevent terminal resolution.
 */
function hasClaimFoundEvidence(
  observations: CommunityWorkObservation[],
  latest: CommunityWorkObservation | null | undefined,
): boolean {
  if (!latest) return false;
  const claimObservations = latest.workLeaseToken
    ? observations.filter(obs => obs.workLeaseToken === latest.workLeaseToken)
    : latestInspectionObservations(observations);
  return claimObservations.some(obs => String(obs.outcome || '').toUpperCase() === 'FOUND');
}

/**
 * Single policy seam connecting existing pure URL classifiers (`admissionRouting`,
 * `communitySurfacePolicy`, `siteInspectionCache`) to the community retry ledger.
 * Pure, fail-open, and idempotent: never blanket-rejects unknown domains,
 * support, shopping, social, or trading/community platforms.
 *
 * Ledger rows do not universally persist caller context flags (`creatorCanonical`,
 * `communityHint`, `contextMatches`, `wrapperPresent`), and multi-invite recall
 * rows legitimately carry `priority: 10`. Therefore `classifyLedgerRowPolicy`
 * intentionally omits `priority` when calling `classifyAdmissionRoute`,
 * forwards any explicit positive signals present on the input or
 * `terminalEvidence`, and refuses to close non-structurally-static routes
 * (e.g. `/blog`) from static-only `site_inspections` misses.
 */
export function classifyLedgerRowPolicy(input: LedgerRowPolicyInput): LedgerRowPolicyDecision {
  const url = String(input.url || '').trim();
  const evidence = asRecord(input.terminalEvidence);
  const creatorCanonical = input.creatorCanonical === true || evidence.creatorCanonical === true;
  const communityHint = input.communityHint === true || evidence.communityHint === true;
  const contextMatches = input.contextMatches === true || evidence.contextMatches === true;
  const wrapperPresent = input.wrapperPresent === true || evidence.wrapperPresent === true;
  const route = classifyAdmissionRoute({
    url,
    ...(creatorCanonical ? { creatorCanonical: true } : {}),
    ...(communityHint ? { communityHint: true } : {}),
    ...(contextMatches ? { contextMatches: true } : {}),
    ...(wrapperPresent ? { wrapperPresent: true } : {}),
  });
  const keep = (eligibleForFinalStaticPass = false): LedgerRowPolicyDecision => ({
    action: 'KEEP_PENDING',
    terminalReason: null,
    admissionRoute: route.route,
    admissionReason: route.reason,
    policyVersion: route.policyVersion,
    eligibleForFinalStaticPass,
  });
  const resolve = (terminalReason: string): LedgerRowPolicyDecision => ({
    action: 'RESOLVE',
    terminalReason,
    admissionRoute: route.route,
    admissionReason: route.reason,
    policyVersion: route.policyVersion,
    eligibleForFinalStaticPass: false,
  });

  if (!url) return resolve('UNUSABLE_URL');
  // Direct Discord invite URLs and retry-owning FOUND rows (including sibling
  // FOUND observations paired with rendered saturation) must stay claimable
  // until their validation / outstanding gap settles.
  if (isDirectDiscordInviteUrl(url)) return keep(false);
  if (String(input.lastOutcome || '').toUpperCase() === 'FOUND' || evidence.claimHasFound === true) return keep(false);

  const admission = assessCrawlAdmission(url);
  if (!admission.eligible) return resolve('UNUSABLE_URL');

  if (route.route === 'REJECT_CLEARLY_UNRELATED') {
    return input.relevanceEnforcementEnabled === true ? resolve('ADMISSION_REJECTED') : keep(false);
  }

  // Cross-channel reuse from site_inspections (conservative: requires reusable
  // coverage + either rendered coverage, structurally static-only route, or exact barrier page).
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const cached = input.siteInspection;
  if (cached && isSiteInspectionReusable(cached, nowMs) && siteInspectionCoversRequest(cached, url, { nowMs })) {
    const cachedOutcome = String(cached.outcome || '').toUpperCase();
    const cachedFailure = String(cached.failureClass || '').toUpperCase();
    if (cachedOutcome !== 'FOUND' && BARRIER_FAILURE_CLASSES.has(cachedFailure) && isExactBarrierPageCover(cached, url)) {
      return resolve(cachedFailure);
    }
    const structurallyStaticOnly = route.route === 'STATIC_ONLY' && UNAMBIGUOUS_STATIC_ONLY_REASONS.has(route.reason);
    const hasCachedCommunityIntents = Array.isArray(cached.communityIntents) && cached.communityIntents.length > 0;
    if (cachedOutcome === 'INSPECTED_NO_MATCH'
      && cached.retryable !== true
      && !hasCachedCommunityIntents
      && (cached.renderedCovered === true || structurallyStaticOnly)) {
      return resolve('CROSS_CHANNEL_NO_MATCH');
    }
  }

  if (route.route === 'STATIC_ONLY') {
    if (route.reason === 'binary-document:never-browser') {
      return resolve('UNUSABLE_URL');
    }
    // Require explicit direct static evidence; never credit borrowed `processed`,
    // `neverExecuted === false`, or pre-PR browser-only rows.
    const hasStaticEvidence = evidence.staticPageInspected === true
      || (evidence.directProcessed === true
        && evidence.staticPageInspected !== false
        && evidence.browserExecuted !== true);
    const outcome = String(input.lastOutcome || '').toUpperCase();
    const failureClass = String(input.lastFailureClass || '').toUpperCase();

    // A completed static inspection with no match never needs repeated visits.
    if (outcome === 'INSPECTED_NO_MATCH' && hasStaticEvidence) {
      return resolve('STATIC_ONLY_NO_MATCH');
    }
    // Transient network/rate-limit failures remain retryable until statically inspected cleanly.
    if (TRANSIENT_NET_OR_RATE_CLASSES.has(failureClass)) {
      return keep(true);
    }
    // Browser-only failures: stop browser retry loops once static evidence exists;
    // keep eligible for one final static inspection if none was completed yet.
    if (BROWSER_RETRY_CLASSES.has(failureClass)) {
      return hasStaticEvidence ? resolve('STATIC_ONLY_NO_RETRY') : keep(true);
    }
    // Unexecuted or other outcomes keep one static inspection opportunity.
    return keep(true);
  }

  return keep(false);
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const parsed = new Date(value as string | number | Date);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function database(db?: CommunityWorkDb): Promise<CommunityWorkDb> | CommunityWorkDb {
  return db || getDb() as unknown as Promise<CommunityWorkDb>;
}

export async function loadCommunityWorkObservations(
  channelId: string,
  options: { windowDays?: number; db?: CommunityWorkDb } = {},
): Promise<CommunityWorkObservation[]> {
  const db = await database(options.db);
  const windowDays = Math.max(1, Math.min(90, Math.floor(options.windowDays ?? 90)));
  const result = await db.query(
    `SELECT o.id,
            o.channel_id,
            o.requested_url,
            o.outcome,
            o.retryable,
            o.failure_class,
            o.observed_at,
            o.provenance
       FROM external_acquisition_observations o
      WHERE o.channel_id=$1
        AND o.observed_at > now() - ($2::text || ' days')::interval
        AND COALESCE(o.provenance->>'surface','') = ANY($3::text[])
      ORDER BY o.observed_at, o.id`,
    [channelId, String(windowDays), [...COMMUNITY_ACQUISITION_WORK_SURFACES]],
  );
  return result.rows.map(row => ({
    channelId: String(row.channel_id || ''),
    requestedUrl: String(row.requested_url || ''),
    outcome: String(row.outcome || ''),
    retryable: row.retryable === true,
    failureClass: row.failure_class ? String(row.failure_class) : null,
    observedAt: new Date(row.observed_at).toISOString(),
    id: row.id ? String(row.id) : undefined,
    provenance: row.provenance,
    workLeaseToken: (row.provenance?.workLeaseToken ? String(row.provenance.workLeaseToken) : undefined),
    retryAt: (row.provenance?.retryAt ? String(row.provenance.retryAt) : undefined),
  }));
}

function initialLedgerState(row: CommunityWorkProjectionRow): { state: CommunityWorkState; reason: string | null } {
  // URL acquisition and Discord validation are separate steps. A direct invite
  // is found as soon as its URL is observed, but its channel-level validation
  // may still be NOT_STARTED/RETRY_PENDING. Keep the row claimable so the next
  // bounded slice can validate it; completion writes the terminal RESOLVED
  // state and the materializer's latestObservedAt guard prevents reopening it
  // from the same historical observation.
  if (row.lastOutcome === 'FOUND' && !row.retryOwned && isDirectDiscordInviteUrl(row.normalizedUrl || row.url)) {
    return { state: 'PENDING', reason: null };
  }
  if (row.state === 'RESOLVED') return { state: 'RESOLVED', reason: row.terminalReason || 'RESOLVED' };
  if (isBotWallFailureClass(row.lastFailureClass)
    && (row.lastOutcome === 'ACQUISITION_FAILED' || row.lastOutcome === 'PARTIALLY_INSPECTED')) {
    return { state: 'EXHAUSTED', reason: 'BOT_WALL_TERMINAL' };
  }
  // A FOUND row with an outstanding retryable gap is still work for this URL;
  // ordinary FOUND rows are resolved. Multi-invite recall for other URLs is
  // represented by separate work keys.
  if (row.lastOutcome === 'FOUND' && !row.retryOwned) return { state: 'RESOLVED', reason: 'FOUND' };
  if (row.lastOutcome === 'INSPECTED_NO_MATCH' && !row.neverExecuted) {
    return { state: 'RESOLVED', reason: 'INSPECTED_NO_MATCH' };
  }
  if (isInfrastructureFailureClass(row.lastFailureClass)) {
    return { state: 'PARKED_INFRA', reason: row.lastFailureClass };
  }
  if (row.lastOutcome === 'ACQUISITION_FAILED' && !row.retryOwned) {
    return { state: 'RESOLVED', reason: row.lastFailureClass || 'TERMINAL_FAILURE' };
  }
  if (row.lastOutcome === 'PARTIALLY_INSPECTED' && !row.retryOwned) {
    return { state: 'RESOLVED', reason: row.lastFailureClass || 'TERMINAL_PARTIAL' };
  }
  return { state: 'PENDING', reason: null };
}

/**
 * Insert ledger rows that do not exist yet. Existing rows are never rewritten
 * here: their attempts, parks, and RUNNING leases are authoritative runtime
 * state. A later inspection updates the row through `completeCommunityWorkSlice`.
 */
export function readRelevanceEnforcementEnabled(db: CommunityWorkDb): Promise<boolean> {
  return isRelevanceEnforcementEnabled(async (key, fallback) => {
    const res = await db.query(
      'SELECT setting_value FROM app_settings WHERE setting_key=$1 LIMIT 1',
      [key],
    );
    const raw = res.rows[0]?.setting_value;
    return typeof raw === 'string' ? raw : fallback;
  });
}

export async function materializeCommunityWorkForChannel(
  channelId: string,
  options: {
    db?: CommunityWorkDb;
    windowDays?: number;
    siteInspectionsByIdentity?: ReadonlyMap<string, CachedSiteInspection>;
    relevanceEnforcementEnabled?: boolean;
  } = {},
): Promise<{ inserted: number; projected: number }> {
  const db = await database(options.db);
  const relevanceEnforcementEnabled = options.relevanceEnforcementEnabled !== undefined
    ? options.relevanceEnforcementEnabled
    : await readRelevanceEnforcementEnabled(db);
  const observations = await loadCommunityWorkObservations(channelId, {
    db,
    windowDays: options.windowDays,
  });
  if (observations.length === 0) return { inserted: 0, projected: 0 };
  const projection = projectCommunityAcquisitionWork(observations, { maxAttempts: Number.MAX_SAFE_INTEGER });

  const observationsByKey = new Map<string, CommunityWorkObservation[]>();
  for (const observation of observations) {
    const normalizedUrl = normalizeCommunityWorkUrl(observation.requestedUrl);
    if (!normalizedUrl) continue;
    const surface = canonicalCommunityWorkSurface(String(asRecord(observation.provenance).surface || ''));
    const key = communityAcquisitionWorkKey(channelId, normalizedUrl, surface);
    const group = observationsByKey.get(key);
    if (group) group.push(observation);
    else observationsByKey.set(key, [observation]);
  }
  const requiredRows = projection.rows.map(row => {
    const classified = initialLedgerState(row);
    const keyObservations = observationsByKey.get(row.workKey) || [];
    const latest = selectEffectiveInspectionObservation(latestInspectionObservations(keyObservations));
    const attempts = Math.min(MAX_GENUINE_INSPECTION_ATTEMPTS, billableInspectionAttempts(keyObservations));
    const processed = latest ? hasProcessedAcquisitionEvidence(latest) : false;
    const directProcessed = latest ? hasDirectProcessedAcquisitionEvidence(latest) : false;
    const staticPageInspected = hasClaimStaticPageInspectionEvidence(keyObservations, latest);
    const claimHasFound = hasClaimFoundEvidence(keyObservations, latest);
    const state = (classified.state === 'PENDING' || classified.state === 'PARKED_INFRA') && attempts >= MAX_GENUINE_INSPECTION_ATTEMPTS && !isSaturationFailureClass(row.lastFailureClass) ? 'EXHAUSTED' : classified.state;
    return {
      work_key: row.workKey,
      channel_id: row.channelId,
      url: row.url,
      normalized_url: row.normalizedUrl,
      surface: row.surface,
      state,
      required: row.required,
      recall: false,
      priority: 100,
      never_executed: attempts === 0 ? true : row.neverExecuted,
      attempts,
      max_attempts: MAX_GENUINE_INSPECTION_ATTEMPTS,
      retryable: state === 'PENDING' || state === 'PARKED_INFRA',
      browser_executed: attempts === 0 ? false : !row.neverBrowserExecuted,
      first_observed_at: row.firstObservedAt,
      last_attempt_at: row.lastAttemptAt,
      last_observed_at: row.lastObservedAt,
      next_eligible_at: state === 'PARKED_INFRA'
        ? new Date(Date.now() + CAPACITY_BACKOFF_SECONDS * 1000).toISOString()
        : new Date().toISOString(),
      last_failure_class: row.lastFailureClass,
      last_outcome: row.lastOutcome,
      terminal_reason: state === 'EXHAUSTED' ? (classified.reason === 'BOT_WALL_TERMINAL' ? 'BOT_WALL_TERMINAL' : 'MAX_ATTEMPTS') : classified.reason,
      terminal_evidence: {
        materializedFrom: 'external_acquisition_observations',
        latestObservedAt: row.lastObservedAt,
        latestOutcome: row.lastOutcome,
        latestFailureClass: row.lastFailureClass,
        processed,
        directProcessed,
        staticPageInspected,
        claimHasFound,
        retryOwned: row.retryOwned,
        observations: row.observations,
      },
    };
  });

  // Multi-invite recall: include relevant optional community URLs that are
  // not already required work rows. A FOUND or evidenced no-match URL is
  // resolved; unresolved optional URLs stay PENDING at lower priority so the
  // crawler never abandons other relevant sites after the first invite.
  const requiredKeys = new Set(requiredRows.map(row => row.work_key));
  const optionalGroups = new Map<string, { channelId: string; normalizedUrl: string; url: string; surface: string; observations: CommunityWorkObservation[] }>();
  for (const observation of observations) {
    if (isCommunityLedgerWorkObservation(observation)) continue;
    if (!COMMUNITY_ACQUISITION_WORK_SURFACES.has(String(asRecord(observation.provenance).surface || '').toUpperCase())) continue;
    if (!isCommunityRelevantObservation({ requestedUrl: observation.requestedUrl })) continue;
    const normalizedUrl = normalizeCommunityWorkUrl(observation.requestedUrl);
    if (!normalizedUrl) continue;
    const surface = String(asRecord(observation.provenance).surface || '').toUpperCase();
    const workKey = communityAcquisitionWorkKey(channelId, normalizedUrl, surface);
    if (requiredKeys.has(workKey)) continue;
    const group = optionalGroups.get(workKey);
    if (group) group.observations.push(observation);
    else optionalGroups.set(workKey, {
      channelId,
      normalizedUrl,
      url: observation.requestedUrl,
      surface,
      observations: [observation],
    });
  }
  const optionalRows = [...optionalGroups.entries()].map(([workKey, group]) => {
    const latest = selectEffectiveInspectionObservation(latestInspectionObservations(group.observations));
    if (!latest) return null;
    const terminal = terminalFor(latest);
    const processed = hasProcessedAcquisitionEvidence(latest);
    const directProcessed = hasDirectProcessedAcquisitionEvidence(latest);
    const staticPageInspected = hasClaimStaticPageInspectionEvidence(group.observations, latest);
    const claimHasFound = hasClaimFoundEvidence(group.observations, latest);
    const browserExecuted = hasBrowserExecution(latest);
    const infra = isInfrastructureFailureClass(latest.failureClass);
    const historicalAttempts = billableInspectionAttempts(group.observations);
    const attempts = Math.min(MAX_GENUINE_INSPECTION_ATTEMPTS, historicalAttempts);
    const botWall = isBotWallFailureClass(latest.failureClass)
      && (latest.outcome === 'ACQUISITION_FAILED' || latest.outcome === 'PARTIALLY_INSPECTED');
    const state: CommunityWorkState = botWall
      ? 'EXHAUSTED'
      : terminal.terminal
        ? 'RESOLVED'
        : attempts >= MAX_GENUINE_INSPECTION_ATTEMPTS && !isSaturationFailureClass(latest.failureClass)
          ? 'EXHAUSTED'
          : infra
            ? 'PARKED_INFRA'
            : 'PENDING';
    const lastObservedAt = group.observations.reduce((latestAt, observation) => Date.parse(observation.observedAt) > Date.parse(latestAt) ? observation.observedAt : latestAt, group.observations[0].observedAt);
    return {
      work_key: workKey,
      channel_id: channelId,
      url: group.url,
      normalized_url: group.normalizedUrl,
      surface: group.surface,
      state,
      required: false,
      recall: true,
      priority: 10,
      never_executed: attempts === 0 ? true : !group.observations.some(hasDirectProcessedAcquisitionEvidence),
      attempts,
      max_attempts: MAX_GENUINE_INSPECTION_ATTEMPTS,
      retryable: state === 'PENDING' || state === 'PARKED_INFRA',
      browser_executed: attempts === 0 ? false : group.observations.some(hasBrowserExecution),
      first_observed_at: group.observations.reduce((min, obs) => obs.observedAt < min ? obs.observedAt : min, group.observations[0].observedAt),
      last_attempt_at: latest ? latest.observedAt : null,
      last_observed_at: lastObservedAt,
      next_eligible_at: state === 'PENDING' || state === 'RESOLVED'
        ? new Date().toISOString()
        : new Date(Date.now() + CAPACITY_BACKOFF_SECONDS * 1000).toISOString(),
      last_failure_class: latest.failureClass || null,
      last_outcome: latest.outcome,
      terminal_reason: botWall ? 'BOT_WALL_TERMINAL' : terminal.terminal ? terminal.reason : state === 'EXHAUSTED' ? 'MAX_ATTEMPTS' : state === 'PARKED_INFRA' ? String(latest.failureClass || 'CAPACITY') : null,
      terminal_evidence: {
        materializedFrom: 'external_acquisition_observations',
        recall: true,
        latestObservedAt: lastObservedAt,
        latestOutcome: latest.outcome,
        latestFailureClass: latest.failureClass || null,
        processed,
        directProcessed,
        staticPageInspected,
        claimHasFound,
        observations: group.observations.length,
      },
    };
  }).filter((row): row is NonNullable<typeof row> => row !== null);
  const siteInspectionsByIdentity = options.siteInspectionsByIdentity;
  const rows = [...requiredRows, ...optionalRows].map(row => {
    if (row.state !== 'PENDING' && row.state !== 'PARKED_INFRA') return row;
    const identity = canonicalSiteIdentity(row.url)?.siteIdentity;
    const cached = identity && siteInspectionsByIdentity ? siteInspectionsByIdentity.get(identity) ?? null : null;
    const policy = classifyLedgerRowPolicy({
      url: row.url,
      priority: row.priority,
      neverExecuted: row.never_executed,
      lastOutcome: row.last_outcome,
      lastFailureClass: row.last_failure_class,
      terminalEvidence: row.terminal_evidence,
      siteInspection: cached,
      relevanceEnforcementEnabled,
    });
    if (policy.action !== 'RESOLVE') return row;
    return {
      ...row,
      state: 'RESOLVED' as CommunityWorkState,
      retryable: false,
      terminal_reason: policy.terminalReason,
      terminal_evidence: {
        ...row.terminal_evidence,
        admissionRoute: policy.admissionRoute,
        admissionReason: policy.admissionReason,
        policyVersion: policy.policyVersion,
        retiredBy: 'materializeCommunityWorkForChannel',
      },
    };
  });

  const result = await db.query(
    `INSERT INTO community_acquisition_url_state(
       work_key,channel_id,url,normalized_url,surface,state,required,recall,priority,
       never_executed,attempts,max_attempts,retryable,browser_executed,first_observed_at,
       last_attempt_at,next_eligible_at,last_failure_class,last_outcome,
       terminal_reason,terminal_evidence
     )
     SELECT x.work_key,x.channel_id,x.url,x.normalized_url,x.surface,x.state,x.required,x.recall,x.priority,
            x.never_executed,x.attempts,x.max_attempts,x.retryable,x.browser_executed,x.first_observed_at,
            x.last_attempt_at,x.next_eligible_at,x.last_failure_class,x.last_outcome,
            x.terminal_reason,x.terminal_evidence
       FROM jsonb_to_recordset($1::jsonb) AS x(
         work_key text, channel_id text, url text, normalized_url text, surface text,
         state text, required boolean, recall boolean, priority integer,
         never_executed boolean, attempts integer, max_attempts integer,
         retryable boolean, browser_executed boolean, first_observed_at timestamptz,
         last_attempt_at timestamptz, next_eligible_at timestamptz,
         last_failure_class text, last_outcome text, terminal_reason text,
         terminal_evidence jsonb
       )
     ON CONFLICT (work_key) DO UPDATE SET
       state=EXCLUDED.state,
       required=EXCLUDED.required,
       recall=EXCLUDED.recall,
       priority=EXCLUDED.priority,
       never_executed=EXCLUDED.never_executed,
       attempts=EXCLUDED.attempts,
       max_attempts=EXCLUDED.max_attempts,
       retryable=EXCLUDED.retryable,
       browser_executed=EXCLUDED.browser_executed,
       last_attempt_at=EXCLUDED.last_attempt_at,
       next_eligible_at=EXCLUDED.next_eligible_at,
       last_failure_class=EXCLUDED.last_failure_class,
       last_outcome=EXCLUDED.last_outcome,
       terminal_reason=EXCLUDED.terminal_reason,
       terminal_evidence=EXCLUDED.terminal_evidence,
       updated_at=now()
     WHERE EXCLUDED.state IN ('PENDING','PARKED_INFRA')
       AND (
             (
               (
                 community_acquisition_url_state.state='RESOLVED'
                 OR (
                   community_acquisition_url_state.state='EXHAUSTED'
                   AND community_acquisition_url_state.terminal_reason='UNREACHED_SLICE'
                 )
               )
               AND COALESCE(community_acquisition_url_state.terminal_evidence->>'latestObservedAt','')
                   < COALESCE(EXCLUDED.terminal_evidence->>'latestObservedAt','')
             )
             OR (
               community_acquisition_url_state.state='EXHAUSTED'
               AND community_acquisition_url_state.terminal_reason='MAX_ATTEMPTS'
               AND community_acquisition_url_state.last_failure_class IN (
                 'RENDERED_FALLBACK_SATURATED','BROWSER_GATE_SATURATION','CAPACITY',
                 'CAPACITY_ADMISSION_UNAVAILABLE','COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE',
                 'QUOTA_ALLOCATION_EXHAUSTED','REMOTE_BROWSER_UNAVAILABLE'
               )
               AND EXCLUDED.attempts < EXCLUDED.max_attempts
               AND community_acquisition_url_state.first_observed_at >= now() - interval '90 days'
               AND COALESCE(community_acquisition_url_state.terminal_evidence->>'latestObservedAt','')
                   <= COALESCE(EXCLUDED.terminal_evidence->>'latestObservedAt','')
             )
           )`,
    [JSON.stringify(rows)],
  );
  return { inserted: result.rowCount || 0, projected: rows.length };
}

export async function hasCommunityWorkRows(channelId: string, db?: CommunityWorkDb): Promise<boolean> {
  const databaseClient = await database(db);
  const result = await databaseClient.query(
    `SELECT 1 FROM community_acquisition_url_state WHERE channel_id=$1 LIMIT 1`,
    [channelId],
  );
  return result.rows.length > 0;
}

export const BROWSER_UNAVAILABLE_PARK_REASONS = [
  'REMOTE_BROWSER_UNAVAILABLE',
  'RENDERED_FALLBACK_SATURATED',
  'BROWSER_RUNTIME',
  'BROWSER_RUNTIME_UNAVAILABLE',
  'BROWSER_BINARY_MISSING',
  'BROWSER_LINUX_DEPENDENCY_MISSING',
  'BROWSER_PERMISSION_DENIED',
  'BROWSER_LAUNCH_FAILED',
  'BROWSER_GATE_SATURATION',
  'CAPACITY_ADMISSION_UNAVAILABLE',
] as const;

export const REMOTE_BROWSER_ONLY_PARK_REASONS = [
  'REMOTE_BROWSER_UNAVAILABLE',
  'BROWSER_RUNTIME_UNAVAILABLE',
] as const;

export interface BrowserTierAvailabilityInput {
  localBrowserUnavailable: boolean;
  localChromiumEnabled: boolean;
  remoteBrowserEnabled: boolean;
  bloodEnabled: boolean;
  bloodCoolingDown?: boolean;
  moliEnabled: boolean;
  moliCoolingDown?: boolean;
  lightpandaEnabled: boolean;
  lightpandaCoolingDown?: boolean;
}

/**
 * Determine which parked browser failure reasons should stay parked rather than
 * churning back into PENDING every maintenance tick. `localBrowserUnavailable`
 * reflects only the local Chromium launch probe, and coarse park reasons
 * (`REMOTE_BROWSER_UNAVAILABLE`, `BROWSER_RUNTIME_UNAVAILABLE`) can still be
 * retried by any healthy enabled lightweight tier (Blood, Moli, Lightpanda).
 */
export function resolveSkippedCommunityParkReasons(input: BrowserTierAvailabilityInput): readonly string[] {
  const localAvailable = !input.localBrowserUnavailable && input.localChromiumEnabled;
  const fullChromiumAvailable = localAvailable || input.remoteBrowserEnabled;
  const lightweightAvailable = (input.bloodEnabled && !input.bloodCoolingDown)
    || (input.moliEnabled && !input.moliCoolingDown)
    || (input.lightpandaEnabled && !input.lightpandaCoolingDown);
  return (fullChromiumAvailable || lightweightAvailable) ? [] : BROWSER_UNAVAILABLE_PARK_REASONS;
}

async function promoteDueCommunityWorkInternal(params: {
  db?: CommunityWorkDb;
  limit: number;
  channelId?: string;
  options?: { skipBrowserParked?: boolean; skipParkReasons?: readonly string[] };
}): Promise<number> {
  const databaseClient = await database(params.db);
  const options = params.options || {};
  const excludedReasons = options.skipParkReasons
    ? [...options.skipParkReasons]
    : (options.skipBrowserParked === true ? [...BROWSER_UNAVAILABLE_PARK_REASONS] : []);
  const boundedLimit = Math.max(1, Math.floor(params.limit));
  const excludedParam = excludedReasons.length > 0 ? excludedReasons : null;
  const result = params.channelId !== undefined
    ? await databaseClient.query(
      `WITH due AS (
         SELECT work_key
           FROM community_acquisition_url_state
          WHERE channel_id = $1
            AND state IN ('PARKED_INFRA','PARKED_EXTERNAL')
            AND next_eligible_at <= now()
            AND ($3::text[] IS NULL OR COALESCE(terminal_reason, '') <> ALL($3::text[]))
          ORDER BY next_eligible_at, first_observed_at, work_key
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       UPDATE community_acquisition_url_state s
          SET state='PENDING', next_eligible_at=now(), updated_at=now()
         FROM due
        WHERE s.work_key=due.work_key
        RETURNING s.work_key`,
      [params.channelId, boundedLimit, excludedParam],
    )
    : await databaseClient.query(
      `WITH due AS (
         SELECT work_key
           FROM community_acquisition_url_state
          WHERE state IN ('PARKED_INFRA','PARKED_EXTERNAL')
            AND next_eligible_at <= now()
            AND ($2::text[] IS NULL OR COALESCE(terminal_reason, '') <> ALL($2::text[]))
          ORDER BY next_eligible_at, first_observed_at, work_key
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE community_acquisition_url_state s
          SET state='PENDING', next_eligible_at=now(), updated_at=now()
         FROM due
        WHERE s.work_key=due.work_key
        RETURNING s.work_key`,
      [boundedLimit, excludedParam],
    );
  return result.rowCount || 0;
}

/** Promote bounded parked rows whose backoff has elapsed. */
export async function promoteDueCommunityWork(
  db?: CommunityWorkDb,
  limit = 100,
  options: { skipBrowserParked?: boolean; skipParkReasons?: readonly string[] } = {},
): Promise<number> {
  return promoteDueCommunityWorkInternal({ db, limit, options });
}

/**
 * Promote bounded due parked rows for a single channel using the
 * `(channel_id, state, next_eligible_at)` index so a woken retry job can
 * immediately claim its own due URLs without running a global table sweep.
 */
export async function promoteDueCommunityWorkForChannel(
  channelId: string,
  db?: CommunityWorkDb,
  limit = 8,
  options: { skipBrowserParked?: boolean; skipParkReasons?: readonly string[] } = {},
): Promise<number> {
  return promoteDueCommunityWorkInternal({ db, limit, channelId, options });
}

/** Reset crashed RUNNING leases without charging an attempt. */
export async function resetStaleCommunityWork(
  db?: CommunityWorkDb,
  staleMinutes = RUNNING_LEASE_MINUTES,
): Promise<number> {
  const databaseClient = await database(db);
  const result = await databaseClient.query(
    `UPDATE community_acquisition_url_state
        SET state='PENDING', lease_token=NULL, next_eligible_at=now(), updated_at=now()
      WHERE state='RUNNING'
        AND last_attempt_at < now() - ($1::text || ' minutes')::interval`,
    [String(Math.max(1, Math.floor(staleMinutes)))],
  );
  return result.rowCount || 0;
}

/**
 * Claim a bounded slice atomically. One URL belongs to one channel job, and
 * `FOR UPDATE SKIP LOCKED` prevents two workers from crawling the same slice.
 */
export async function claimCommunityWorkSlice(
  channelId: string,
  db?: CommunityWorkDb,
  limit = DEFAULT_SLICE_SIZE,
): Promise<CommunityWorkRow[]> {
  const databaseClient = await database(db);
  // Reconcile pre-upgrade PENDING rows already at the genuine cap (persisted
  // max_attempts may still be the legacy 5). Saturation-class rows are
  // repaired FIRST (parked claimable with attempts restored under the cap)
  // so legacy miscounted deferrals never become terminal exhaustions;
  // genuinely capped rows are then exhausted explicitly.
  try {
    await databaseClient.query(
      `UPDATE community_acquisition_url_state
          SET state='PARKED_INFRA',
              attempts=LEAST(attempts, ${MAX_GENUINE_INSPECTION_ATTEMPTS - 1}),
              terminal_reason=last_failure_class,
              retryable=true,
              next_eligible_at=now(),
              updated_at=now()
        WHERE channel_id=$1
          AND state='PENDING'
          AND attempts >= LEAST(max_attempts, ${MAX_GENUINE_INSPECTION_ATTEMPTS})
          AND last_failure_class IN (${[...SATURATION_FAILURE_CLASSES].map((_, i) => `$${i + 2}`).join(',')})`,
      [channelId, ...SATURATION_FAILURE_CLASSES],
    );
    await databaseClient.query(
      `UPDATE community_acquisition_url_state
          SET state='EXHAUSTED', terminal_reason='MAX_ATTEMPTS', retryable=false, updated_at=now()
        WHERE channel_id=$1
          AND state='PENDING'
          AND attempts >= LEAST(max_attempts, ${MAX_GENUINE_INSPECTION_ATTEMPTS})
          AND (last_failure_class IS NULL OR last_failure_class NOT IN (${[...SATURATION_FAILURE_CLASSES].map((_, i) => `$${i + 2}`).join(',')}))`,
      [channelId, ...SATURATION_FAILURE_CLASSES],
    );
    // Below-cap active rows whose saved attempts were billed through legacy
    // saturation deferrals: restore the genuine budget (deferrals never
    // consumed attempts) so one genuine failure cannot exhaust them.
    await databaseClient.query(
      `UPDATE community_acquisition_url_state
          SET attempts=LEAST(attempts, ${MAX_GENUINE_INSPECTION_ATTEMPTS - 1}),
              updated_at=now()
        WHERE channel_id=$1
          AND state IN ('PENDING','PARKED_INFRA')
          AND last_failure_class IN (${[...SATURATION_FAILURE_CLASSES].map((_, i) => `$${i + 2}`).join(',')})`,
      [channelId, ...SATURATION_FAILURE_CLASSES],
    );
  } catch (error) {
    // Never silent: the claim guard below still prevents over-claiming, and
    // the next claim retries reconciliation.
    console.warn('[CommunityWork] over-cap reconciliation failed; claim guard still applies:', error);
  }
  const result = await databaseClient.query(
    `WITH due AS (
       SELECT work_key
         FROM community_acquisition_url_state
        WHERE channel_id=$1
          AND state='PENDING'
          AND attempts < LEAST(max_attempts, 3)
          AND next_eligible_at <= now()
        ORDER BY priority DESC, never_executed DESC, first_observed_at ASC, work_key
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     )
     UPDATE community_acquisition_url_state s
        SET state='RUNNING',
            lease_token=gen_random_uuid(),
            last_attempt_at=now(),
            next_eligible_at=now() + ($3::text || ' minutes')::interval,
            updated_at=now()
       FROM due
      WHERE s.work_key=due.work_key
      RETURNING s.work_key,s.channel_id,s.url,s.normalized_url,s.surface,s.state,
                s.lease_token,s.required,s.recall,s.priority,s.never_executed,s.browser_executed,
                s.attempts,s.max_attempts,s.first_observed_at,s.last_attempt_at,
                s.next_eligible_at,s.last_failure_class,s.last_outcome,
                s.terminal_reason,s.terminal_evidence`,
    [channelId, Math.max(1, Math.floor(limit)), String(RUNNING_LEASE_MINUTES)],
  );
  const claimed = result.rows.map(row => rowToCommunityWorkRow(row));
  // A URL can have historical rows under more than one accepted surface name.
  // Never put two surfaces for the same URL in one slice: one crawl result is
  // ambiguous for surface-scoped completion, and the queue/inspector mapping is
  // intentionally URL-based. Release the extra claim without charging it; the
  // next slice inspects that surface under its own lease.
  const seenUrls = new Set<string>();
  const unique: CommunityWorkRow[] = [];
  const duplicates: CommunityWorkRow[] = [];
  for (const row of claimed) {
    if (seenUrls.has(row.normalizedUrl)) duplicates.push(row);
    else {
      seenUrls.add(row.normalizedUrl);
      unique.push(row);
    }
  }
  if (duplicates.length > 0) {
    await releaseCommunityWorkSlice(duplicates, databaseClient, new Date(Date.now() + 60_000).toISOString());
  }
  return unique;
}

function rowToCommunityWorkRow(row: any): CommunityWorkRow {
  return {
    workKey: String(row.work_key),
    channelId: String(row.channel_id),
    url: String(row.url),
    normalizedUrl: String(row.normalized_url),
    surface: String(row.surface),
    state: String(row.state) as CommunityWorkState,
    leaseToken: row.lease_token ? String(row.lease_token) : null,
    required: row.required !== false,
    recall: row.recall === true,
    priority: Number(row.priority ?? 100),
    neverExecuted: row.never_executed === true,
    neverBrowserExecuted: row.browser_executed !== true,
    attempts: Number(row.attempts || 0),
    maxAttempts: Number(row.max_attempts || 5),
    firstObservedAt: iso(row.first_observed_at) || new Date().toISOString(),
    lastAttemptAt: iso(row.last_attempt_at),
    nextEligibleAt: iso(row.next_eligible_at) || new Date().toISOString(),
    lastFailureClass: row.last_failure_class ? String(row.last_failure_class) : null,
    lastOutcome: row.last_outcome ? String(row.last_outcome) : null,
    terminalReason: row.terminal_reason ? String(row.terminal_reason) : null,
    terminalEvidence: asRecord(row.terminal_evidence),
  };
}

function backoffSeconds(attempts: number, infra: boolean): number {
  if (infra) return CAPACITY_BACKOFF_SECONDS;
  return Math.min(
    GENUINE_BACKOFF_MAX_SECONDS,
    GENUINE_BACKOFF_BASE_SECONDS * Math.pow(2, Math.max(0, attempts - 1)),
  );
}

function terminalFor(latest: CommunityWorkObservation): { terminal: boolean; reason: string } {
  // A FOUND row can still own a bounded required gap on the same URL. It stays
  // claimable until that gap closes, while a plain FOUND URL is resolved.
  if (latest.outcome === 'FOUND' && !observationOwnsRetry(latest)) {
    return { terminal: true, reason: 'FOUND' };
  }
  if (latest.outcome === 'INSPECTED_NO_MATCH' && hasProcessedAcquisitionEvidence(latest)) {
    return { terminal: true, reason: 'INSPECTED_NO_MATCH' };
  }
  const failureClass = String(latest.failureClass || '').toUpperCase();
  // Capacity/runtime classes must park before the generic terminal check; a
  // non-retryable transport observation is still not a semantic dead URL.
  if (isInfrastructureFailureClass(failureClass)) return { terminal: false, reason: '' };
  if (TERMINAL_FAILURE_CLASSES.has(failureClass)) return { terminal: true, reason: failureClass };
  if (latest.outcome === 'ACQUISITION_FAILED' && latest.retryable === false) {
    return { terminal: true, reason: failureClass || 'TERMINAL_FAILURE' };
  }
  if (latest.outcome === 'PARTIALLY_INSPECTED' && latest.retryable === false) {
    return { terminal: true, reason: failureClass || 'TERMINAL_PARTIAL' };
  }
  return { terminal: false, reason: '' };
}

/**
 * Apply one inspected slice to the ledger. Rows are keyed by the deterministic
 * work key, so observations from the slice cannot update another URL.
 */
export async function completeCommunityWorkSlice(
  channelId: string,
  claimed: readonly CommunityWorkRow[],
  options: { db?: CommunityWorkDb; windowDays?: number } = {},
): Promise<{ updated: number; resolved: number; parked: number; exhausted: number; pending: number }> {
  if (claimed.length === 0) return { updated: 0, resolved: 0, parked: 0, exhausted: 0, pending: 0 };
  const db = await database(options.db);
  const observations = await loadCommunityWorkObservations(channelId, {
    db,
    windowDays: options.windowDays,
  });
  const grouped = new Map<string, CommunityWorkObservation[]>();
  for (const observation of observations) {
    const normalized = normalizeCommunityWorkUrl(observation.requestedUrl);
    if (!normalized) continue;
    const surface = canonicalCommunityWorkSurface(String(asRecord(observation.provenance).surface || ''));
    const key = communityAcquisitionWorkKey(channelId, normalized, surface);
    const group = grouped.get(key);
    if (group) group.push(observation);
    else grouped.set(key, [observation]);
  }

  let updated = 0;
  let resolved = 0;
  let parked = 0;
  let exhausted = 0;
  let pending = 0;

  for (const row of claimed) {
    const group = (grouped.get(row.workKey) || []).filter(observation => !row.leaseToken || observation.workLeaseToken === row.leaseToken);
    // A lease token is the exact inspection identity: every observation this
    // claim persisted carries it, and no older observation can. The timestamp
    // watermark is only a fallback for a legacy/manual row without a lease;
    // using it for leased rows would reintroduce clock-boundary flakiness.
    const claimBoundaryMs = row.lastAttemptAt ? Date.parse(row.lastAttemptAt) : 0;
    const freshGroup = row.leaseToken
      ? group
      : group.filter(observation => {
          const at = Date.parse(observation.observedAt);
          return Number.isFinite(at) && at >= claimBoundaryMs;
        });
    const latest = selectEffectiveInspectionObservation(latestInspectionObservations(freshGroup));
    const latestObservedAt = freshGroup.reduce(
      (latestAt, observation) => Date.parse(observation.observedAt) > Date.parse(latestAt) ? observation.observedAt : latestAt,
      freshGroup[0]?.observedAt || new Date().toISOString(),
    );
    if (!latest) {
      // The URL was not present in this slice's collected links. Do not charge
      // an attempt; keep it available for a future inspection but back off so a
      // stale ledger row cannot spin.
      const released = await db.query(
        `UPDATE community_acquisition_url_state
            SET state=CASE WHEN COALESCE((terminal_evidence->>'noObservationCount')::int,0)+1 >= 5
                           THEN 'EXHAUSTED' ELSE 'PENDING' END,
                next_eligible_at=CASE WHEN COALESCE((terminal_evidence->>'noObservationCount')::int,0)+1 >= 5
                                      THEN now() + interval '24 hours'
                                      ELSE now() + interval '5 minutes' END,
                terminal_reason=CASE WHEN COALESCE((terminal_evidence->>'noObservationCount')::int,0)+1 >= 5
                                     THEN 'UNREACHED_SLICE' ELSE terminal_reason END,
                terminal_evidence=jsonb_set(
                  terminal_evidence || $2::jsonb,
                  '{noObservationCount}',
                  to_jsonb(COALESCE((terminal_evidence->>'noObservationCount')::int,0)+1),
                  true
                ),
                retryable=CASE WHEN COALESCE((terminal_evidence->>'noObservationCount')::int,0)+1 >= 5
                               THEN FALSE ELSE retryable END,
                updated_at=now()
          WHERE work_key=$1
            AND state='RUNNING'
            AND lease_token=$3::uuid
          RETURNING state`,
        [row.workKey, JSON.stringify({ lastSliceObserved: false }), row.leaseToken],
      );
      if ((released.rowCount || 0) > 0) {
        const nextState = String(released.rows[0]?.state || 'PENDING');
        if (nextState === 'EXHAUSTED') exhausted++;
        else pending++;
        updated++;
      }
      continue;
    }

    const processed = hasProcessedAcquisitionEvidence(latest);
    const directProcessed = hasDirectProcessedAcquisitionEvidence(latest);
    const staticPageInspected = freshGroup.some(hasStaticPageInspectionEvidence);
    const claimHasFound = freshGroup.some(obs => String(obs.outcome || '').toUpperCase() === 'FOUND');
    const browserExecuted = hasBrowserExecution(latest);
    const infra = isInfrastructureFailureClass(latest.failureClass);
    const terminal = terminalFor(latest);
    // Borrowed/static evidence can resolve the URL but only direct processed
    // work or a genuine site failure consumes a billable attempt. Phase 1:
    // saturation deferrals are attempt-free even with direct processed
    // static evidence (the rendered inspection never executed).
    const saturation = isSaturationFailureClass(latest.failureClass);
    const attemptDelta = saturation ? 0 : (directProcessed || (latest.outcome === 'ACQUISITION_FAILED' && !infra)) ? 1 : 0;
    let attempts = row.attempts + attemptDelta;

    let state: CommunityWorkState;
    let reason: string | null = null;
    let nextEligibleAt = new Date().toISOString();
    const effectiveCap = Math.min(row.maxAttempts, MAX_GENUINE_INSPECTION_ATTEMPTS);
    if (isBotWallFailureClass(latest.failureClass)
      && (latest.outcome === 'ACQUISITION_FAILED' || latest.outcome === 'PARTIALLY_INSPECTED')) {
      state = 'EXHAUSTED';
      reason = 'BOT_WALL_TERMINAL';
    } else if (terminal.terminal) {
      state = 'RESOLVED';
      reason = terminal.reason;
    } else if (attempts >= effectiveCap && !saturation) {
      state = 'EXHAUSTED';
      reason = 'MAX_ATTEMPTS';
    } else if (infra) {
      state = 'PARKED_INFRA';
      reason = String(latest.failureClass || 'CAPACITY');
      const retryAtMs = latest.retryAt ? Date.parse(latest.retryAt) : NaN;
      nextEligibleAt = Number.isFinite(retryAtMs) && retryAtMs > Date.now()
        ? new Date(retryAtMs).toISOString()
        : new Date(Date.now() + backoffSeconds(row.attempts, true) * 1000).toISOString();
    } else {
      state = 'PENDING';
      nextEligibleAt = new Date(Date.now() + backoffSeconds(attempts, false) * 1000).toISOString();
    }

    // Saturation-deferred processed evidence does not count as executed:
    // keeps (never_executed, attempts=0) constraint-consistent (0135/0166).
    const effectiveDirectProcessed = directProcessed && !saturation;
    const neverExecuted = row.neverExecuted && !effectiveDirectProcessed;
    if (!neverExecuted && attempts === 0) attempts = 1;
    const browserExecutedResult = neverExecuted ? false : (row.neverBrowserExecuted ? browserExecuted : true);
    const result = await db.query(
      `UPDATE community_acquisition_url_state
          SET state=$2,
              never_executed=$3,
              browser_executed=$4,
              attempts=$5,
              last_attempt_at=COALESCE($6,last_attempt_at),
              next_eligible_at=$7,
              last_failure_class=$8,
              last_outcome=$9,
              terminal_reason=$10,
              terminal_evidence=$11::jsonb,
              retryable=$12,
              lease_token=NULL,
              updated_at=now()
        WHERE work_key=$1
          AND state='RUNNING'
          AND lease_token=$13::uuid`,
      [
        row.workKey,
        state,
        neverExecuted,
        browserExecutedResult,
        attempts,
        iso(latest.observedAt),
        nextEligibleAt,
        latest.failureClass || null,
        latest.outcome,
        reason,
        JSON.stringify({
          observationId: latest.id || null,
          observedAt: latest.observedAt,
          latestObservedAt,
          outcome: latest.outcome,
          failureClass: latest.failureClass || null,
          processed,
          directProcessed,
          staticPageInspected,
          claimHasFound,
          browserExecuted: latest.outcome === 'FOUND' ? true : browserExecuted,
          attempts,
          retryOwned: observationOwnsRetry(latest),
        }),
        state === 'PENDING' || state === 'PARKED_INFRA',
        row.leaseToken,
      ],
    );
    if ((result.rowCount || 0) > 0) {
      updated++;
      if (state === 'RESOLVED') resolved++;
      else if (state === 'PARKED_INFRA') parked++;
      else if (state === 'EXHAUSTED') exhausted++;
      else if (state === 'PENDING') pending++;
    }
  }

  return { updated, resolved, parked, exhausted, pending };
}

/** Release claimed rows after a pre-persistence worker failure without charging an attempt. */
export async function releaseCommunityWorkSlice(
  rows: readonly (string | { workKey: string; leaseToken?: string | null })[],
  db?: CommunityWorkDb,
  nextEligibleAt = new Date(Date.now() + 60_000).toISOString(),
): Promise<number> {
  if (rows.length === 0) return 0;
  const databaseClient = await database(db);
  let released = 0;
  for (const entry of rows) {
    const workKey = typeof entry === 'string' ? entry : entry.workKey;
    const leaseToken = typeof entry === 'string' ? null : entry.leaseToken || null;
    const result = await databaseClient.query(
      `UPDATE community_acquisition_url_state
          SET state='PENDING', lease_token=NULL, next_eligible_at=$2, updated_at=now()
        WHERE work_key=$1
          AND state='RUNNING'
          AND ($3::uuid IS NULL OR lease_token=$3::uuid)`,
      [workKey, nextEligibleAt, leaseToken],
    );
    released += result.rowCount || 0;
  }
  return released;
}

export async function communityWorkSummary(channelId: string, db?: CommunityWorkDb): Promise<CommunityWorkSummary> {
  const databaseClient = await database(db);
  const result = await databaseClient.query(
    `SELECT state,
            count(*)::int AS n,
            count(*) FILTER (WHERE state='PENDING' AND next_eligible_at<=now())::int AS pending_due,
            min(next_eligible_at) FILTER (
              WHERE state IN ('PENDING','RUNNING','PARKED_INFRA','PARKED_EXTERNAL')
            ) AS min_next
       FROM community_acquisition_url_state
      WHERE channel_id=$1
      GROUP BY state`,
    [channelId],
  );
  const summary: CommunityWorkSummary = {
    total: 0,
    pending: 0,
    pendingDue: 0,
    running: 0,
    resolved: 0,
    parkedInfra: 0,
    parkedExternal: 0,
    exhausted: 0,
    minNextEligibleAt: null,
    active: 0,
  };
  for (const row of result.rows) {
    const n = Number(row.n || 0);
    const next = iso(row.min_next);
    summary.total += n;
    if (next && (!summary.minNextEligibleAt || next < summary.minNextEligibleAt)) {
      summary.minNextEligibleAt = next;
    }
    switch (String(row.state)) {
      case 'PENDING': summary.pending += n; summary.pendingDue += Number(row.pending_due || 0); break;
      case 'RUNNING': summary.running += n; break;
      case 'RESOLVED': summary.resolved += n; break;
      case 'PARKED_INFRA': summary.parkedInfra += n; break;
      case 'PARKED_EXTERNAL': summary.parkedExternal += n; break;
      case 'EXHAUSTED': summary.exhausted += n; break;
      default: break;
    }
  }
  summary.active = summary.pending + summary.running;
  return summary;
}

/**
 * Retire every active ledger row for a channel that has become terminally
 * rejected/non-trading. The batch owner is being closed, so leaving PENDING,
 * RUNNING, or PARKED rows behind would orphan visible work with no consumer.
 */
export async function retireTerminalChannelCommunityWork(
  channelId: string,
  db?: CommunityWorkDb,
): Promise<number> {
  const databaseClient = await database(db);
  const result = await databaseClient.query(
    `UPDATE community_acquisition_url_state
        SET state='RESOLVED',
            terminal_reason='CHANNEL_TERMINAL',
            terminal_evidence=terminal_evidence || $2::jsonb,
            retryable=FALSE,
            lease_token=NULL,
            next_eligible_at=now(),
            updated_at=now()
      WHERE channel_id=$1
        AND state IN ('PENDING','RUNNING','PARKED_INFRA','PARKED_EXTERNAL')
        AND EXISTS (
          SELECT 1 FROM channels c
           WHERE c.channel_id=$1
             AND (
               c.country_status='REJECTED'
               OR c.trading_status IN ('NON_TRADING','HUMAN_REJECTED')
               OR c.scan_status IN ('SKIPPED_EXCLUDED','SKIPPED_NON_TRADING')
             )
        )`,
    [channelId, JSON.stringify({ reason: 'channel_terminal', retiredBy: 'retireTerminalChannelCommunityWork' })],
  );
  return result.rowCount || 0;
}

/**
 * Mark PENDING rows that cannot possibly produce useful community evidence as
 * resolved. This is deliberately conservative: malformed/non-HTTP URLs and
 * asset/JS/CSS/PDF-style destinations only. Affiliate and redirect URLs stay.
 */
const RETIRE_SCAN_BATCH_SIZE = 500;
const RETIRE_SCAN_TOTAL_CAP = 2000;

function parseCacheJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseCacheJsonArray(value: unknown): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return [];
    }
  }
  return [];
}

async function loadSiteInspectionsByIdentity(
  databaseClient: CommunityWorkDb,
  urls: string[],
): Promise<{
  byIdentity: Map<string, CachedSiteInspection>;
  rawObservedAtByIdentity: Map<string, string | null>;
}> {
  const identities = Array.from(new Set(
    urls
      .map(url => canonicalSiteIdentity(url)?.siteIdentity)
      .filter((id): id is string => Boolean(id)),
  ));
  const byIdentity = new Map<string, CachedSiteInspection>();
  const rawObservedAtByIdentity = new Map<string, string | null>();
  if (identities.length === 0) return { byIdentity, rawObservedAtByIdentity };
  let cachedRes: { rows: any[] };
  try {
    cachedRes = await databaseClient.query(
      `SELECT site_identity, identity_tier, canonical_url, final_url, outcome,
              retryable, http_status, failure_class, detail, payload_checksum,
              candidates, observations, community_intents, rendered_covered, last_observed_at,
              last_observed_at::text AS last_observed_at_raw,
              source_channel_id, claim_status, pending_claims, provenance
         FROM site_inspections
        WHERE site_identity = ANY($1::text[])`,
      [identities],
    );
  } catch (error) {
    // Match getSiteInspections (dbCore.ts): treat missing table on fresh/pre-migration
    // DBs as a cache miss rather than crashing the retry worker.
    if ((error as { code?: unknown } | null)?.code === '42P01') {
      return { byIdentity, rawObservedAtByIdentity };
    }
    throw error;
  }
  for (const row of Array.isArray(cachedRes.rows) ? cachedRes.rows : []) {
    const mapped: CachedSiteInspection = {
      siteIdentity: String(row.site_identity),
      identityTier: String(row.identity_tier || ''),
      canonicalUrl: String(row.canonical_url || ''),
      finalUrl: row.final_url ? String(row.final_url) : null,
      outcome: String(row.outcome || ''),
      retryable: row.retryable === true,
      httpStatus: row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
      failureClass: String(row.failure_class || ''),
      detail: String(row.detail || ''),
      payloadChecksum: row.payload_checksum ? String(row.payload_checksum) : null,
      candidates: parseCacheJsonArray(row.candidates),
      observations: parseCacheJsonArray(row.observations),
      communityIntents: parseCacheJsonArray(row.community_intents),
      renderedCovered: row.rendered_covered === true,
      lastObservedAt: iso(row.last_observed_at),
      sourceChannelId: row.source_channel_id ? String(row.source_channel_id) : null,
      claimStatus: row.claim_status ? String(row.claim_status) : null,
      pendingClaims: parseCacheJsonObject(row.pending_claims) as CachedSiteInspection['pendingClaims'],
      provenance: parseCacheJsonObject(row.provenance),
    };
    byIdentity.set(mapped.siteIdentity, mapped);
    const rawObserved = typeof row.last_observed_at_raw === 'string' && row.last_observed_at_raw.trim()
      ? row.last_observed_at_raw.trim()
      : (typeof row.last_observed_at === 'string' && row.last_observed_at.trim()
        ? row.last_observed_at.trim()
        : mapped.lastObservedAt);
    rawObservedAtByIdentity.set(mapped.siteIdentity, rawObserved);
  }
  return { byIdentity, rawObservedAtByIdentity };
}

export async function retireUnusableCommunityWork(
  channelId: string,
  db?: CommunityWorkDb,
  options: {
    siteInspectionsByIdentity?: ReadonlyMap<string, CachedSiteInspection>;
    rawObservedAtByIdentity?: ReadonlyMap<string, string | null>;
    nowMs?: number;
    relevanceEnforcementEnabled?: boolean;
  } = {},
): Promise<number> {
  const databaseClient = await database(db);
  const relevanceEnforcementEnabled = options.relevanceEnforcementEnabled !== undefined
    ? options.relevanceEnforcementEnabled
    : await readRelevanceEnforcementEnabled(databaseClient);
  const syntactic = await databaseClient.query(
    `UPDATE community_acquisition_url_state
        SET state='RESOLVED',
            terminal_reason='UNUSABLE_URL',
            terminal_evidence=terminal_evidence || $2::jsonb,
            retryable=FALSE,
            updated_at=now()
      WHERE channel_id=$1
        AND state IN ('PENDING', 'PARKED_INFRA')
        AND (
          url !~* '^https?://'
          OR url ~* '\\.(pdf|zip|rar|7z|png|jpe?g|gif|webp|svg|ico|bmp|tiff|mp4|m4v|mov|avi|mkv|webm|mp3|wav|ogg|flac|woff2?|ttf|otf|eot|css|js|map|json|xml|rss)([?#].*)?$'
          OR url ~* '(^|/)undefined([/?#]|$)'
          OR length(url) > 2048
        )`,
    [channelId, JSON.stringify({ reason: 'unusable_url_pre_browser' })],
  );
  let retired = syntactic.rowCount || 0;

  // Paginate by work_key (500/batch up to 2000) so channels with >500 active
  // rows cannot starve later rows behind oldest-updated entries. Single query
  // for 99.9%+ of channels.
  let cursor = '';
  let scanned = 0;
  while (scanned < RETIRE_SCAN_TOTAL_CAP) {
    const batchLimit = Math.min(RETIRE_SCAN_BATCH_SIZE, RETIRE_SCAN_TOTAL_CAP - scanned);
    const pendingResult = await databaseClient.query(
      `SELECT work_key, state, url, priority, never_executed, attempts, last_outcome, last_failure_class, terminal_evidence
         FROM community_acquisition_url_state
        WHERE channel_id=$1
          AND state IN ('PENDING', 'PARKED_INFRA')
          AND work_key > $2
        ORDER BY work_key ASC
        LIMIT $3`,
      [channelId, cursor, batchLimit],
    );
    const pendingRows = Array.isArray(pendingResult.rows) ? pendingResult.rows : [];
    if (pendingRows.length === 0) break;
    scanned += pendingRows.length;
    cursor = String(pendingRows[pendingRows.length - 1].work_key || '');

    const loaded = options.siteInspectionsByIdentity
      ? null
      : await loadSiteInspectionsByIdentity(databaseClient, pendingRows.map(row => String(row.url || '')));
    const inspectionMap = options.siteInspectionsByIdentity ?? loaded!.byIdentity;
    const rawObservedMap = options.rawObservedAtByIdentity ?? loaded?.rawObservedAtByIdentity;

    const toResolve: Array<{
      work_key: string;
      state: string;
      terminal_reason: string;
      patch: Record<string, unknown>;
      last_outcome: string | null;
      last_failure_class: string | null;
      attempts: number;
      priority: number;
      never_executed: boolean;
      expected_terminal_evidence: Record<string, unknown>;
      cache_site_identity: string | null;
      cache_outcome: string | null;
      cache_observed_at: string | null;
      cache_failure_class: string | null;
    }> = [];
    for (const row of pendingRows) {
      const url = String(row.url || '');
      const identity = canonicalSiteIdentity(url)?.siteIdentity;
      const cached = identity ? inspectionMap.get(identity) ?? null : null;
      const rowEvidence = asRecord(row.terminal_evidence);
      const decision = classifyLedgerRowPolicy({
        url,
        priority: Number(row.priority ?? 100),
        neverExecuted: row.never_executed === true,
        lastOutcome: row.last_outcome ? String(row.last_outcome) : null,
        lastFailureClass: row.last_failure_class ? String(row.last_failure_class) : null,
        terminalEvidence: rowEvidence,
        siteInspection: cached,
        nowMs: options.nowMs,
        relevanceEnforcementEnabled,
      });
      if (decision.action !== 'RESOLVE' || !decision.terminalReason) continue;
      const isBarrier = BARRIER_FAILURE_CLASSES.has(decision.terminalReason);
      const usedCache = Boolean(
        cached && (decision.terminalReason === 'CROSS_CHANNEL_NO_MATCH' || isBarrier),
      );
      const rawObservedAt = cached
        ? (rawObservedMap?.has(cached.siteIdentity) ? rawObservedMap.get(cached.siteIdentity) ?? null : cached.lastObservedAt)
        : null;
      toResolve.push({
        work_key: String(row.work_key),
        state: String(row.state || 'PENDING'),
        terminal_reason: decision.terminalReason,
        patch: {
          admissionRoute: decision.admissionRoute,
          admissionReason: decision.admissionReason,
          policyVersion: decision.policyVersion,
          retiredBy: 'retireUnusableCommunityWork',
        },
        last_outcome: row.last_outcome ?? null,
        last_failure_class: row.last_failure_class ?? null,
        attempts: Number(row.attempts ?? 0),
        priority: Number(row.priority ?? 100),
        never_executed: row.never_executed === true,
        expected_terminal_evidence: rowEvidence,
        cache_site_identity: usedCache && cached ? cached.siteIdentity : null,
        cache_outcome: usedCache && cached ? cached.outcome : null,
        cache_observed_at: usedCache ? rawObservedAt : null,
        cache_failure_class: usedCache && isBarrier && cached ? String(cached.failureClass || '').toUpperCase() : null,
      });
    }
    if (toResolve.length > 0) {
      // Batched optimistic state guard ensures concurrent slice updates,
      // terminal_evidence swaps, priority/execution changes, or concurrent
      // site_inspections mutations cannot be silently overwritten.
      const hasCacheGuard = toResolve.some(item => item.cache_site_identity !== null);
      const cacheGuardSql = hasCacheGuard
        ? `
            AND (
              x.cache_site_identity IS NULL
              OR EXISTS (
                SELECT 1
                  FROM site_inspections si
                 WHERE si.site_identity = x.cache_site_identity
                   AND si.outcome = x.cache_outcome
                   AND si.last_observed_at IS NOT DISTINCT FROM x.cache_observed_at::timestamptz
                   AND si.claim_status IS DISTINCT FROM 'PENDING'
                   AND COALESCE(si.provenance->>'coverageBorrowable','') <> 'false'
                   AND (x.cache_outcome <> 'INSPECTED_NO_MATCH' OR (si.retryable IS NOT TRUE AND COALESCE(jsonb_array_length(si.community_intents), 0) = 0))
                   AND (x.cache_failure_class IS NULL OR UPPER(COALESCE(si.failure_class,'')) = x.cache_failure_class)
              )
            )`
        : '';
      const updated = await databaseClient.query(
        `UPDATE community_acquisition_url_state AS t
            SET state='RESOLVED',
                terminal_reason=x.terminal_reason,
                terminal_evidence=t.terminal_evidence || x.patch,
                retryable=FALSE,
                updated_at=now()
           FROM jsonb_to_recordset($1::jsonb) AS x(
             work_key text,
             state text,
             terminal_reason text,
             patch jsonb,
             last_outcome text,
             last_failure_class text,
             attempts integer,
             priority integer,
             never_executed boolean,
             expected_terminal_evidence jsonb,
             cache_site_identity text,
             cache_outcome text,
             cache_observed_at text,
             cache_failure_class text
           )
          WHERE t.work_key=x.work_key
            AND t.state=x.state
            AND t.last_outcome IS NOT DISTINCT FROM x.last_outcome
            AND t.last_failure_class IS NOT DISTINCT FROM x.last_failure_class
            AND t.attempts=x.attempts
            AND t.priority IS NOT DISTINCT FROM x.priority
            AND t.never_executed IS NOT DISTINCT FROM x.never_executed
            AND t.terminal_evidence IS NOT DISTINCT FROM x.expected_terminal_evidence${cacheGuardSql}`,
        [JSON.stringify(toResolve)],
      );
      retired += updated.rowCount || 0;
    }

    if (pendingRows.length < batchLimit) break;
  }
  return retired;
}
