import { isAcquisitionLane, type AcquisitionLane } from './acquisitionLaneKeys';

export type CrawlerAcquisitionMode = 'STATIC' | 'RENDERED';

/**
 * Closed taxonomy of why a discovered URL/page was not pursued. Counters
 * only — never URLs, HTML, or payloads — so retention stays memory-bounded
 * under the existing OOM protections.
 */
export const CRAWL_DROP_REASONS = [
  'invalid-protocol',
  /**
   * Shared crawl admission rejection (R6): a discovered seed or navigation
   * target failed VALIDATE or ASSET/RESOURCE checks and was excluded before
   * scoring, fetching, or queue-cap accounting.
   */
  'admission-rejected',
  'cross-origin-disallowed',
  'score-zero',
  'hint-rejected',
  'duplicate',
  'queue-cap',
  'depth-limit',
  'exploration-limit',
  /**
   * Per-seed cross-origin destination fan-out bound. A page with many
   * evidence-bearing external targets can exceed the bounded host/page budget;
   * skips set the seed ceiling so absence is never reported as complete.
   */
  'destination-budget',
  'already-visited',
  'control-slice',
  /** Same-origin iframe depth/count/fetch coverage cap. */
  'frame-slice',
  'page-budget',
  'queue-exhausted',
  /**
   * Frontier stopping-arbiter halt: the marginal-yield or remaining-value
   * floor (or budget) ended child exploration early under the P-C frontier
   * policy. Counted separately from exploration-limit so arbiter-driven
   * stops stay distinguishable from fixed-cap cutoffs in telemetry.
   */
  'frontier-yield-stop',
  /**
   * Bounded-response-cap truncation. Counted whenever a fetched response is
   * cut at MAX_CRAWL_RESPONSE_CHARS, independent of the single primary
   * ceiling label — so a later truncation is never lost when an earlier,
   * different cap already claimed `ceiling`.
   */
  'response-cap',
  /**
   * An explicit robots.txt Disallow rule excluded this URL. This is a
   * compliance/policy exclusion, not an unavailable-robots block: 4xx, 403,
   * 429 and unreachable robots.txt remain allowed (UNKNOWN).
   */
  'robots-disallowed',
  /**
   * The per-crawl Crawl-delay budget was exhausted before this URL could be
   * requested. The page was deliberately not fetched and coverage remains
   * incomplete; this is a bounded-pacing skip, not a robots Disallow rule.
   */
  'robots-delay-budget',
  /**
   * A fetched URL returned an image/font/script/media content type. It was
   * screened after fetch and did not consume the static page/exploration
   * budget; documents and HTML remain counted normally.
   */
  'asset-content-type',
] as const;
export type CrawlDropReason = typeof CRAWL_DROP_REASONS[number];
export function isCrawlDropReason(value: unknown): value is CrawlDropReason {
  return typeof value === 'string' && (CRAWL_DROP_REASONS as readonly string[]).includes(value);
}

/**
 * Closed taxonomy of ceilings that can truncate crawl coverage. A ceiling
 * entry means a named cap cut coverage short — never a terminal failure
 * cause (HTTP, network, content-type, login walls, rate limits, browser
 * defects), which keep living in failureClass. Absent when no cap tripped.
 */
export const CEILING_KINDS = [
  'page-budget',
  'depth-limit',
  'queue-cap',
  'exploration-limit',
  'response-cap',
  'total-timeout',
  /** Per-page static-control cap dropped eligible unique targets. */
  'control-slice',
  /** Same-origin iframe depth/count/fetch coverage cap. */
  'frame-slice',
  /** Frontier stopping-arbiter halt (see frontier-yield-stop above). */
  'frontier-yield',
  /** Per-crawl Crawl-delay budget ended coverage before a request. */
  'robots-delay-budget',
] as const;
export type CeilingKind = typeof CEILING_KINDS[number];
export function isCeilingKind(value: unknown): value is CeilingKind {
  return typeof value === 'string' && (CEILING_KINDS as readonly string[]).includes(value);
}

/**
 * Closed taxonomy for navigation exclusions recorded alongside rendered
 * telemetry. These are counts only, never URLs/selectors/text. The first four
 * are policy exclusions that can hide an unexamined destination; the last two
 * are click/selection exclusions already represented by the interaction
 * certificate and are retained here so the persisted record is self-contained.
 */
export const NAVIGATION_POLICY_EXCLUSION_REASONS = [
  'invalid-protocol',
  'admission-rejected',
  'cross-origin-disallowed',
  'destination-budget',
  'control-slice',
  'hint-rejected',
] as const;
export type NavigationPolicyExclusionReason = typeof NAVIGATION_POLICY_EXCLUSION_REASONS[number];
export function isNavigationPolicyExclusionReason(value: unknown): value is NavigationPolicyExclusionReason {
  return typeof value === 'string' && (NAVIGATION_POLICY_EXCLUSION_REASONS as readonly string[]).includes(value);
}

/** Bounded, taxonomy-checked navigation-exclusion counters. */
export function sanitizeNavigationPolicyExcluded(
  input: unknown,
): Partial<Record<NavigationPolicyExclusionReason, number>> {
  const excluded: Partial<Record<NavigationPolicyExclusionReason, number>> = {};
  if (input && typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) {
      if (isNavigationPolicyExclusionReason(key) && typeof value === 'number' && Number.isFinite(value) && value > 0) {
        excluded[key] = Math.min(999999, Math.floor(value));
      }
    }
  }
  return excluded;
}

/**
 * Diagnostic coverage certificate for rendered rows. It is deliberately
 * separate from outcome/retry semantics: P0.2 measures, P1.7 decides when a
 * bounded/policy/context reason must become PARTIALLY_INSPECTED.
 */
export const RENDERED_COVERAGE_REASONS = [
  'COMPLETE',
  'BOUNDED',
  'POLICY_EXCLUDED',
  'CONTEXT_UNREACHABLE',
  'UNKNOWN',
] as const;
export type RenderedCoverageReason = typeof RENDERED_COVERAGE_REASONS[number];
export function isRenderedCoverageReason(value: unknown): value is RenderedCoverageReason {
  return typeof value === 'string' && (RENDERED_COVERAGE_REASONS as readonly string[]).includes(value);
}

