import { randomUUID } from 'node:crypto';
import { getDb } from './db';
import { canonicalCountry } from './countryInference';
import {
  assessGeneratedNativeQueryDetailed,
  type NativeQueryCandidate,
} from './nativeQueryGeneration';
import { assessGeneratedSurface, type GeneratedSurfaceHistoryRow } from './generatedQuerySurface';
import {
  buildFrontierProposal,
  persistFrontierProposals,
  type DiscoveryFrontierProposal,
} from './discoveryProposalGenerators';
import { normalizeCandidateText } from './queryDuplicateGuard';
import { semanticQueryKey } from './queryQuality/composition';
import { SUPPORTED_DORMANT_COUNTRIES, SUPPORTED_PRODUCTION_COUNTRIES } from '../src/data/initial_countries';
import { countryIdentityKey, findCountryExclusion } from './countryExclusionRules';
import type { QueryGenerationMode, QueryGenerationSource } from './queryGenerationProvenance';

export const STRANDED_PROMOTION_COHORT = 'stranded_candidate_memory_stage0';
export const STRANDED_PROMOTION_ENABLED_SETTING = 'stranded_candidate_promotion_enabled';
export const STRANDED_PROMOTION_TOTAL_LIMIT_SETTING = 'stranded_candidate_promotion_total_limit';
export const STRANDED_PROMOTION_SCAN_BATCH_SETTING = 'stranded_candidate_promotion_scan_batch';
export const STRANDED_PROMOTION_CUTOFF_SETTING = 'stranded_candidate_promotion_cutoff';
export const STRANDED_PROMOTION_TOTAL_SETTING = 'stranded_candidate_promotion_promoted_total';
export const STRANDED_PROMOTION_LAST_RUN_SETTING = 'stranded_candidate_promotion_last_run';

/** Cross-process cohort lock; held only for the duration of one apply transaction. */
export const STRANDED_PROMOTION_ADVISORY_LOCK = 'stranded_candidate_promotion_stage0';

export const STRANDED_PROMOTION_DEFAULT_TOTAL_LIMIT = 750;
export const STRANDED_PROMOTION_DEFAULT_SCAN_BATCH = 250;
export const STRANDED_PROMOTION_MAX_TOTAL_LIMIT = 1000;
export const STRANDED_PROMOTION_MIN_LLM_CONFIDENCE = 0.75;

/**
 * Per-country history caps for the duplicate screen. Promotion scans are
 * bounded, so the comparison corpus must be bounded too: an unbounded load
 * made each pass proportional to all historical queries ever generated.
 * Newest/most recently exercised rows are retained because they are the most
 * likely duplicate surfaces.
 */
export const STRANDED_DUPLICATE_HISTORY_LIMITS = Object.freeze({
  library: 1500,
  frontier: 1500,
  memory: 2000,
});

const VALID_MODES = new Set<QueryGenerationMode>(['OPEN_WORLD', 'REAL_SIGNAL', 'GROUNDED']);
const VALID_SOURCES = new Set<QueryGenerationSource>(['LLM', 'AUTOCOMPLETE']);

export interface StrandedMemoryRow {
  id: number;
  country: string;
  language: string;
  source: string | null;
  mode: string | null;
  normalized_query: string;
  metadata?: Record<string, unknown> | null;
  batch_key?: string | null;
  provider?: string | null;
  model?: string | null;
  prompt_version?: string | null;
  first_seen_at?: string | Date | null;
  last_seen_at?: string | Date | null;
}

/**
 * Country-policy snapshot used by the pure evaluator. Production loads this
 * from the same registry/exclusion/scope sources as live generation; tests can
 * inject it directly. A direct target mirrors resolveAutonomousCountries: it
 * bypasses scope/dormant gating but never the hard-exclusion list.
 */
export interface StrandedCountryPolicy {
  /** Live autonomous sweep vocabulary (country_vocabularies); when present,
   * a country outside this vocabulary is never scheduled by the live policy. */
  vocabCountries?: readonly string[];
  supportedCountries?: readonly string[];
  dormantCountries?: readonly string[];
  excludedCountries?: ReadonlyArray<{ country_name: string; reason?: string | null }>;
  scope?: 'GLOBAL' | 'SELECTED_COUNTRIES';
  selectedCountries?: readonly string[];
  targetCountry?: string | null;
}

export interface StrandedCandidateEvaluation {
  status: 'ELIGIBLE' | 'REJECTED';
  reasons: string[];
  proposal?: DiscoveryFrontierProposal;
  candidate?: NativeQueryCandidate;
}