export interface RenderedCoverageInput {
  pagesInspected: number;
  budgetExhausted?: boolean;
  interactionGap?: boolean;
  scrollCapReachedStillGrowing?: boolean;
  /** Context sampling was abandoned for at least one page (no trustworthy
   * document identity), so unreached frames/shadow roots cannot be ruled out. */
  contextUnknown?: boolean;
  /**
   * @deprecated Measurement-only. Reported in `controlsStructuralHintRejected`
   * but intentionally not consulted by `resolveRenderedCoverageReason`:
   * structural disclosures are now clicked, so hint rejection alone is not an
   * unexamined destination.
   */
  structuralHintRejected?: number;
  /**
   * @deprecated Measurement-only. Reported in `controlsIconLabelRecovered` but
   * intentionally not consulted by `resolveRenderedCoverageReason`:
   * icon-label controls are now clicked, so recovery alone is not a gap.
   */
  iconLabelRecovered?: number;
  unresolvedFailedRequests?: number;
  /** Required same-host work still outstanding at stop: unvisited members or
   * transient-failed members a retry could recover. A required gap is a
   * bounded-traversal statement even when the page counter did not trip. */
  requiredUnvisited?: number;
  frameCount?: number;
  shadowRootCount?: number;
  closedShadowRootCount?: number;
  /** Declarative closed roots found in a raw main-document response. */
  declarativeClosedShadowRootCount?: number;
  /** Main-document responses whose raw body could not be scanned. */
  declarativeShadowScanGap?: number;
  /**
   * Community-relevant destinations beyond the bounded collector limit.
   * Cross-origin overflow is policy-filtered (plus direct Discord invites) so
   * unrelated vendor links cannot force BOUNDED; same-origin overflow is
   * pre-admission.
   */
  candidateCapTruncated?: number;
  popupTargets?: number;
  /** Allowed same-origin popup destinations captured but left unvisited by a
   * budget stop. A bounded traversal gap, never a clean absence. */
  popupDestinationsDropped?: number;
  /** Interaction-revealed same-origin destinations admitted but left
   * unvisited by the page budget/queue cap. */
  revealedSameOriginDropped?: number;
  /** Opaque icon-only controls that could not be inspected safely. */
  opaqueInteractiveControls?: number;
  navigationPolicyExcluded?: Partial<Record<NavigationPolicyExclusionReason, number>>;
  /**
   * A structural navigation anchor was observed but neither clicked (it would
   * replace the document) nor followed through enqueue admission. Its
   * destination was never examined, so coverage cannot resolve as COMPLETE.
   * Deterministic: retrying the same page applies the same hint filter.
   */
  unrecoveredNavigation?: boolean;
}

/**
 * Precedence is intentional: a named ceiling or an unexamined interaction is
 * a stronger statement than a policy/context exclusion, and zero processed
 * pages is always UNKNOWN rather than COMPLETE.
 */
export function resolveRenderedCoverageReason(input: RenderedCoverageInput): RenderedCoverageReason {
  if (!(Number(input.pagesInspected) > 0)) return 'UNKNOWN';
  const count = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  if (input.budgetExhausted === true
    || input.interactionGap === true
    || input.scrollCapReachedStillGrowing === true
    || input.contextUnknown === true
    || count(input.unresolvedFailedRequests) > 0
    || count(input.requiredUnvisited) > 0
    || count(input.popupDestinationsDropped) > 0
    || count(input.revealedSameOriginDropped) > 0
    || count(input.declarativeShadowScanGap) > 0
    || count(input.candidateCapTruncated) > 0) {
    return 'BOUNDED';
  }
  if (count(input.frameCount) > 0
    || count(input.shadowRootCount) > 0
    || count(input.closedShadowRootCount) > 0
    || count(input.declarativeClosedShadowRootCount) > 0
    || count(input.popupTargets) > 0
    || count(input.opaqueInteractiveControls) > 0) {
    return 'CONTEXT_UNREACHABLE';
  }
  const excluded = input.navigationPolicyExcluded || {};
  // Only destinations the navigation policy deliberately did not pursue are
  // coverage exclusions. `invalid-protocol` and `admission-rejected` are
  // format/security rejections (mailto links, assets, private addresses), not
  // unexamined navigation, and must not turn every ordinary page into a
  // policy gap. `unrecoveredNavigation` is a structural destination that was
  // neither clicked nor enqueued, so it is a real unexamined navigation.
  if (input.unrecoveredNavigation === true
    || count(excluded['cross-origin-disallowed']) > 0
    || count(excluded['destination-budget']) > 0) {
    return 'POLICY_EXCLUDED';
  }
  return 'COMPLETE';
}

/** Shared taxonomy/bound enforcement for drop counters, used both when
 * telemetry objects are constructed and when ledger rows are persisted, so
 * direct in-process consumers never receive invalid reason keys or
 * unbounded/non-integer counters either. */
export function sanitizeDropReasons(input: unknown): Partial<Record<CrawlDropReason, number>> {
  const drops: Partial<Record<CrawlDropReason, number>> = {};
  if (input && typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) {
      if (isCrawlDropReason(key) && typeof value === 'number' && Number.isFinite(value) && value > 0) {
        drops[key] = Math.min(999999, Math.floor(value));
      }
    }
  }
  return drops;
}

/** Shared bound for scroll usage counters (positive ints, capped). */
export function sanitizeScrollsUsed(input: unknown): number {
  return typeof input === 'number' && Number.isFinite(input) && input > 0
    ? Math.min(999999, Math.floor(input))
    : 0;
}

/**
 * Bounded experiment-attribution record for persisted observations. Answers
 * which experimental treatment (if any) was active for an observation, so
 * ladder/frontier crawls stay distinguishable from legacy crawls in the
 * ledger. All fields are bounded (no URLs/payloads); absent means legacy
 * (no experimental treatment active). Sanitizer drops malformed values
 * rather than storing them.
 */
export interface ExperimentAttribution {
  /** Treatment policy versions active, e.g. ['acquisition-ladder-v1']. */
  policies: string[];
  /** Admission method, e.g. 'sitemap-seed', 'structured-navigation'. */
  method?: string;
  /** Ladder seed admission counts (admitted vs considered). */
  admittedSeeds?: number;
  consideredSeeds?: number;
  /** Render escalation outcome for rendered rows. */
  escalation?: 'none' | 'static' | 'rendered';
  /** Stopping-arbiter reason when a halt cut coverage short. */
  stoppingReason?: string;
}

const EXPERIMENT_ATTRIBUTION_STRING_MAX = 64;