interface DuplicateHistoryEntry {
  tokens: Set<string>;
  intent: string | null;
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
type TransactionRunner = Queryable & { release?: (destroy?: boolean) => void };

async function readSetting(db: Queryable, key: string, fallback: string): Promise<string> {
  const res = await db.query('SELECT setting_value FROM app_settings WHERE setting_key=$1', [key]);
  return res.rows[0]?.setting_value ?? fallback;
}

async function writeSetting(db: Queryable, key: string, value: string): Promise<void> {
  await db.query(
    'INSERT INTO app_settings(setting_key,setting_value) VALUES($1,$2) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value',
    [key, value],
  );
}

export interface ConcreteDuplicateIndex {
  exact: Set<string>;
  semantic: Set<string>;
  entries: DuplicateHistoryEntry[];
}

function normalizedText(value: string): string {
  return normalizeCandidateText(String(value || ''));
}

function tokenSet(normalized: string): Set<string> {
  return new Set(normalized.split(/\s+/u).filter(Boolean));
}

/** Pre-indexed equivalent of classifyCandidateDuplicate for batch screening. */
export function buildDuplicateIndex(history: Array<{ query: string; aliasOf?: string | null; intent?: string | null }>): ConcreteDuplicateIndex {
  const index: ConcreteDuplicateIndex = { exact: new Set(), semantic: new Set(), entries: [] };
  for (const item of history) {
    const normalized = normalizedText(item.aliasOf || item.query);
    if (!normalized) continue;
    index.exact.add(normalized);
    index.semantic.add(semanticQueryKey(normalized));
    index.entries.push({
      tokens: tokenSet(normalized),
      intent: typeof item.intent === 'string' && item.intent.trim() ? item.intent.trim() : null,
    });
  }
  return index;
}

export function addToDuplicateIndex(index: ConcreteDuplicateIndex, query: string, intent?: string | null): void {
  const normalized = normalizedText(query);
  if (!normalized) return;
  index.exact.add(normalized);
  index.semantic.add(semanticQueryKey(normalized));
  index.entries.push({
    tokens: tokenSet(normalized),
    intent: typeof intent === 'string' && intent.trim() ? intent.trim() : null,
  });
}

export function classifyAgainstDuplicateIndex(
  index: ConcreteDuplicateIndex,
  query: string,
  intent?: string | null,
): { duplicate: boolean; class: 'EXACT' | 'SEMANTIC' | null } {
  const normalized = normalizedText(query);
  if (!normalized) return { duplicate: true, class: 'EXACT' };
  if (index.exact.has(normalized)) return { duplicate: true, class: 'EXACT' };
  const semantic = semanticQueryKey(normalized);
  if (index.semantic.has(semantic)) return { duplicate: true, class: 'SEMANTIC' };
  const tokens = tokenSet(normalized);
  for (const entry of index.entries) {
    // Matches classifyCandidateDuplicate: near-duplicate (Jaccard >= 0.8) is a
    // hard semantic duplicate only when the declared intent is compatible.
    if (intent && entry.intent && intent !== entry.intent) continue;
    if (!tokens.size && !entry.tokens.size) return { duplicate: true, class: 'SEMANTIC' };
    if (!tokens.size || !entry.tokens.size) continue;
    let intersection = 0;
    for (const token of tokens) if (entry.tokens.has(token)) intersection++;
    const similarity = intersection / (tokens.size + entry.tokens.size - intersection);
    if (similarity >= 0.8) return { duplicate: true, class: 'SEMANTIC' };
  }
  return { duplicate: false, class: null };
}

/**
 * Pure country-policy screen for a stranded row. Mirrors the live autonomous
 * sweep resolver: supported registry first, then hard exclusions, then the
 * selected-country scope and dormant preservation. The registry defaults are
 * the production constants, so an evaluator caller cannot silently accept an
 * unsupported country by omitting a policy.
 */
const COUNTRY_POLICY_KEY = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');

export function strandedCountryPolicyRejection(
  country: string,
  policy: StrandedCountryPolicy = {},
): string | null {
  const key = COUNTRY_POLICY_KEY(country);
  const identity = countryIdentityKey(country);
  if (!identity || !key) return 'COUNTRY_MISSING';
  const exclusion = findCountryExclusion(
    country,
    (policy.excludedCountries || []).map(item => ({ country_name: item.country_name, reason: String(item.reason || '') })),
  );

  // A deliberate single-target override resolves only that target (unless it
  // is excluded): it bypasses the registry, vocabulary, scope and dormant
  // filters, exactly like resolveAutonomousCountries.
  if (policy.targetCountry) {
    if (countryIdentityKey(policy.targetCountry) !== identity) return 'COUNTRY_OUT_OF_TARGET';
    return exclusion ? 'COUNTRY_EXCLUDED' : null;
  }

  if (policy.vocabCountries !== undefined) {
    const vocab = new Set(policy.vocabCountries.map(item => COUNTRY_POLICY_KEY(item)).filter(Boolean));
    if (!vocab.has(key)) return 'COUNTRY_UNSUPPORTED';
  }
  const supported = new Set(policy.supportedCountries ?? SUPPORTED_PRODUCTION_COUNTRIES);
  if (!new Set([...supported].map(item => COUNTRY_POLICY_KEY(item))).has(key)) return 'COUNTRY_UNSUPPORTED';
  if (exclusion) return 'COUNTRY_EXCLUDED';

  // The live resolver compares raw lowercased selected/dormant entries, not
  // identity keys: mirror that so an alias entry that never matches a live
  // sweep country cannot silently widen stranded promotion.
  const selectedScope = new Set((policy.selectedCountries || []).map(item => String(item).toLowerCase()));
  const selectionActive = policy.scope === 'SELECTED_COUNTRIES' && selectedScope.size > 0;
  if (selectionActive && !selectedScope.has(country.toLowerCase())) return 'COUNTRY_OUT_OF_SCOPE';
  const dormant = new Set((policy.dormantCountries ?? SUPPORTED_DORMANT_COUNTRIES).map(item => String(item).toLowerCase()));
  // Dormant status gates only unselected sweeping; an explicit persistent
  // selection promotes a dormant supported country into active scope.
  if (dormant.has(country.toLowerCase()) && !(selectionActive && selectedScope.has(country.toLowerCase()))) return 'COUNTRY_DORMANT';

  return null;
}

export interface StrandedEvaluationContext {
  duplicateIndex: ConcreteDuplicateIndex;
  surfaceHistory?: GeneratedSurfaceHistoryRow[];
  batchSurfaces?: string[];
  batchId?: string;
  now?: Date;
  countryPolicy?: StrandedCountryPolicy;
}

function isoOrNow(value: unknown, now: Date): string {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : now.toISOString();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return now.toISOString();
}

/**
 * Pure quality screen for one stranded candidate row. The same gates used by
 * live generation are re-applied, plus duplicate checks against current
 * library/frontier/history and the generated-surface history gate.
 */
export function evaluateStrandedCandidate(
  row: StrandedMemoryRow,
  context: StrandedEvaluationContext,
): StrandedCandidateEvaluation {
  const now = context.now || new Date();
  const reject = (...reasons: string[]): StrandedCandidateEvaluation => ({
    status: 'REJECTED',
    reasons: [...new Set(reasons.map(reason => String(reason || 'UNKNOWN')))],
  });

  const source = String(row.source || '').toUpperCase() as QueryGenerationSource;
  if (!VALID_SOURCES.has(source)) return reject('SOURCE_UNSUPPORTED');
  const mode = String(row.mode || '').toUpperCase() as QueryGenerationMode;
  if (!VALID_MODES.has(mode)) return reject('MODE_UNSUPPORTED');
  const country = canonicalCountry(String(row.country || ''));
  if (!country) return reject('COUNTRY_MISSING');
  const countryRejection = strandedCountryPolicyRejection(country, context.countryPolicy);
  if (countryRejection) return reject(countryRejection);
  const language = String(row.language || '').trim();
  if (!language || language.toLowerCase() === 'und') return reject('LANGUAGE_MISSING');
  const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
    ? row.metadata
    : {};
  const prefix = typeof metadata.prefix === 'string' && metadata.prefix.trim() ? metadata.prefix.trim() : null;
  const isLlm = source === 'LLM';
  let confidence: number;
  let intent: string;
  if (isLlm) {
    const rawConfidence = Number(metadata.confidence);
    if (!Number.isFinite(rawConfidence) || rawConfidence < STRANDED_PROMOTION_MIN_LLM_CONFIDENCE) {
      return reject('LOW_CONFIDENCE');
    }
    confidence = Math.max(0, Math.min(1, rawConfidence));
    intent = typeof metadata.intent === 'string' && metadata.intent.trim() ? metadata.intent.trim() : 'strategy';
  } else {
    confidence = 0.7;
    intent = 'strategy';
  }

  const assessment = assessGeneratedNativeQueryDetailed({
    query: row.normalized_query,
    country,
    language,
    intent,
    confidence,
    source,
    mode,
    provider: row.provider || (isLlm ? null : 'youtube-autocomplete'),
    model: row.model || null,
    batchId: row.batch_key || '',
    persona: null,
    scenario: prefix ? `autocomplete prefix: ${prefix}` : null,
    prefix,
    promptVersion: row.prompt_version || null,
    generatedAt: isoOrNow(row.first_seen_at, now),
  });
  if (!assessment.candidate) {
    return reject(...(assessment.reasons.length ? assessment.reasons : ['ASSESSMENT_FAILED']));
  }
  const candidate = assessment.candidate;

  const duplicate = classifyAgainstDuplicateIndex(context.duplicateIndex, candidate.query, candidate.intent);
  if (duplicate.duplicate) return reject(`DUPLICATE_${duplicate.class || 'SEMANTIC'}`);

  const surfaceGate = assessGeneratedSurface(
    candidate.query,
    context.surfaceHistory || [],
    context.batchSurfaces || [],
  );
  if (surfaceGate.allowed === false) return reject(`SURFACE_${surfaceGate.reason}`);

  const evidenceProvenance: Record<string, unknown> = {
    ...candidate.provenance,
    promotionCohort: STRANDED_PROMOTION_COHORT,
    recoveredFromCandidateMemory: true,
  };
  const proposal = buildFrontierProposal({
    proposalFamily: 'COUNTRY_NATIVE',
    country,
    preserveCountryIdentity: true,
    language: candidate.language,
    concept: candidate.query,
    intent: candidate.intent,
    primaryTermFamily: candidate.query,
    retrievalLane: 'VIDEO',
    sourceFamily: isLlm ? 'llm_native_query' : 'youtube_autocomplete',
    sourceProvenance: isLlm
      ? `llm_native_query:${row.provider || 'unknown'}:${row.model || 'unknown'}:${row.batch_key || 'nocache'}:stranded`
      : `youtube_autocomplete:${prefix || 'prefix'}:${row.batch_key || 'cache'}:stranded`,
    supportingEvidence: {
      nativeTerm: candidate.query,
      nativeEvidenceStatus: isLlm ? 'LLM_GENERATED' : 'AUTOCOMPLETE_OBSERVED',
      sourceProvenanceFamily: isLlm ? 'LLM_NATIVE_QUERY' : 'YOUTUBE_AUTOCOMPLETE',
      provenanceType: isLlm ? 'llm_generated' : 'youtube_autocomplete',
      language: candidate.language,
      market: country,
      ...(prefix ? { autocompletePrefix: prefix } : {}),
      generationProvenance: evidenceProvenance,
      recoveredFromCandidateMemory: true,
      promotionCohort: STRANDED_PROMOTION_COHORT,
      strandedPromotionBatchId: context.batchId || null,
      sourceBatchKey: row.batch_key || null,
      memoryRowId: row.id,
    },
    confidence: isLlm
      ? Math.min(0.85, Math.max(0.45, candidate.confidence))
      : Math.min(0.85, Math.max(0.5, candidate.confidence)),
    ttlDays: 14,
    noveltyRationale: `Quality-screened recovery of a stranded ${source.toLowerCase()} candidate from query_candidate_memory for ${country} (${candidate.language}).`,
  });

  return { status: 'ELIGIBLE', reasons: [], proposal, candidate };
}

export interface StrandedPromotionResult {
  enabled: boolean;
  dryRun: boolean;
  batchId: string;
  cutoff: string;
  scanned: number;
  eligible: number;
  selected: number;
  promoted: number;
  rejected: number;
  rejectedReasons: Record<string, number>;
  totalPromoted: number;
  totalLimit: number;
  done: boolean;
}

function clampTotalLimit(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return STRANDED_PROMOTION_DEFAULT_TOTAL_LIMIT;
  return Math.min(STRANDED_PROMOTION_MAX_TOTAL_LIMIT, Math.max(1, Math.trunc(parsed)));
}

function resolveCutoff(raw: string, now: Date): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function bumpReason(target: Record<string, number>, reasons: string[]): void {
  for (const reason of reasons.length ? reasons : ['UNKNOWN']) {
    target[reason] = (target[reason] || 0) + 1;
  }
}

/**
 * Loads a bounded duplicate corpus per country. Each source is independently
 * ranked and capped so a large library or candidate-memory backlog cannot make
 * one promotion pass unbounded. Pending PROPOSED memory rows are deliberately
 * excluded: including them would let two equivalent pending candidates reject
 * each other before either produced a proposal. Only committed library/
 * frontier/admitted/rejected/duplicate history and accepted representatives
 * from the current batch block a candidate.
 */
export async function loadDuplicateHistory(
  db: Queryable,
  countries: Set<string>,
  options: { excludeMemoryIds?: readonly number[] } = {},
): Promise<Map<string, ConcreteDuplicateIndex>> {
  const countryList = [...countries];
  const excludeMemoryIds = [...new Set((options.excludeMemoryIds || []).map(Number).filter(Number.isFinite))];
  const limits = STRANDED_DUPLICATE_HISTORY_LIMITS;
  // Run these on the same connection sequentially: apply executes on a
  // single transaction client, and concurrent client.query() calls are
  // invalid (and warned on) in node-postgres.
  const library = await db.query(
    `SELECT country, query, intent FROM (
       SELECT country, query, intent,
              row_number() OVER (
                PARTITION BY LOWER(country)
                ORDER BY last_executed DESC NULLS LAST, id DESC
              ) AS bucket_rank
       FROM query_library
       WHERE $1::text[] = '{}'::text[] OR LOWER(country) = ANY($1::text[])
     ) ranked
     WHERE bucket_rank <= $2`,
    [countryList, limits.library],
  );
  const frontier = await db.query(
    `SELECT country, COALESCE(supporting_evidence->>'nativeTerm', concept) AS query,
            target_dimensions->>'queryIntent' AS intent
     FROM (
       SELECT country, concept, supporting_evidence, target_dimensions,
              row_number() OVER (
                PARTITION BY LOWER(country)
                ORDER BY created_at DESC NULLS LAST, proposal_id DESC
              ) AS bucket_rank
       FROM frontier_discovery_proposals
       WHERE proposal_family='COUNTRY_NATIVE'
         AND ($1::text[] = '{}'::text[] OR LOWER(country) = ANY($1::text[]))
     ) ranked
     WHERE bucket_rank <= $2`,
    [countryList, limits.frontier],
  );
  const memory = await db.query(
    `SELECT country, normalized_query AS query, metadata->>'intent' AS intent
     FROM (
       SELECT country, normalized_query, metadata, status,
              row_number() OVER (
                PARTITION BY LOWER(country)
                ORDER BY last_seen_at DESC NULLS LAST, id DESC
              ) AS bucket_rank
       FROM query_candidate_memory
       WHERE status IN ('ADMITTED','REJECTED','DUPLICATE')
         AND NOT (id = ANY($2::bigint[]))
         AND ($1::text[] = '{}'::text[] OR LOWER(country) = ANY($1::text[]))
     ) ranked
     WHERE bucket_rank <= $3`,
    [countryList, excludeMemoryIds, limits.memory],
  );
  const grouped = new Map<string, Array<{ query: string; intent?: string | null }>>();
  const add = (countryValue: unknown, query: unknown, intent: unknown) => {
    const key = canonicalCountry(String(countryValue || '')).toLocaleLowerCase('en');
    if (!key || (countries.size && !countries.has(key))) return;
    if (typeof query !== 'string' || !query.trim()) return;
    const list = grouped.get(key) || [];
    list.push({ query, intent: typeof intent === 'string' && intent.trim() ? intent : null });
    grouped.set(key, list);
  };
  for (const row of library.rows) add(row.country, row.query, row.intent);
  for (const row of frontier.rows) add(row.country, row.query, row.intent);
  for (const row of memory.rows) add(row.country, row.query, row.intent);
  const indexes = new Map<string, ConcreteDuplicateIndex>();
  for (const country of countries) {
    indexes.set(country, buildDuplicateIndex(grouped.get(country) || []));
  }
  return indexes;
}

async function loadSurfaceHistoryByCountry(
  db: Queryable,
  countries: Set<string>,
): Promise<Map<string, GeneratedSurfaceHistoryRow[]>> {
  const result = await db.query(
    `SELECT LOWER(ql.country) AS country_key, ql.id AS query_id, ql.query,
            COALESCE(ql.primary_term,'') AS primary_term, ql.times_executed,
            COALESCE(SUM(qr.distinct_results),0)::int AS distinct_results,
            COALESCE(SUM(qr.new_channels),0)::int AS new_channels
       FROM query_library ql
       LEFT JOIN query_runs qr ON qr.query_id=ql.id AND qr.status='COMPLETED'
      WHERE $1::text[] = '{}'::text[] OR LOWER(ql.country) = ANY($1::text[])
      GROUP BY ql.id, ql.country, ql.query, ql.primary_term, ql.times_executed`,
    [[...countries]],
  );
  const byCountry = new Map<string, GeneratedSurfaceHistoryRow[]>();
  for (const row of result.rows) {
    const key = String(row.country_key || '');
    const list = byCountry.get(key) || [];
    list.push({
      queryId: Number(row.query_id),
      query: String(row.query || ''),
      primaryTerm: String(row.primary_term || ''),
      timesExecuted: Number(row.times_executed || 0),
      distinctResults: Number(row.distinct_results || 0),
      newChannels: Number(row.new_channels || 0),
    });
    byCountry.set(key, list);
  }
  return byCountry;
}

function parseStrandedCountryPolicySetting(scopeRaw: unknown, selectedRaw: unknown): StrandedCountryPolicy {
  // Fail closed exactly like getDiscoveryScope: a malformed persisted mode or
  // selection throws rather than collapsing to GLOBAL/empty and widening the
  // set of countries eligible for promotion.
  const scope = String(scopeRaw);
  if (scope !== 'GLOBAL' && scope !== 'SELECTED_COUNTRIES') {
    throw new Error('STRANDED_PROMOTION_SCOPE_MALFORMED');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(selectedRaw));
  } catch {
    throw new Error('STRANDED_PROMOTION_SELECTION_MALFORMED');
  }
  if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) {
    throw new Error('STRANDED_PROMOTION_SELECTION_MALFORMED');
  }
  return { scope, selectedCountries: parsed as string[] };
}