export function sanitizeExperimentAttribution(input: unknown): ExperimentAttribution | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const candidate = input as Partial<ExperimentAttribution>;
  const text = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    return value.replace(/\s+/g, ' ').trim().slice(0, EXPERIMENT_ATTRIBUTION_STRING_MAX) || undefined;
  };
  const count = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(999999, Math.floor(value)) : undefined;
  const policies = Array.isArray(candidate.policies)
    ? candidate.policies.map(text).filter((policy): policy is string => !!policy).slice(0, 4)
    : [];
  if (!policies.length) return undefined;
  const method = text(candidate.method);
  const admittedSeeds = count(candidate.admittedSeeds);
  const consideredSeeds = count(candidate.consideredSeeds);
  const escalation = candidate.escalation === 'none' || candidate.escalation === 'static' || candidate.escalation === 'rendered'
    ? candidate.escalation
    : undefined;
  const stoppingReason = text(candidate.stoppingReason);
  return {
    policies,
    ...(method ? { method } : {}),
    ...(admittedSeeds !== undefined ? { admittedSeeds } : {}),
    ...(consideredSeeds !== undefined ? { consideredSeeds } : {}),
    ...(escalation ? { escalation } : {}),
    ...(stoppingReason ? { stoppingReason } : {}),
  };
}

/** Tiny bounded counter for per-crawl drop/stop reasons (ints only). */
export interface DropCounter {
  count(reason: CrawlDropReason, n?: number): void;
  /**
   * Count once per key (typically the candidate URL): the anchor and dynamic
   * extraction passes can evaluate the same discovered link twice, and a
   * twice-seen candidate is still one lost candidate.
   */
  countUnique(reason: CrawlDropReason, key: string): void;
  snapshot(): Partial<Record<CrawlDropReason, number>>;
}
export function createDropCounter(): DropCounter {
  const counts = new Map<CrawlDropReason, number>();
  const seen = new Set<string>();
  return {
    count(reason, n = 1) {
      if (!isCrawlDropReason(reason)) return;
      if (!Number.isFinite(n) || n <= 0) return;
      counts.set(reason, (counts.get(reason) || 0) + Math.floor(n));
    },
    countUnique(reason, key) {
      if (!isCrawlDropReason(reason)) return;
      const marker = `${reason}\n${key}`;
      if (seen.has(marker)) return;
      seen.add(marker);
      counts.set(reason, (counts.get(reason) || 0) + 1);
    },
    snapshot() {
      return Object.fromEntries(counts);
    },
  };
}