/** Loads the live country policy through the caller's runner (no global getDb). */
export async function loadStrandedCountryPolicy(db: Queryable): Promise<StrandedCountryPolicy> {
  // Sequential on one runner/connection (apply runs on a transaction client).
  const vocabularies = await db.query('SELECT country FROM country_vocabularies ORDER BY country');
  const exclusions = await db.query('SELECT country_name, reason FROM excluded_countries ORDER BY country_name');
  const settings = await db.query(
    'SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ($1,$2)',
    ['query_intelligence_discovery_scope', 'query_intelligence_selected_countries'],
  );
  const byKey = new Map<string, unknown>(settings.rows.map((row: { setting_key: string; setting_value: unknown }) => [row.setting_key, row.setting_value]));
  const policy = parseStrandedCountryPolicySetting(
    byKey.has('query_intelligence_discovery_scope') ? byKey.get('query_intelligence_discovery_scope') : 'GLOBAL',
    byKey.has('query_intelligence_selected_countries') ? byKey.get('query_intelligence_selected_countries') : '[]',
  );
  return {
    ...policy,
    vocabCountries: vocabularies.rows.map((row: { country?: unknown }) => String(row.country || '')).filter(Boolean),
    excludedCountries: exclusions.rows.map((row: { country_name: unknown; reason?: unknown }) => ({
      country_name: String(row.country_name || ''),
      reason: row.reason === undefined || row.reason === null ? '' : String(row.reason),
    })),
  };
}