export interface TierTrailEntry {
  engine: string;
  disposition: 'inspected' | 'attempted-failed' | 'not-started';
  outcome?: string;
  reason?: string;
  finalUrl?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface CrawlerTelemetry {
  mode: CrawlerAcquisitionMode;
  redirectsFollowed: number;
  pagesInspected: number;
  /** ISO crawl-start stamp shared by sibling static/rendered observations of
   * one inspection claim; the work ledger groups/bills by this anchor. */
  crawlStartedAt?: string;
  /** ISO crawl-finish stamp paired with crawlStartedAt. */
  crawlFinishedAt?: string;
  /** Per-engine inspection trail (static/moli/lightpanda/browserless/
   * chromium-local): only engines that actually started an attempt are
   * recorded as inspected/attempted; queued/skipped tiers are explicit
   * not-started entries. Bounded and sanitized on persistence. */
  tierTrail?: TierTrailEntry[];
  /**
   * True only when a named ceiling actually cut coverage short (see
   * `ceiling`). Derived, never set directly by crawlers: terminal failures
   * (HTTP, network, content-type, login walls, rate limits, browser defects)
   * must not inherit it from seed-level crawl state.
   */
  budgetExhausted: boolean;
  /**
   * The ceiling that truncated coverage, when one did. Absent means no cap
   * tripped for this observation — including terminal failures, which carry
   * their cause in failureClass instead.
   */
  ceiling?: { kind: CeilingKind };
  clicksStarted: number;
  clicksSucceeded: number;
  clicksFailed: number;
  requestsStarted: number;
  /**
   * Additive per-click failure taxonomy (fixed 7-kind keys; see
   * classifyRenderedClickFailure in renderedCrawlerPolicy.ts). Sparse:
   * omitted when no click has failed yet or the row predates instrumentation.
   * The coarser clickFailureClasses buckets live in detail text only and are
   * intentionally not part of this persisted interface.
   */
  clickFailureDetail?: Partial<Record<string, number>>;
  /**
   * Failed-click control kinds (anchor/button/role counts) and href-presence
   * count. Bounded aggregates only: no selectors, texts, or URLs. Sparse.
   */
  clickFailedTargetKinds?: { anchor?: number; button?: number; role?: number };
  clickFailedWithHref?: number;
  /**
   * Single sanitized first-failure sample per crawl ("kind|href|message",
   * URL-stripped, secrets-redacted, capped at 200 chars). Sparse. Never a
   * raw exception object or unbounded text.
   */
  firstClickFailureSample?: string;
  requestsFinished: number;
  requestsFailed: number;
  navigationTimeouts: number;
  blockedRequests: number;
  rateLimitedRequests: number;
  hostBackoffsApplied: number;
  /**
   * Bounded rendered-control coverage certificate (counts only, never
   * selectors/text/URLs). `Total` is the complete matched-control set on
   * processed pages; `Skipped` is the subset not examined because of the
   * 64-control evaluation window or click budget. Sparse: omitted when no
   * evidence-bearing control was enumerated or the row predates
   * instrumentation. Persisting these distinguishes 64-overflow from ordinary
   * click-budget slicing in production.
   */
  evidenceControlsTotal?: number;
  evidenceControlsClicked?: number;
  evidenceControlsFailed?: number;
  evidenceControlsSkipped?: number;
  /**
   * True when every processed page with controls had an entirely navigable
   * evaluation window: each window was fully examined with zero clicks, so
   * the durable retry offset may advance past it. Sparse; absent on rows that
   * predate instrumentation or when any page had clickable targets.
   */
  evidenceControlsNavigableOnly?: boolean;
  /**
   * True when a processed page had clickable controls inside its evaluation
   * window but recorded no progress (deadline, zero budget, detached marker).
   * The shared per-seed retry offset must not advance while such a window is
   * unexamined. Sparse; rendered-only.
   */
  evidenceControlsUncertified?: boolean;
  /**
   * Bounded full-pool positions the durable retry offset should advance: the
   * smallest per-page progress, so a page with a smaller pool is never rotated
   * past controls it did not examine. Sparse; absent on pre-instrumentation
   * rows.
   */
  evidenceControlsOffsetAdvance?: number;
  /**
   * P1.1/P1.2 navigation-coverage counters (rendered-only, counts only). The
   * pre-filter denominator answers how many controls existed before the
   * community-hint filter; `HintRejected` is the difference. Structural
   * navigation counts menu/nav/hamburger/tab/summary/aria-haspopup controls.
   * `StructuralDisclosure` counts those included in the click set because they
   * reveal content in place; `StructuralUnrecovered` counts structural
   * anchors still left to the enqueue path. Icon-label recovery counts
   * controls whose only useful label is title/aria-labelledby/child-alt/
   * data-label/SVG title/hidden text. None of these fields contain selectors,
   * text, or URLs.
   */
  controlsEnumeratedTotal?: number;
  controlsHintRejected?: number;
  controlsStructuralNavigation?: number;
  controlsStructuralHintRejected?: number;
  controlsStructuralDisclosure?: number;
  controlsStructuralUnrecovered?: number;
  controlsIconLabelRecovered?: number;
  popupTargets?: number;
  popupCaptured?: number;
  popupDestinationsDropped?: number;
  revealedSameOriginAdmitted?: number;
  revealedSameOriginDropped?: number;
  opaqueInteractiveControls?: number;
  /**
   * Context counters observed on processed pages. `frameCount` covers
   * iframe/frame/object/embed elements; `shadowRootCount` covers open shadow
   * roots; `closedShadowRootCount` covers closed roots detected by the bounded
   * attachShadow probe; `declarativeClosedShadowRootCount` covers parser-
   * attached closed roots found in the raw response (invisible in live DOM);
   * `declarativeShadowScanGap` counts main documents whose body could not be
   * scanned; `baseHrefPresent` records a document <base href>.
   * These are diagnostics for P1.3/P1.4/P1.5, not traversal claims.
   */
  frameCount?: number;
  shadowRootCount?: number;
  closedShadowRootCount?: number;
  declarativeClosedShadowRootCount?: number;
  declarativeShadowScanGap?: number;
  /**
   * Community-relevant destinations beyond the bounded collector limit.
   * Cross-origin overflow is policy-filtered (plus direct Discord invites) so
   * unrelated vendor links cannot force BOUNDED; same-origin overflow is
   * pre-admission.
   */
  candidateCapTruncated?: number;
  baseHrefPresent?: boolean;
  /**
   * True when the last permitted scroll iteration still found a growing
   * document. Distinguishes "page stopped growing" from "cap hit while
   * content was still arriving" for P1.7 truthfulness.
   */
  scrollCapReachedStillGrowing?: boolean;
  /**
   * Explicit policy-exclusion counters. `dropReasons` remains the canonical
   * enqueue/selection ledger; this field makes the navigation-relevant subset
   * available to coverage consumers without re-parsing drop keys.
   */
  navigationPolicyExcluded?: Partial<Record<NavigationPolicyExclusionReason, number>>;
  /**
   * Diagnostic coverage reason (see resolveRenderedCoverageReason). P0.2 only
   * records it; P1.7 decides when it changes the acquisition outcome.
   */
  coverageReason?: RenderedCoverageReason;
  /**
   * Compact per-crawl drop/stop counters keyed by CRAWL_DROP_REASONS
   * (ints only, taxonomy-bounded to 13 keys — never URLs or payloads).
   * Tells future investigations where candidate URLs were lost. Sparse:
   * absent when nothing was dropped.
   */
  dropReasons?: Partial<Record<CrawlDropReason, number>>;
  /**
   * Rendered scroll iterations actually executed this crawl. Answers whether
   * maxScrollsPerPage binds. Sparse: absent when zero/unapplicable (static).
   */
  scrollsUsed?: number;
  /**
   * Stable worker-instance attribution (`hostname:pid`, cached per process).
   * Distinguishes deployment replicas and worker processes in the persisted
   * ledger; absent on rows predating instrumentation.
   */
  workerInstanceId?: string;
  /**
   * Furthest rendered-crawler lifecycle stage confirmed for this observation
   * (see RenderedLifecycleStage). Rendered-only: the ledger sanitizer drops
   * this field on STATIC rows so static telemetry can never carry rendered
   * diagnostics. Absent on rows predating instrumentation.
   */
  lastLifecycleStage?: string;
  /**
   * Explicit zero-page/pre-handler reason for rendered rows with no inspected
   * pages (see RenderedZeroPageReason). Rendered-only, same retention rule as
   * lastLifecycleStage. Never a substitute for failureClass: retry and outcome
   * semantics keep reading failureClass; this field exists so zero-page
   * results are diagnosable instead of generic.
   */
  zeroPageReason?: string;
  /**
   * Bounded underlying launch/start error text (whitespace-collapsed, capped,
   * secrets redacted before persistence). Rendered-only, same retention rule.
   * Preserves the actual Playwright/browser cause instead of only the generic
   * classifier label.
   */
  launchCauseSnippet?: string;
  /**
   * Experimental treatment attribution (see ExperimentAttribution). Sparse:
   * absent on legacy crawls and on rows predating instrumentation.
   */
  experimentAttribution?: ExperimentAttribution;
  /**
   * Phase 0 acquisition-lane attribution. Sparse and additive: absent on rows
   * that predate instrumentation or whose caller has no lane. `acquisitionLane`
   * is a closed taxonomy value; job/slice/work fields are bounded provenance.
   */
  acquisitionLane?: AcquisitionLane;
  acquisitionJobType?: string;
  /** 1-based inspection pass; Phase 1 URL slices advance this per slice. */
  acquisitionSlicePass?: number;
  /** Required retryable work left after this pass (bounded count). */
  acquisitionWorkRemaining?: number;
  /**
   * Longest single rendered-gate admission wait for this crawl (milliseconds).
   * Capacity evidence only: never an acquisition failure. Sparse; absent for
   * static crawls and for rows predating instrumentation.
   */
  gateWaitMs?: number;
}

import os from 'node:os';

/**
 * Closed lifecycle taxonomy for the rendered crawler: the furthest stage with
 * affirmative evidence. Every zero-page outcome must map to one of these via
 * resolveRenderedZeroPageReason so the ledger tells where the crawl stopped:
 * seed accepted → gate acquired → crawler running → handler entered (navigation
 * completed) → page processed. Defined here (not in the fallback) so the
 * ledger sanitizer can validate persisted values without a dependency cycle.
 */
export const RENDERED_LIFECYCLE_STAGES = [
  'GATE_QUEUED',
  'GATE_ACQUIRED',
  'CRAWLER_RUNNING',
  'HANDLER_ENTERED',
  'PAGE_PROCESSED',
] as const;
export type RenderedLifecycleStage = typeof RENDERED_LIFECYCLE_STAGES[number];
export function isRenderedLifecycleStage(value: unknown): value is RenderedLifecycleStage {
  return typeof value === 'string' && (RENDERED_LIFECYCLE_STAGES as readonly string[]).includes(value);
}

/**
 * Closed zero-page/pre-handler reason taxonomy. Each reason names a concrete,
 * technically distinguishable terminal condition for inspectedPages===0 —
 * never a generic bucket. Kept separate from failureClass (which drives retry
 * and outcome semantics) so diagnosis never perturbs accounting.
 */
export const RENDERED_ZERO_PAGE_REASONS = [
  'GATE_SATURATED',
  'CRAWLER_START_FAILED',
  'BROWSER_LAUNCH_FAILED',
  'CRAWLER_RUN_THREW',
  'PRE_HANDLER_REQUEST_FAILURE',
  'DEADLINE_BEFORE_ADMISSION',
  'HANDLER_ENTERED_NO_PAGES',
  'CRAWLER_RETURNED_WITHOUT_REQUESTS',
] as const;
export type RenderedZeroPageReason = typeof RENDERED_ZERO_PAGE_REASONS[number];
export function isRenderedZeroPageReason(value: unknown): value is RenderedZeroPageReason {
  return typeof value === 'string' && (RENDERED_ZERO_PAGE_REASONS as readonly string[]).includes(value);
}

let cachedWorkerInstanceId: string | null = null;
/**
 * Stable per-process worker identity (`hostname:pid:startup discriminator`).
 * On Railway the hostname names the replica container; the pid and the
 * startup discriminator (random per process boot) make the id unique even
 * when a pid is reused after a worker restart. Cached: constant for the life
 * of the process, different across restarts. Documented as worker/process
 * provenance, not deployment provenance: no platform deployment id is
 * consumed, because none is reliably available at runtime.
 */
export function workerInstanceId(): string {
  if (!cachedWorkerInstanceId) {
    const host = (os.hostname() || 'unknown-host').toLowerCase();
    const discriminator = Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, '0');
    cachedWorkerInstanceId = `${host}:${process.pid}:${discriminator}`;
  }
  return cachedWorkerInstanceId;
}