let strandedPromotionInFlight = false;

export interface StrandedPromotionOptions {
  dryRun?: boolean;
  auditAll?: boolean;
  scanLimit?: number;
  totalLimit?: number;
  now?: Date;
  db?: Queryable;
  /**
   * Explicit operator approval. The CLI `--apply` path sets this; the
   * autonomous background caller never does. Without either this flag or the
   * persisted `stranded_candidate_promotion_enabled=true` setting, an apply
   * invocation is a no-op.
   */
  approved?: boolean;
  /** Test/embedding seam; production loads the live policy through `db`. */
  countryPolicy?: StrandedCountryPolicy;
}

function inFlightResult(): StrandedPromotionResult {
  return {
    enabled: true,
    dryRun: false,
    batchId: '',
    cutoff: '',
    scanned: 0,
    eligible: 0,
    selected: 0,
    promoted: 0,
    rejected: 0,
    rejectedReasons: {},
    totalPromoted: 0,
    totalLimit: STRANDED_PROMOTION_DEFAULT_TOTAL_LIMIT,
    done: false,
  };
}

/**
 * Bounded background promotion of stranded PROPOSED candidates. The first
 * invocation snapshots a cutoff timestamp so newly generated candidates stay
 * in the normal live pipeline; only the pre-cutoff stranded pool is screened.
 *
 * Apply runs are serialized across processes by a transaction-scoped advisory
 * lock on one dedicated connection, and every read/write of the cohort uses
 * that same runner. The cap counter is incremented atomically in SQL.
 */