export function emptyCrawlerTelemetry(mode: CrawlerAcquisitionMode): CrawlerTelemetry {
  return {
    mode,
    redirectsFollowed: 0,
    pagesInspected: 0,
    budgetExhausted: false,
    clicksStarted: 0,
    clicksSucceeded: 0,
    clicksFailed: 0,
    requestsStarted: 0,
    requestsFinished: 0,
    requestsFailed: 0,
    navigationTimeouts: 0,
    blockedRequests: 0,
    rateLimitedRequests: 0,
    hostBackoffsApplied: 0,
  };
}

export function renderedCrawlerTelemetry(input: {
  inspectedPages: number;
  clicks: number;
  complete: boolean;
  timedOut?: boolean;
  telemetry?: Partial<CrawlerTelemetry>;
  dropReasons?: Partial<Record<CrawlDropReason, number>>;
  scrollsUsed?: number;
  ceiling?: CeilingKind;
  experimentAttribution?: ExperimentAttribution;
}): CrawlerTelemetry {
  // Ceiling precedence: explicit > page-budget evidence > total timeout.
  // A timeout alone still records total-timeout (an elapsed budget is a
  // ceiling), but never inherits an unrelated cap, and terminal failures
  // without any cap carry no ceiling at all.
  const ceilingKind = input.ceiling
    ?? (sanitizeDropReasons(input.dropReasons)['page-budget'] ? 'page-budget' as const : undefined)
    ?? (input.timedOut ? 'total-timeout' as const : undefined);
  // A spread-carried ceiling/budget flag could only ever be stale (inner
  // telemetry never owns the ceiling decision), so both are stripped before
  // the derived values below are set. Coverage fields are stripped as well:
  // adding them back only after a taxonomy check must never leave an invalid
  // spread-carried value in the returned object (direct readers do not go
  // through the persistence sanitizer).
  const {
    ceiling: _staleCeiling,
    budgetExhausted: _staleExhausted,
    navigationPolicyExcluded: staleNavigationPolicyExcluded,
    coverageReason: staleCoverageReason,
    ...restTelemetry
  } = (input.telemetry || {}) as Partial<CrawlerTelemetry>;
  void _staleCeiling;
  void _staleExhausted;
  return {
    ...emptyCrawlerTelemetry('RENDERED'),
    ...restTelemetry,
    pagesInspected: input.inspectedPages,
    clicksSucceeded: input.clicks,
    budgetExhausted: ceilingKind !== undefined,
    ...(ceilingKind ? { ceiling: { kind: ceilingKind } } : {}),
    // Instance attribution is always this process: telemetry objects are built
    // in-process per crawl, so a spread-carried id could only ever be stale.
    workerInstanceId: workerInstanceId(),
    mode: 'RENDERED',
    ...(Object.keys(sanitizeDropReasons(input.dropReasons)).length ? { dropReasons: sanitizeDropReasons(input.dropReasons) } : {}),
    ...(sanitizeScrollsUsed(input.scrollsUsed) > 0 ? { scrollsUsed: sanitizeScrollsUsed(input.scrollsUsed) } : {}),
    ...(Object.keys(sanitizeNavigationPolicyExcluded(staleNavigationPolicyExcluded)).length
      ? { navigationPolicyExcluded: sanitizeNavigationPolicyExcluded(staleNavigationPolicyExcluded) }
      : {}),
    ...(isRenderedCoverageReason(staleCoverageReason) ? { coverageReason: staleCoverageReason } : {}),
    ...(sanitizeExperimentAttribution(input.experimentAttribution) ? { experimentAttribution: sanitizeExperimentAttribution(input.experimentAttribution)! } : {}),
  };
}

export function staticCrawlerTelemetry(input: {
  redirectsFollowed: number;
  pagesInspected: number;
  ceiling?: CeilingKind;
  dropReasons?: Partial<Record<CrawlDropReason, number>>;
  experimentAttribution?: ExperimentAttribution;
}): CrawlerTelemetry {
  return {
    ...emptyCrawlerTelemetry('STATIC'),
    redirectsFollowed: Math.max(0, Math.floor(input.redirectsFollowed)),
    pagesInspected: Math.max(0, Math.floor(input.pagesInspected)),
    budgetExhausted: input.ceiling !== undefined,
    ...(input.ceiling ? { ceiling: { kind: input.ceiling } } : {}),
    workerInstanceId: workerInstanceId(),
    ...(Object.keys(sanitizeDropReasons(input.dropReasons)).length ? { dropReasons: sanitizeDropReasons(input.dropReasons) } : {}),
    ...(sanitizeExperimentAttribution(input.experimentAttribution) ? { experimentAttribution: sanitizeExperimentAttribution(input.experimentAttribution)! } : {}),
  };
}

/**
 * Bounded click-failure taxonomy sanitizer (closed 7-kind keys, non-negative
 * ints, additionally clamped to maxTotal so persisted counters can never
 * exceed the crawl's actual click attempts). Unknown keys, non-finite, and
 * non-positive values are dropped rather than stored. Clamping spends a fixed
 * taxonomy-order budget, so both per-key and total counts stay bounded.
 */
const CLICK_FAILURE_DETAIL_KEYS = [
  'timeout',
  'detached_stale',
  'overlay_intercepted',
  'nav_interrupted',
  'target_closed',
  'network',
  'other',
] as const;

function clampCountRecord(
  record: Record<string, unknown>,
  keys: readonly string[],
  maxTotal: number,
): Partial<Record<string, number>> | undefined {
  // Infinity (the default when callers omit maxTotal) means an unlimited
  // budget: direct callers retain valid counters unclamped, while
  // safeCrawlerTelemetry always passes the finite clicksStarted count so
  // persisted rows stay bounded by actual attempts. Only finite positive
  // budgets clamp; anything else yields no positive counts.
  const unlimited = maxTotal === Number.POSITIVE_INFINITY;
  const budget = unlimited ? Number.POSITIVE_INFINITY : Number.isFinite(maxTotal) && maxTotal > 0 ? Math.floor(maxTotal) : 0;
  const out: Partial<Record<string, number>> = {};
  let remaining = budget;
  for (const key of keys) {
    if (remaining <= 0) break;
    const entry = record[key];
    if (typeof entry === 'number' && Number.isFinite(entry) && entry > 0) {
      const taken = unlimited ? Math.floor(entry) : Math.min(Math.floor(entry), remaining);
      if (taken > 0) {
        out[key] = taken;
        remaining -= taken;
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeClickFailureDetail(
  value: unknown,
  maxTotal: number = Number.POSITIVE_INFINITY,
): Partial<Record<string, number>> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  return clampCountRecord(value as Record<string, unknown>, CLICK_FAILURE_DETAIL_KEYS, maxTotal);
}

const CLICK_TARGET_KIND_KEYS = ['anchor', 'button', 'role'] as const;

export function sanitizeClickFailedTargetKinds(
  value: unknown,
  maxTotal: number = Number.POSITIVE_INFINITY,
): { anchor?: number; button?: number; role?: number } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  return clampCountRecord(value as Record<string, unknown>, CLICK_TARGET_KIND_KEYS, maxTotal) as
    | { anchor?: number; button?: number; role?: number }
    | undefined;
}

/**
 * First-failure sample sanitizer for the persistence boundary: strips URLs
 * and query strings, then applies the shared secret redaction, capped at 200
 * chars. Mirrors buildClickFailureSample's producer-side sanitation so ledger
 * rows are safe even if a caller passes unsanitized text.
 */
export function sanitizeClickFailureSample(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const stripped = value.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[url]').replace(/[\r\n\t]+/g, ' ').trim();
  const redacted = redactCauseSnippet(stripped, 200);
  if (!redacted) return undefined;
  return redacted.slice(0, 200) || undefined;
}


function sanitizeTierTrail(input: unknown): TierTrailEntry[] | undefined {
  if (!Array.isArray(input) || input.length === 0) return undefined;
  const str = (v: unknown, max: number): string | undefined =>
    typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, max) || undefined : undefined;
  const iso = (v: unknown): string | undefined => {
    const text = str(v, 40);
    if (!text) return undefined;
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/.test(text)
      && Number.isFinite(Date.parse(text)) ? text : undefined;
  };
  const safeUrl = (v: unknown): string | undefined => {
    const text = str(v, 300);
    if (!text) return undefined;
    try {
      const u = new URL(text);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
      return `${u.origin}${u.pathname}`;
    } catch {
      return undefined;
    }
  };
  const out: TierTrailEntry[] = [];
  // Validate entries before applying the output cap so malformed leading rows
  // cannot crowd out legitimate engine evidence later in the trail. Input is
  // still bounded to keep adversarial arrays cheap.
  for (const raw of input.slice(0, 64)) {
    if (out.length >= 8) break;
    if (!raw || typeof raw !== 'object') continue;
    const e = raw as Partial<TierTrailEntry>;
    const engine = str(e.engine, 40);
    // Drop malformed entries outright: never manufacture failure evidence.
    if (!engine) continue;
    if (e.disposition !== 'inspected' && e.disposition !== 'attempted-failed' && e.disposition !== 'not-started') continue;
    out.push({
      engine,
      disposition: e.disposition,
      ...(str(e.outcome, 60) ? { outcome: str(e.outcome, 60) } : {}),
      ...(str(e.reason, 120) ? { reason: str(e.reason, 120) } : {}),
      ...(safeUrl(e.finalUrl) ? { finalUrl: safeUrl(e.finalUrl) } : {}),
      ...(iso(e.startedAt) ? { startedAt: iso(e.startedAt) } : {}),
      ...(iso(e.finishedAt) ? { finishedAt: iso(e.finishedAt) } : {}),
    });
  }
  return out.length ? out : undefined;
}

export function safeCrawlerTelemetry(input: unknown): CrawlerTelemetry | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const candidate = input as Partial<CrawlerTelemetry>;
  if (candidate.mode !== 'STATIC' && candidate.mode !== 'RENDERED') return undefined;
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  // Established persisted-counter ceiling (same bound as drop reasons, scrolls,
  // and experiment attribution). The control offset indexes the rotated
  // 64-control evaluation window, so a larger persisted value is malformed.
  const MAX_TELEMETRY_COUNTER = 999999;
  const MAX_EVIDENCE_CONTROL_OFFSET = 64;
  const boundedCount = (value: unknown) => Math.min(MAX_TELEMETRY_COUNTER, number(value));
  // Bounded sanitized string: collapsed whitespace, capped length. Non-string
  // input yields undefined so malformed persisted rows cannot smuggle text.
  const text = (value: unknown, max: number): string | undefined => {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    return value.replace(/\s+/g, ' ').trim().slice(0, max) || undefined;
  };
  // Lifecycle stage, zero-page reason, and browser cause are rendered-only
  // diagnostics (see browserCommunityFallback): the sanitizer drops them on
  // STATIC rows so static telemetry can never carry rendered diagnostics.
  // The cause additionally passes through the redaction routine — truncation
  // alone is not redaction, and the sanitizer must stay safe even if a caller
  // passes unredacted text. Unknown taxonomy values are dropped rather than
  // stored. Rows predating instrumentation simply omit these fields.
  const stage = candidate.mode === 'RENDERED' ? text(candidate.lastLifecycleStage, 40) : undefined;
  const reason = candidate.mode === 'RENDERED' ? text(candidate.zeroPageReason, 40) : undefined;
  const cause = candidate.mode === 'RENDERED' ? redactCauseSnippet(candidate.launchCauseSnippet) : undefined;
  // Drop-reason counters and scroll usage are compact ints under a closed
  // taxonomy (no URLs/payloads); unknown keys, non-finite, and non-positive
  // values are dropped rather than stored. Allowed on both modes: static
  // records enqueue/drop reasons, rendered records those plus scroll usage.
  // Shared with the constructors so direct consumers get the same bounds as
  // persisted rows.
  const drops = sanitizeDropReasons(candidate.dropReasons);
  const scrolls = sanitizeScrollsUsed(candidate.scrollsUsed);
  const attribution = sanitizeExperimentAttribution(candidate.experimentAttribution);
  const instance = text(candidate.workerInstanceId, 120);
  // Phase 0 acquisition-lane attribution is a closed lane value plus bounded
  // provenance. Unknown lanes are dropped instead of persisted; the numeric
  // fields are capped independently because a gate wait can legitimately
  // exceed the ordinary telemetry-counter ceiling.
  const acquisitionLane = isAcquisitionLane(candidate.acquisitionLane) ? candidate.acquisitionLane : undefined;
  const acquisitionJobType = text(candidate.acquisitionJobType, 96);
  const acquisitionSlicePass = number(candidate.acquisitionSlicePass) > 0
    ? Math.min(MAX_TELEMETRY_COUNTER, number(candidate.acquisitionSlicePass))
    : undefined;
  const acquisitionWorkRemaining = typeof candidate.acquisitionWorkRemaining === 'number' && Number.isFinite(candidate.acquisitionWorkRemaining)
    ? boundedCount(candidate.acquisitionWorkRemaining)
    : undefined;
  // Gate waits only exist for the rendered path; a static row carrying one is
  // malformed input, not capacity evidence.
  const gateWaitMs = candidate.mode === 'RENDERED' && number(candidate.gateWaitMs) > 0
    ? Math.min(86_400_000, number(candidate.gateWaitMs))
    : undefined;
  // Claim anchor: must survive persistence or ledger claim grouping falls
  // back to timestamp windows (both modes emit it; validate as a date).
  const crawlStartedAt = typeof candidate.crawlStartedAt === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/.test(candidate.crawlStartedAt)
    && Number.isFinite(Date.parse(candidate.crawlStartedAt))
    ? candidate.crawlStartedAt.slice(0, 40)
    : undefined;
  const crawlFinishedAt = typeof candidate.crawlFinishedAt === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/.test(candidate.crawlFinishedAt)
    && Number.isFinite(Date.parse(candidate.crawlFinishedAt))
    ? candidate.crawlFinishedAt.slice(0, 40)
    : undefined;
  const ceiling = candidate.ceiling && typeof candidate.ceiling === 'object' && isCeilingKind((candidate.ceiling as { kind?: unknown }).kind)
    ? { kind: (candidate.ceiling as { kind: CeilingKind }).kind }
    : undefined;
  // Backward compatibility: rows persisted before ceiling taxonomy keep
  // their recorded boolean (only new rows are derived strictly). The
  // constructors above never emit budgetExhausted without a ceiling.
  const legacyExhausted = candidate.budgetExhausted === true;
  // Sanitize once so validation and persistence see the identical trail.
  const tierTrail = sanitizeTierTrail(candidate.tierTrail);
  return {
    ...emptyCrawlerTelemetry(candidate.mode),
    redirectsFollowed: number(candidate.redirectsFollowed),
    pagesInspected: number(candidate.pagesInspected),
    budgetExhausted: ceiling !== undefined || legacyExhausted,
    clicksStarted: number(candidate.clicksStarted),
    clicksSucceeded: number(candidate.clicksSucceeded),
    clicksFailed: number(candidate.clicksFailed),
    requestsStarted: number(candidate.requestsStarted),
    requestsFinished: number(candidate.requestsFinished),
    requestsFailed: number(candidate.requestsFailed),
    navigationTimeouts: number(candidate.navigationTimeouts),
    blockedRequests: number(candidate.blockedRequests),
    rateLimitedRequests: number(candidate.rateLimitedRequests),
    hostBackoffsApplied: number(candidate.hostBackoffsApplied),
    ...(candidate.mode === 'RENDERED' && number(candidate.evidenceControlsTotal) > 0
      ? { evidenceControlsTotal: boundedCount(candidate.evidenceControlsTotal) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.evidenceControlsClicked) > 0
      ? { evidenceControlsClicked: boundedCount(candidate.evidenceControlsClicked) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.evidenceControlsFailed) > 0
      ? { evidenceControlsFailed: boundedCount(candidate.evidenceControlsFailed) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.evidenceControlsSkipped) > 0
      ? { evidenceControlsSkipped: boundedCount(candidate.evidenceControlsSkipped) }
      : {}),
    ...(candidate.mode === 'RENDERED' && (candidate as { evidenceControlsNavigableOnly?: unknown }).evidenceControlsNavigableOnly === true
      ? { evidenceControlsNavigableOnly: true }
      : {}),
    ...(candidate.mode === 'RENDERED' && (candidate as { evidenceControlsUncertified?: unknown }).evidenceControlsUncertified === true
      ? { evidenceControlsUncertified: true }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.evidenceControlsOffsetAdvance) > 0
      ? { evidenceControlsOffsetAdvance: Math.min(MAX_EVIDENCE_CONTROL_OFFSET, boundedCount(candidate.evidenceControlsOffsetAdvance)) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.controlsEnumeratedTotal) > 0
      ? { controlsEnumeratedTotal: boundedCount(candidate.controlsEnumeratedTotal) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.controlsHintRejected) > 0
      ? { controlsHintRejected: boundedCount(candidate.controlsHintRejected) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.controlsStructuralNavigation) > 0
      ? { controlsStructuralNavigation: boundedCount(candidate.controlsStructuralNavigation) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.controlsStructuralHintRejected) > 0
      ? { controlsStructuralHintRejected: boundedCount(candidate.controlsStructuralHintRejected) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.controlsStructuralDisclosure) > 0
      ? { controlsStructuralDisclosure: boundedCount(candidate.controlsStructuralDisclosure) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.controlsStructuralUnrecovered) > 0
      ? { controlsStructuralUnrecovered: boundedCount(candidate.controlsStructuralUnrecovered) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.controlsIconLabelRecovered) > 0
      ? { controlsIconLabelRecovered: boundedCount(candidate.controlsIconLabelRecovered) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.popupTargets) > 0
      ? { popupTargets: boundedCount(candidate.popupTargets) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.popupCaptured) > 0
      ? { popupCaptured: boundedCount(candidate.popupCaptured) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.popupDestinationsDropped) > 0
      ? { popupDestinationsDropped: boundedCount(candidate.popupDestinationsDropped) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.revealedSameOriginAdmitted) > 0
      ? { revealedSameOriginAdmitted: boundedCount(candidate.revealedSameOriginAdmitted) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.revealedSameOriginDropped) > 0
      ? { revealedSameOriginDropped: boundedCount(candidate.revealedSameOriginDropped) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.opaqueInteractiveControls) > 0
      ? { opaqueInteractiveControls: boundedCount(candidate.opaqueInteractiveControls) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.frameCount) > 0
      ? { frameCount: boundedCount(candidate.frameCount) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.shadowRootCount) > 0
      ? { shadowRootCount: boundedCount(candidate.shadowRootCount) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.closedShadowRootCount) > 0
      ? { closedShadowRootCount: boundedCount(candidate.closedShadowRootCount) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.declarativeClosedShadowRootCount) > 0
      ? { declarativeClosedShadowRootCount: boundedCount(candidate.declarativeClosedShadowRootCount) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.declarativeShadowScanGap) > 0
      ? { declarativeShadowScanGap: boundedCount(candidate.declarativeShadowScanGap) }
      : {}),
    ...(candidate.mode === 'RENDERED' && number(candidate.candidateCapTruncated) > 0
      ? { candidateCapTruncated: boundedCount(candidate.candidateCapTruncated) }
      : {}),
    ...(candidate.mode === 'RENDERED' && candidate.baseHrefPresent === true
      ? { baseHrefPresent: true }
      : {}),
    ...(candidate.mode === 'RENDERED' && candidate.scrollCapReachedStillGrowing === true
      ? { scrollCapReachedStillGrowing: true }
      : {}),
    ...(candidate.mode === 'RENDERED' && Object.keys(sanitizeNavigationPolicyExcluded(candidate.navigationPolicyExcluded)).length
      ? { navigationPolicyExcluded: sanitizeNavigationPolicyExcluded(candidate.navigationPolicyExcluded) }
      : {}),
    ...(candidate.mode === 'RENDERED' && isRenderedCoverageReason(candidate.coverageReason)
      ? { coverageReason: candidate.coverageReason }
      : {}),
    ...(isRenderedLifecycleStage(stage) ? { lastLifecycleStage: stage } : {}),
    ...(isRenderedZeroPageReason(reason) ? { zeroPageReason: reason } : {}),
    ...(cause ? { launchCauseSnippet: cause } : {}),
    ...(instance ? { workerInstanceId: instance } : {}),
    ...(Object.keys(drops).length ? { dropReasons: drops } : {}),
    ...(scrolls > 0 ? { scrollsUsed: scrolls } : {}),
    ...(attribution ? { experimentAttribution: attribution } : {}),
    ...(acquisitionLane ? { acquisitionLane } : {}),
    ...(acquisitionJobType ? { acquisitionJobType } : {}),
    ...(acquisitionSlicePass !== undefined ? { acquisitionSlicePass } : {}),
    ...(acquisitionWorkRemaining !== undefined ? { acquisitionWorkRemaining } : {}),
    ...(gateWaitMs !== undefined ? { gateWaitMs } : {}),
    ...(crawlStartedAt !== undefined ? { crawlStartedAt } : {}),
    ...(crawlFinishedAt !== undefined ? { crawlFinishedAt } : {}),
    ...(tierTrail ? { tierTrail } : {}),
    ...(ceiling ? { ceiling } : {}),
    ...(sanitizeClickFailureDetail(
      (candidate as { clickFailureDetail?: unknown }).clickFailureDetail,
      number(candidate.clicksStarted),
    )
      ? {
          clickFailureDetail: sanitizeClickFailureDetail(
            (candidate as { clickFailureDetail?: unknown }).clickFailureDetail,
            number(candidate.clicksStarted),
          )!,
        }
      : {}),
    ...(sanitizeClickFailedTargetKinds(
      (candidate as { clickFailedTargetKinds?: unknown }).clickFailedTargetKinds,
      number(candidate.clicksStarted),
    )
      ? {
          clickFailedTargetKinds: sanitizeClickFailedTargetKinds(
            (candidate as { clickFailedTargetKinds?: unknown }).clickFailedTargetKinds,
            number(candidate.clicksStarted),
          )!,
        }
      : {}),
    ...(typeof (candidate as { clickFailedWithHref?: unknown }).clickFailedWithHref === 'number' &&
    Number.isFinite((candidate as { clickFailedWithHref?: unknown }).clickFailedWithHref) &&
    (candidate as { clickFailedWithHref?: number }).clickFailedWithHref! > 0
      ? {
          clickFailedWithHref: Math.min(
            Math.floor((candidate as { clickFailedWithHref?: number }).clickFailedWithHref!),
            number(candidate.clicksStarted),
          ),
        }
      : {}),
    ...(sanitizeClickFailureSample((candidate as { firstClickFailureSample?: unknown }).firstClickFailureSample)
      ? { firstClickFailureSample: sanitizeClickFailureSample((candidate as { firstClickFailureSample?: unknown }).firstClickFailureSample)! }
      : {}),
  };
}