export async function promoteStrandedProposedCandidates(
  options: StrandedPromotionOptions = {},
): Promise<StrandedPromotionResult> {
  // `--audit-all` is advertised as read-only; force dry-run even if a caller
  // forgets to set it explicitly.
  const dryRun = options.dryRun === true || options.auditAll === true;
  if (!dryRun && strandedPromotionInFlight) return inFlightResult();
  if (!dryRun) strandedPromotionInFlight = true;
  try {
    const baseDb = options.db || await getDb();
    if (dryRun) {
      return await runStrandedPromotion({ ...options, dryRun: true }, baseDb);
    }

    // The operator write pool exposes connect(); an already-open transaction
    // client does not (pooled clients expose release()). Supporting both lets
    // tests and embedded callers reuse a runner without opening a nested pool
    // connection. Transaction control belongs to the caller when they supply
    // an already-open transaction client: issuing BEGIN/COMMIT/ROLLBACK here
    // would commit or roll back their outer transaction (nested BEGIN is a
    // no-op in PostgreSQL).
    const connect = (baseDb as Queryable & { connect?: () => Promise<TransactionRunner> }).connect;
    const canCheckout = typeof connect === 'function' && typeof (baseDb as TransactionRunner).release !== 'function';
    const runner: TransactionRunner = canCheckout
      ? await connect!.call(baseDb)
      : baseDb as TransactionRunner;
    const ownsTransaction = canCheckout;
    try {
      if (ownsTransaction) await runner.query('BEGIN');
      // Inside the caller-owned transaction client this lock is released when
      // the caller commits or rolls back; on our own transaction we commit or
      // roll back below.
      await runner.query('SELECT pg_advisory_xact_lock(hashtext($1))', [STRANDED_PROMOTION_ADVISORY_LOCK]);
      const result = await runStrandedPromotion({ ...options, dryRun: false, auditAll: false }, runner);
      if (ownsTransaction) await runner.query('COMMIT');
      return result;
    } catch (error) {
      if (ownsTransaction) await runner.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      if (ownsTransaction) runner.release?.();
    }
  } finally {
    if (!dryRun) strandedPromotionInFlight = false;
  }
}