/**
 * Bounded safe redaction for persisted/visible diagnostics. Truncation is not
 * redaction, and both launchCauseSnippet and acquisition detail persist —
 * so secrets are scrubbed before either receives the text:
 * - URL userinfo (`scheme://user:pass@host` → `scheme://***@host`);
 * - query/fragment values on sensitive keys (token, secret, key, auth,
 *   password, session, bearer) → `key=***`;
 * - bearer/basic authorization material → `Bearer ***, Basic ***`;
 * - password-style assignments (`\"password\": \"...\"`, `password=...`);
 * - home-directory filesystem paths (`/root/...`, `/home/<user>/...`).
 * Error classes, codes, hostnames, non-sensitive paths, and Chromium internals
 * survive: diagnostics keep everything that identifies the failure mode.
 */
export function redactCauseSnippet(raw: unknown, maxLength = 500): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let out = raw.replace(/\s+/g, ' ').trim();
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:]+:)[^@/\s]+@/g, '$1***@');
  out = out.replace(/((?:^|[\s?&#;])(?:[^?&#;=\s]*?(?:token|secret|api[_-]?key|auth|password|passwd|pwd|credential|session|bearer)[^?&#;=]*)=)[^?&#;\s]*/gi, '$1***');
  out = out.replace(/\b([Bb]earer\s+)[A-Za-z0-9\-._~+/=]{4,}/g, '$1***');
  out = out.replace(/\b([Bb]asic\s+)[A-Za-z0-9+/=]{8,}/g, '$1***');
  out = out.replace(/((?:"|')?(?:password|passwd|pwd|secret|api[_-]?key)(?:"|')?\s*[:=]\s*"?)[^"\s,}]+/gi, '$1***');
  out = out.replace(/\/(?:root|home\/[^/\s'"]+)(?:\/[^\s'"]*)?/g, '/<redacted-path>');
  const flat = out.trim().slice(0, Math.max(1, maxLength));
  return flat || undefined;
}