async function runStrandedPromotion(
  options: StrandedPromotionOptions,
  db: Queryable,
): Promise<StrandedPromotionResult> {
  const now = options.now || new Date();
  const dryRun = options.dryRun === true;
  const enabled = dryRun
    || options.approved === true
    || String(await readSetting(db, STRANDED_PROMOTION_ENABLED_SETTING, 'false')).trim().toLowerCase() === 'true';
  const batchId = randomUUID();
  const empty: StrandedPromotionResult = {
    enabled,
    dryRun,
    batchId,
    cutoff: '',
    scanned: 0,
    eligible: 0,
    selected: 0,
    promoted: 0,
    rejected: 0,
    rejectedReasons: {},
    totalPromoted: 0,
    totalLimit: STRANDED_PROMOTION_DEFAULT_TOTAL_LIMIT,
    done: false,
  };
  if (!enabled) return empty;

  const existingCutoff = resolveCutoff(await readSetting(db, STRANDED_PROMOTION_CUTOFF_SETTING, ''), now);
  let cutoff = existingCutoff;
  if (!cutoff) {
    cutoff = now.toISOString();
    if (!dryRun) await writeSetting(db, STRANDED_PROMOTION_CUTOFF_SETTING, cutoff);
  }
  empty.cutoff = cutoff;

  const totalLimit = clampTotalLimit(options.totalLimit ?? await readSetting(
    db,
    STRANDED_PROMOTION_TOTAL_LIMIT_SETTING,
    String(STRANDED_PROMOTION_DEFAULT_TOTAL_LIMIT),
  ));
  // Use the same canonical digits-only rule as the atomic increment below:
  // a noncanonical stored value (for example '650.0' or ' 650 ') must not read
  // as one total while the increment treats it as zero.
  const rawTotal = await readSetting(db, STRANDED_PROMOTION_TOTAL_SETTING, '0');
  const storedTotal = /^[0-9]+$/.test(rawTotal) ? Number(rawTotal) : 0;
  const totalPromoted = Number.isFinite(storedTotal) ? storedTotal : 0;
  const remaining = options.auditAll ? Number.MAX_SAFE_INTEGER : Math.max(0, totalLimit - totalPromoted);
  if (!options.auditAll && remaining === 0) {
    return { ...empty, cutoff, totalPromoted, totalLimit, done: true };
  }

  const rawScanLimit = Number(options.scanLimit ?? await readSetting(
    db,
    STRANDED_PROMOTION_SCAN_BATCH_SETTING,
    String(STRANDED_PROMOTION_DEFAULT_SCAN_BATCH),
  ));
  const scanLimit = options.auditAll
    ? 100_000
    : Math.min(2000, Math.max(1, Number.isFinite(rawScanLimit) && rawScanLimit > 0 ? Math.trunc(rawScanLimit) : STRANDED_PROMOTION_DEFAULT_SCAN_BATCH));

  const rowsResult = await db.query(
    `WITH ranked AS (
       SELECT m.id, m.country, m.language, m.source, m.mode, m.normalized_query,
              m.metadata, m.batch_key, m.first_seen_at, m.last_seen_at,
              b.provider, b.model, b.prompt_version,
              row_number() OVER (
                PARTITION BY LOWER(m.country), m.source
                ORDER BY COALESCE(
                           CASE WHEN jsonb_typeof(m.metadata->'confidence') = 'number'
                                THEN (m.metadata->>'confidence')::numeric
                           END,
                           0.7
                         ) DESC,
                         m.last_seen_at DESC NULLS LAST, m.id ASC
              ) AS bucket_rank
       FROM query_candidate_memory m
       LEFT JOIN query_generation_batches b ON b.batch_key = m.batch_key
       WHERE m.status='PROPOSED'
         AND m.source IN ('LLM','AUTOCOMPLETE')
         AND m.first_seen_at < $1::timestamptz
         AND NOT (COALESCE(m.metadata, '{}'::jsonb) ? 'strandedPromotion')
         AND NOT (COALESCE(m.metadata, '{}'::jsonb) ? 'strandedScreenRejected')
     )
     SELECT * FROM ranked
     ORDER BY bucket_rank ASC, LOWER(country) ASC, source ASC, id ASC
     LIMIT $2`,
    [cutoff, scanLimit],
  );
  const rows: StrandedMemoryRow[] = rowsResult.rows.map((row: any) => ({
    id: Number(row.id),
    country: String(row.country || ''),
    language: String(row.language || ''),
    // Preserve identity columns exactly as stored: the rejection UPDATE compares
    // these against the scanned row with IS NOT DISTINCT FROM, so coercing a
    // null or empty value to a default would make the guard miss forever.
    source: row.source === null || row.source === undefined ? null : String(row.source),
    mode: row.mode === null || row.mode === undefined ? null : String(row.mode),
    normalized_query: String(row.normalized_query || ''),
    metadata: row.metadata === null || row.metadata === undefined ? null : row.metadata,
    batch_key: row.batch_key === null || row.batch_key === undefined ? null : String(row.batch_key),
    provider: row.provider ? String(row.provider) : null,
    model: row.model ? String(row.model) : null,
    prompt_version: row.prompt_version ? String(row.prompt_version) : null,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
  }));

  const countries = new Set<string>();
  for (const row of rows) {
    const canonical = canonicalCountry(row.country);
    if (canonical) countries.add(canonical.toLocaleLowerCase('en'));
  }
  const duplicateIndexes = rows.length
    ? await loadDuplicateHistory(db, countries, { excludeMemoryIds: rows.map(row => row.id) })
    : new Map<string, ConcreteDuplicateIndex>();
  const surfaceHistory = rows.length
    ? await loadSurfaceHistoryByCountry(db, countries)
    : new Map<string, GeneratedSurfaceHistoryRow[]>();
  const countryPolicy = options.countryPolicy || (rows.length ? await loadStrandedCountryPolicy(db) : undefined);
  const batchSurfaces = new Map<string, string[]>();

  const rejectedRows: Array<{ row: StrandedMemoryRow; reasons: string[] }> = [];
  const selectedRows: Array<{ row: StrandedMemoryRow; proposal: DiscoveryFrontierProposal }> = [];
  const result: StrandedPromotionResult = {
    ...empty,
    cutoff,
    totalPromoted,
    totalLimit,
    done: false,
  };

  for (const row of rows) {
    if (!options.auditAll && selectedRows.length >= remaining) break;
    const countryKey = canonicalCountry(row.country).toLocaleLowerCase('en');
    const duplicateIndex = duplicateIndexes.get(countryKey) || buildDuplicateIndex([]);
    const countryBatchSurfaces = batchSurfaces.get(countryKey) || [];
    const evaluation = evaluateStrandedCandidate(row, {
      duplicateIndex,
      surfaceHistory: surfaceHistory.get(countryKey) || [],
      batchSurfaces: countryBatchSurfaces,
      batchId,
      now,
      countryPolicy,
    });
    result.scanned += 1;
    if (evaluation.status === 'REJECTED') {
      result.rejected += 1;
      bumpReason(result.rejectedReasons, evaluation.reasons);
      rejectedRows.push({ row, reasons: evaluation.reasons });
      continue;
    }
    result.eligible += 1;
    if (!evaluation.proposal) continue;
    addToDuplicateIndex(duplicateIndex, evaluation.proposal.concept, String(evaluation.proposal.targetDimensions.queryIntent || 'strategy'));
    countryBatchSurfaces.push(evaluation.proposal.concept);
    batchSurfaces.set(countryKey, countryBatchSurfaces);
    if (options.auditAll) continue;
    selectedRows.push({ row, proposal: evaluation.proposal });
  }
  result.selected = selectedRows.length;

  if (dryRun) {
    result.totalPromoted = totalPromoted;
    result.done = totalPromoted >= totalLimit;
    return result;
  }

  const markRejected = async () => {
    if (!rejectedRows.length) return;
    await db.query(
      `UPDATE query_candidate_memory m
       SET metadata = COALESCE(m.metadata, '{}'::jsonb) || jsonb_build_object('strandedScreenRejected', jsonb_build_object(
         'cohort', $1::text,
         'batchId', $2::text,
         'at', $3::timestamptz,
         'reasons', v.reasons
       ))
       FROM jsonb_to_recordset($4::jsonb) AS v(
         id bigint, reasons jsonb, source text, mode text, batch_key text, metadata jsonb
       )
       WHERE m.id = v.id
         AND m.status = 'PROPOSED'
         AND m.source IS NOT DISTINCT FROM v.source
         AND m.mode IS NOT DISTINCT FROM v.mode
         AND m.batch_key IS NOT DISTINCT FROM v.batch_key
         AND m.metadata IS NOT DISTINCT FROM v.metadata
         AND NOT (COALESCE(m.metadata, '{}'::jsonb) ? 'strandedPromotion')
         AND NOT (COALESCE(m.metadata, '{}'::jsonb) ? 'strandedScreenRejected')`,
      [
        STRANDED_PROMOTION_COHORT,
        batchId,
        now.toISOString(),
        JSON.stringify(rejectedRows.map(item => ({
          id: String(item.row.id),
          reasons: item.reasons,
          source: item.row.source,
          mode: item.row.mode,
          batch_key: item.row.batch_key,
          metadata: item.row.metadata,
        }))),
      ],
    );
  };

  const countSkipped = (item: { row: StrandedMemoryRow }) => {
    rejectedRows.push({ row: item.row, reasons: ['DUPLICATE_PREEXISTING_PROPOSAL'] });
    result.rejected += 1;
    // A skipped row is no longer an eligible promotion candidate; keep the
    // invariant scanned = rejected + eligible so summaries cannot overstate
    // the recoverable cohort.
    result.eligible = Math.max(0, result.eligible - 1);
    bumpReason(result.rejectedReasons, ['DUPLICATE_PREEXISTING_PROPOSAL']);
  };

  if (!selectedRows.length) {
    await markRejected();
    const summary = {
      batchId,
      cutoff,
      scanned: result.scanned,
      eligible: result.eligible,
      selected: 0,
      promoted: 0,
      rejected: result.rejected,
      rejectedReasons: result.rejectedReasons,
      totalPromoted,
      totalLimit,
      done: totalPromoted >= totalLimit,
      completedAt: now.toISOString(),
    };
    await writeSetting(db, STRANDED_PROMOTION_LAST_RUN_SETTING, JSON.stringify(summary));
    result.totalPromoted = totalPromoted;
    result.done = summary.done;
    return result;
  }

  // Skip proposals whose deterministic dedup key already exists (for example
  // a surface promoted by an earlier failed pass) and reject those rows
  // rather than counting them as newly promoted.
  const selectedDedup = new Map(selectedRows.map(item => [item.proposal.dedupKey, item]));
  const existing = await db.query(
    `SELECT dedup_key FROM frontier_discovery_proposals WHERE dedup_key = ANY($1::text[])`,
    [[...selectedDedup.keys()]],
  );
  const existingKeys = new Set(existing.rows.map((row: any) => String(row.dedup_key)));
  const toPersist: Array<{ row: StrandedMemoryRow; proposal: DiscoveryFrontierProposal }> = [];
  for (const item of selectedRows) {
    if (existingKeys.has(item.proposal.dedupKey)) countSkipped(item);
    else toPersist.push(item);
  }
  result.selected = toPersist.length;

  let promoted = 0;
  const promotedAt = now.toISOString();
  for (let index = 0; index < toPersist.length; index += 100) {
    const chunk = toPersist.slice(index, index + 100);
    await persistFrontierProposals(chunk.map(item => item.proposal), db, {
      skipExisting: true,
      existingTransactionClient: true,
    });
    // Determine exactly which proposals in this chunk now carry our cohort
    // marker: ON CONFLICT DO NOTHING can skip an existing row, and only rows
    // that were actually inserted should be marked as promoted in memory.
    const confirmed = await db.query(
      `SELECT dedup_key FROM frontier_discovery_proposals
       WHERE dedup_key = ANY($1::text[])
         AND supporting_evidence->>'promotionCohort' = $2
         AND supporting_evidence->>'strandedPromotionBatchId' = $3`,
      [chunk.map(item => item.proposal.dedupKey), STRANDED_PROMOTION_COHORT, batchId],
    );
    const confirmedKeys = new Set(confirmed.rows.map((row: any) => String(row.dedup_key)));
    const promotedRows = chunk.filter(item => confirmedKeys.has(item.proposal.dedupKey));
    const skippedRows = chunk.filter(item => !confirmedKeys.has(item.proposal.dedupKey));
    for (const skipped of skippedRows) countSkipped(skipped);
    if (promotedRows.length) {
      await db.query(
        `UPDATE query_candidate_memory m
         SET metadata = m.metadata || jsonb_build_object(
           'frontierPersistedAt', $3::timestamptz,
           'strandedPromotion', jsonb_build_object(
             'cohort', $1::text,
             'batchId', $2::text,
             'promotedAt', $3::timestamptz,
             'dedupKey', v.dedup_key
           )
         )
         FROM jsonb_to_recordset($4::jsonb) AS v(id bigint, dedup_key text)
         WHERE m.id = v.id`,
        [
          STRANDED_PROMOTION_COHORT,
          batchId,
          promotedAt,
          JSON.stringify(promotedRows.map(item => ({
            id: String(item.row.id),
            dedup_key: item.proposal.dedupKey,
          }))),
        ],
      );
    }
    promoted += promotedRows.length;
  }
  result.selected = promoted;

  await markRejected();
  let nextTotal = totalPromoted + promoted;
  if (promoted > 0) {
    // Atomic increment under the cohort lock. The regex guard keeps a
    // manually-corrupted setting from aborting the whole transaction.
    const totalResult = await db.query(
      `INSERT INTO app_settings(setting_key,setting_value) VALUES($1,$2::text)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value = (
         (CASE WHEN app_settings.setting_value ~ '^[0-9]+$'
               THEN app_settings.setting_value::bigint ELSE 0 END)
         + EXCLUDED.setting_value::bigint
       )::text
       RETURNING setting_value`,
      [STRANDED_PROMOTION_TOTAL_SETTING, String(promoted)],
    );
    const parsed = Number(totalResult.rows[0]?.setting_value);
    if (Number.isFinite(parsed)) nextTotal = Math.max(0, Math.trunc(parsed));
  }
  const summary = {
    batchId,
    cutoff,
    scanned: result.scanned,
    eligible: result.eligible,
    selected: result.selected,
    promoted,
    rejected: result.rejected,
    rejectedReasons: result.rejectedReasons,
    totalPromoted: nextTotal,
    totalLimit,
    done: nextTotal >= totalLimit,
    completedAt: now.toISOString(),
  };
  await writeSetting(db, STRANDED_PROMOTION_LAST_RUN_SETTING, JSON.stringify(summary));
  result.promoted = promoted;
  result.totalPromoted = nextTotal;
  result.done = nextTotal >= totalLimit;
  return result;
}
