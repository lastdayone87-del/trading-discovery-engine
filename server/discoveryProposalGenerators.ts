import { createHash } from 'node:crypto';
import { getAppSetting, getCountryVocabularies, getDb, getQueriesByCountry, setAppSetting } from './db';
import { buildDiscoveryNeighborhood, createNeighborhoodChecksum, type DiscoveryNeighborhoodDimensions } from './discoveryNeighborhood';
import { canonicalCountry, countryIsoAlias } from './countryInference';
import { assessGeneratedSurface, loadGeneratedSurfaceHistory } from './generatedQuerySurface';
import { computeEvidenceChecksum } from './countryNativeIntelligence';
import { QUALITY_CREATOR_SCORE_THRESHOLD } from './queryPerformance';
import { assertCountryAllowed } from './countryExclusion';
import { countryDiscoveryLanguagesByWeight, countryDiscoveryRegionCode } from './countryDiscoveryProfile';
import { generateNativeQueriesWithLlm, NATIVE_QUERY_BATCH_SIZE, type NativeQueryCandidate } from './nativeQueryGeneration';
import { generateAutocompleteQueries, getCachedAutocompleteSuggestions } from './youtubeAutocomplete';
import { getCandidateMemory, markQueryCandidatesFrontierPersisted, type CandidateMemoryRow } from './queryGenerationMemory';
import { dedupeCandidateBatch, type CandidateHistoryItem } from './queryDuplicateGuard';
import { normalizeRotationCursor } from './rotationCursor';
import { queryGenerationIntervalDue, resolveQueryGenerationIntervalMs } from './queryGenerationPacing';
import { configuredGeminiRoutes } from './evidenceEngine/providers/GeminiSemanticProvider';

export const NATIVE_QUERY_GENERATION_INTERVAL_SETTING = 'native_query_generation_interval_minutes';

export type ProposalFamily =
  | 'LEARNED'
  | 'CREATOR_DERIVED'
  | 'CREATOR_NEIGHBORHOOD'
  | 'PLAYLIST_TOPIC'
  | 'COUNTRY_NATIVE'
  | 'EXTERNAL_OSINT'
  | 'COVERAGE_GAP'
  | 'TEMPORAL';

export type ProposalTrialStatus = 'PENDING' | 'TRIED' | 'EXPIRED' | 'DISABLED';

export interface DiscoveryFrontierProposal {
  proposalId?: string;
  dedupKey: string;
  proposalFamily: ProposalFamily;
  country: string;
  language: string | null;
  concept: string;
  targetNeighborhoodKey: string | null;
  targetDimensions: DiscoveryNeighborhoodDimensions;
  sourceProvenance: string;
  supportingEvidence: Record<string, unknown>;
  confidence: number;
  noveltyRationale: string;
  trialStatus: ProposalTrialStatus;
  expiresAt: string | null;
  createdAt?: string;
}

export interface ProposalGenerationConfig {
  globalCap?: number;
  perFamilyCap?: number;
  defaultTtlDays?: number;
}

/**
 * Creates a deterministic deduplication key for a frontier proposal hypothesis.
 */
export function createProposalDedupKey(
  proposalFamily: ProposalFamily,
  country: string,
  concept: string,
  targetNeighborhoodKey?: string | null,
  dedupDiscriminator?: string | null
): string {
  const normFamily = proposalFamily.toUpperCase().trim();
  const normCountry = country.toUpperCase().trim();
  const normConcept = concept.normalize('NFKC').trim().toLowerCase();
  const normNeighborhood = (targetNeighborhoodKey || 'none').trim().toLowerCase();
  const base = `${normFamily}|${normCountry}|${normConcept}|${normNeighborhood}`;
  const discriminator = (dedupDiscriminator || '').normalize('NFKC').trim().toLowerCase();
  // Preserve every pre-existing key exactly when no discriminator is supplied.
  const raw = discriminator ? `${base}|${discriminator}` : base;
  return createHash('sha256').update(raw).digest('hex');
}

export function countryNativeEvidenceChecksum(evidence: Record<string, unknown>): string {
  const { evidenceChecksum: _previousChecksum, evidenceVersion: _previousVersion, ...mutableEvidence } = evidence;
  return computeEvidenceChecksum(mutableEvidence);
}

export function countryNativeEvidenceVersion(evidence: Record<string, unknown>, checksum: string): string {
  const observedAt = typeof evidence.lastObservedAt === 'string' && !Number.isNaN(Date.parse(evidence.lastObservedAt))
    ? new Date(evidence.lastObservedAt).toISOString()
    : '1970-01-01T00:00:00.000Z';
  const revision = String(evidence.evidenceRevision || '0').padStart(20, '0');
  return `${observedAt}|${revision}|${checksum}`;
}

export function effectiveProjectionProposalEvidence(row: {
  native_evidence_status: string;
  source_provenance_family: string;
  source_provenance_families?: string[];
  bootstrap_seed_count?: number | string;
  quality_creator_count?: number | string;
  native_quality_creator_count?: number | string;
  structured_entity_matched?: boolean;
}): { nativeEvidenceStatus: string; sourceProvenanceFamily: string; nativeGateSatisfied: boolean } {
  const nativeGateSatisfied = row.native_evidence_status === 'NATIVE_OBSERVED' &&
    (Number(row.native_quality_creator_count) >= 2 || Boolean(row.structured_entity_matched));
  const families = row.source_provenance_families || [];
  return {
    nativeGateSatisfied,
    nativeEvidenceStatus: nativeGateSatisfied ? row.native_evidence_status
      : Number(row.bootstrap_seed_count) > 0 ? 'BOOTSTRAP_SEED' : row.native_evidence_status,
    sourceProvenanceFamily: nativeGateSatisfied ? row.source_provenance_family
      : families.includes('COUNTRY_VOCABULARY') ? 'COUNTRY_VOCABULARY'
        : Number(row.bootstrap_seed_count) > 0 ? 'STATIC_BOOTSTRAP' : row.source_provenance_family
  };
}

/**
 * Constructs a candidate proposal object with deterministic dedup key and neighborhood.
 */
export function buildFrontierProposal(params: {
  proposalFamily: ProposalFamily;
  country: string;
  language?: string | null;
  concept: string;
  intent?: string;
  primaryTermFamily?: string;
  retrievalLane?: string;
  searchOrdering?: string;
  instrumentOrTheme?: string | null;
  sourceFamily?: string;
  sourceProvenance: string;
  supportingEvidence?: Record<string, unknown>;
  confidence?: number;
  noveltyRationale: string;
  ttlDays?: number;
  expiresAt?: string;
  preserveCountryIdentity?: boolean;
  /**
   * Optional stable discriminator for time-bounded proposal families. It is
   * intentionally ignored outside CREATOR_DERIVED so existing keys remain
   * byte-for-byte stable.
   */
  dedupDiscriminator?: string;
}): DiscoveryFrontierProposal {
  const dimensions: DiscoveryNeighborhoodDimensions = {
    country: params.country,
    language: params.language || null,
    queryIntent: params.intent || 'GENERAL',
    primaryTermFamily: params.primaryTermFamily || params.concept,
    retrievalLane: params.retrievalLane || (params.proposalFamily === 'COUNTRY_NATIVE' || params.proposalFamily === 'EXTERNAL_OSINT' ? 'VIDEO' : 'ORGANIC'),
    searchOrdering: params.searchOrdering || 'RELEVANCE',
    instrumentOrTheme: params.instrumentOrTheme || null,
    sourceFamily: params.sourceFamily || (params.proposalFamily === 'COUNTRY_NATIVE' || params.proposalFamily === 'EXTERNAL_OSINT' ? 'automated_query' : 'frontier_proposal')
  };

  const neighborhood = buildDiscoveryNeighborhood(dimensions);
  const dedupKey = createProposalDedupKey(
    params.proposalFamily,
    params.country,
    params.concept,
    neighborhood.neighborhoodKey,
    params.proposalFamily === 'CREATOR_DERIVED' ? params.dedupDiscriminator : undefined
  );

  const ttl = params.ttlDays ?? 14;
  const requestedExpiry = params.expiresAt ? Date.parse(params.expiresAt) : NaN;
  const expiresAt = Number.isFinite(requestedExpiry)
    ? new Date(requestedExpiry).toISOString()
    : new Date(Date.now() + ttl * 86_400_000).toISOString();

  const supportingEvidence = params.supportingEvidence || {};
  const checksummedEvidenceFamilies: ProposalFamily[] = ['COUNTRY_NATIVE', 'CREATOR_DERIVED'];
  const evidenceChecksum = countryNativeEvidenceChecksum(supportingEvidence);
  const versionedEvidence = checksummedEvidenceFamilies.includes(params.proposalFamily)
    ? { ...supportingEvidence, evidenceChecksum, evidenceVersion: countryNativeEvidenceVersion(supportingEvidence, evidenceChecksum) }
    : supportingEvidence;
  return {
    dedupKey,
    proposalFamily: params.proposalFamily,
    country: params.preserveCountryIdentity ? canonicalCountry(params.country) : params.country.toUpperCase().trim(),
    language: params.language ? params.language.trim() : null,
    concept: params.concept.trim(),
    targetNeighborhoodKey: neighborhood.neighborhoodKey,
    targetDimensions: neighborhood.dimensions,
    sourceProvenance: params.sourceProvenance,
    supportingEvidence: versionedEvidence,
    confidence: Math.max(0.0, Math.min(1.0, params.confidence ?? 0.5)),
    noveltyRationale: params.noveltyRationale,
    trialStatus: 'PENDING',
    expiresAt
  };
}

// 1. LEARNED / PROVEN Generator
export async function generateLearnedProposals(country: string, limit = 10): Promise<DiscoveryFrontierProposal[]> {
  const db = await getDb();
  const res = await db.query(
    `SELECT q.query, q.intent, q.primary_term, q.country
     FROM query_library q
     WHERE UPPER(q.country) = $1 AND q.status = 'ACTIVE'
     ORDER BY q.performance_score DESC, q.updated_at DESC
     LIMIT $2`,
    [country.toUpperCase(), limit]
  );

  return res.rows.map(row =>
    buildFrontierProposal({
      proposalFamily: 'LEARNED',
      country: row.country,
      concept: row.primary_term || row.query,
      intent: row.intent || 'GENERAL',
      sourceProvenance: `query_library:active_query:${row.query}`,
      supportingEvidence: { historicalPerformance: 'PROVEN' },
      confidence: 0.85,
      noveltyRationale: 'Exploitation baseline from historically high-performing terminology.'
    })
  );
}

// 2. CREATOR_DERIVED Generator
const CREATOR_DERIVED_TERM_PATTERN = /\b(dax|nasdaq|s&p(?: 500)?|ftse(?: 100)?|nikkei(?: 225)?|bitcoin|btc|ethereum|eth|gold|silver|oil|crude|copper|eurusd|gbpusd|usdjpy|euro stoxx|bund|gilt|price action|technical analysis)\b/i;
const CREATOR_DERIVED_GENERIC_TERMS = new Set([
  'channel', 'official', 'youtube', 'video', 'videos', 'welcome', 'general', 'general trading',
  'trader', 'traders', 'trading', 'finance', 'financial', 'futures', 'future', 'options',
  'option', 'stocks', 'stock', 'stock market', 'forex', 'fx', 'crypto', 'cryptocurrency',
  'commodities', 'commodity', 'indices', 'index', 'investing', 'investment', 'market',
  'markets', 'market analysis', 'day trading', 'swing trading', 'scalping'
]);

function cleanCreatorDerivedTerm(value: unknown): string {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ');
}

function creatorDerivedWordCount(term: string): number {
  return term ? term.split(/\s+/).length : 0;
}

/** Pure term selection used by both the generator and its unit tests. */
export function extractCreatorDerivedConcept(row: {
  channel_name?: string | null;
  trading_category?: string | null;
  vocabulary_terms?: string[] | null;
}): { term: string; method: 'VOCABULARY' | 'TRADING_CATEGORY' | 'CHANNEL_NAME' } | null {
  const vocabularyTerms = Array.isArray(row.vocabulary_terms) ? row.vocabulary_terms : [];
  for (const raw of vocabularyTerms) {
    const vocabulary = cleanCreatorDerivedTerm(raw);
    if (vocabulary.length >= 3 && creatorDerivedWordCount(vocabulary) <= 3 &&
        !CREATOR_DERIVED_GENERIC_TERMS.has(vocabulary.toLocaleLowerCase('en'))) {
      return { term: vocabulary, method: 'VOCABULARY' };
    }
  }
  const category = cleanCreatorDerivedTerm(row.trading_category);
  if (category && creatorDerivedWordCount(category) <= 3 &&
      !CREATOR_DERIVED_GENERIC_TERMS.has(category.toLocaleLowerCase('en'))) {
    return { term: category, method: 'TRADING_CATEGORY' };
  }
  const channelName = cleanCreatorDerivedTerm(row.channel_name);
  const match = channelName.match(CREATOR_DERIVED_TERM_PATTERN);
  if (match && match[0]) {
    return { term: match[0], method: 'CHANNEL_NAME' };
  }
  return null;
}

export interface CreatorDerivedProposalOptions {
  /** End of the governing country-day assignment; proposals must not outlive it. */
  expiresAt?: string;
  pilotQuotaDay?: string;
  pilotAssignmentKey?: string;
  pilotArm?: 'TREATMENT' | 'CONTROL';
  pilotPolicyVersion?: string;
}

export async function generateCreatorDerivedProposals(
  country: string,
  limit = 10,
  options: CreatorDerivedProposalOptions = {}
): Promise<DiscoveryFrontierProposal[]> {
  // A zero (or negative) family cap means "generate none". Check before the
  // database call so the cap cannot be exceeded by a clamped LIMIT 1.
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const boundedLimit = Math.max(0, Math.floor(limit));
  const db = await getDb();
  const canonicalC = canonicalCountry(country);
  const res = await db.query(
    `SELECT c.channel_id, c.channel_name, c.trading_category, c.quality_score, c.updated_at,
            v.terms AS vocabulary_terms
     FROM channels c
     LEFT JOIN LATERAL (
       SELECT array_agg(term) FILTER (WHERE term IS NOT NULL) AS terms
       FROM (
         SELECT v.term
         FROM extracted_vocabulary_sources s
         JOIN extracted_trading_vocabulary v ON v.id = s.term_id
         WHERE s.channel_id = c.channel_id
           AND UPPER(v.country) = UPPER($1)
           AND char_length(v.term) BETWEEN 3 AND 60
         ORDER BY v.trust_tier ASC, v.occurrences DESC, v.last_extracted DESC
         LIMIT 5
       ) ranked_terms
     ) v ON true
     WHERE UPPER(c.country) = UPPER($1)
       AND c.trading_status = 'TRADING_CONFIRMED'
       AND c.quality_score >= $2
     ORDER BY c.updated_at DESC
     LIMIT $3`,
    [canonicalC, QUALITY_CREATOR_SCORE_THRESHOLD, boundedLimit]
  );

  const proposals: DiscoveryFrontierProposal[] = [];
  const seenTerms = new Set<string>();
  for (const row of res.rows) {
    const concept = extractCreatorDerivedConcept({
      channel_name: row.channel_name,
      trading_category: row.trading_category,
      vocabulary_terms: row.vocabulary_terms
    });
    if (!concept) continue;
    const termKey = concept.term.toLocaleLowerCase('en');
    if (seenTerms.has(termKey)) continue;
    seenTerms.add(termKey);
    proposals.push(
      buildFrontierProposal({
        proposalFamily: 'CREATOR_DERIVED',
        // Preserve the canonical country identity in target dimensions. Query
        // authorization resolves curated anchors by exact canonical name
        // (e.g. "United States"); an uppercased identity would find no anchor
        // and reject every treatment query as RETRIEVAL_ANCHOR_UNAVAILABLE.
        country: canonicalC,
        preserveCountryIdentity: true,
        concept: concept.term,
        primaryTermFamily: concept.term,
        retrievalLane: 'VIDEO',
        sourceFamily: 'creator_derived',
        sourceProvenance: `creator_metadata:${row.channel_id}:${concept.term}`,
        expiresAt: options.expiresAt,
        dedupDiscriminator: options.pilotAssignmentKey || options.pilotQuotaDay,
        supportingEvidence: {
          channelId: row.channel_id,
          channelTitle: row.channel_name,
          nativeTerm: concept.term,
          sourceProvenanceFamily: 'CREATOR_DERIVED',
          sourceFamilies: ['CREATOR_DERIVED'],
          extractionMethod: concept.method,
          channelQualityScore: Number(row.quality_score || 0),
          tradingCategory: row.trading_category || null,
          lastObservedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
          pilotArm: options.pilotArm || null,
          pilotQuotaDay: options.pilotQuotaDay || null,
          pilotAssignmentKey: options.pilotAssignmentKey || null,
          pilotPolicyVersion: options.pilotPolicyVersion || null
        },
        confidence: 0.70,
        noveltyRationale: `Follow-up query seeded by verified quality creator "${row.channel_name}" using ${concept.method.toLocaleLowerCase('en')} evidence.`
      })
    );
  }
  return proposals;
}

// 3. CREATOR_NEIGHBORHOOD Generator
// P1 status: EXPERIMENTAL, source tables creator_featured_channels /
// creator_playlists were never created (no migration) so this generator
// resolves to [] via fail-closed catch. Proper rewire to canary lineage
// (creator_featured_channel_canary_execution_links + shadow proposals with
// country join via program/hypothesis) is deferred to P3 graph work where
// country attribution + depth caps + independent>=2 guards are designed and
// tested together. Do NOT invent titles here. Diagnostic reason preserved.
export const CREATOR_NEIGHBORHOOD_SOURCE_STATUS = 'P1_SOURCE_TABLE_MISSING_DEFERRED_TO_P3' as const;
export async function generateCreatorNeighborhoodProposals(country: string, limit = 10): Promise<DiscoveryFrontierProposal[]> {
  const db = await getDb();
  const res = await db.query(
    `SELECT cf.featured_channel_id, cf.featured_title, c.country
     FROM creator_featured_channels cf
     JOIN channels c ON c.channel_id = cf.source_channel_id
     WHERE UPPER(c.country) = $1 AND cf.featured_title IS NOT NULL AND cf.featured_title <> ''
     ORDER BY cf.discovered_at DESC
     LIMIT $2`,
    [country.toUpperCase(), limit]
  ).catch(() => ({ rows: [] as Array<Record<string, never>> }));

  return res.rows.map(row =>
    buildFrontierProposal({
      proposalFamily: 'CREATOR_NEIGHBORHOOD',
      country,
      concept: row.featured_title,
      sourceProvenance: `featured_channel:${row.featured_channel_id}`,
      supportingEvidence: { featuredChannelId: row.featured_channel_id },
      confidence: 0.65,
      noveltyRationale: `Derived from existing creator-neighborhood featured channel link "${row.featured_title}".`
    })
  );
}

// 4. PLAYLIST_TOPIC Generator
// P1 status: same as CREATOR_NEIGHBORHOOD — source table creator_playlists
// never created; rewire deferred to P3 with proper provenance. Fail-closed [].
export const PLAYLIST_TOPIC_SOURCE_STATUS = 'P1_SOURCE_TABLE_MISSING_DEFERRED_TO_P3' as const;
export async function generatePlaylistTopicProposals(country: string, limit = 10): Promise<DiscoveryFrontierProposal[]> {
  const db = await getDb();
  const res = await db.query(
    `SELECT playlist_id, title, country
     FROM creator_playlists
     WHERE UPPER(country) = $1 AND title IS NOT NULL AND title <> ''
     ORDER BY discovered_at DESC
     LIMIT $2`,
    [country.toUpperCase(), limit]
  ).catch(() => ({ rows: [] as Array<Record<string, never>> }));

  return res.rows.map(row =>
    buildFrontierProposal({
      proposalFamily: 'PLAYLIST_TOPIC',
      country,
      concept: row.title,
      sourceProvenance: `creator_playlist:${row.playlist_id}`,
      supportingEvidence: { playlistId: row.playlist_id },
      confidence: 0.60,
      noveltyRationale: `Derived from governed creator playlist topic "${row.title}".`
    })
  );
}

// 5. COUNTRY_NATIVE Generator
const NATIVE_FINANCIAL_SEEDS: Record<string, string[]> = {
  JP: ['日経平均', '株式投資', 'FX自動売買', '先物取引', '暗号資産'],
  BR: ['B3 bolsa', 'mini indice', 'day trade acoes', 'investimentos tesouro', 'criptomoedas'],
  GB: ['FTSE 100 trading', 'spread betting', 'isa stocks', 'uk forex trader', 'crypto trading'],
  DE: ['DAX trading', 'boerse aktien', 'hebelprodukte', 'etf sparplan', 'krypto boerse'],
  US: ['S&P 500 futures', 'options trading', 'stock market analysis', 'crypto swing trading', 'forex strategy'],
  IN: ['Nifty 50 options', 'Bank Nifty daytrading', 'Indian stock market', 'Zerodha trading', 'crypto India']
};

export function projectionProposalProvenance(
  nativeEvidenceStatus: string,
  sourceProvenanceFamily: string,
  canonicalTermId: number
): { provenanceType: string; sourceProvenance: string } {
  const identity = `canonical_projection:${canonicalTermId}`;
  if (nativeEvidenceStatus === 'NATIVE_OBSERVED') {
    return { provenanceType: 'observed_native_evidence', sourceProvenance: `observed_native_evidence:${sourceProvenanceFamily.toLowerCase()}:${identity}` };
  }
  if (nativeEvidenceStatus === 'TRANSLATED_SEED' || sourceProvenanceFamily === 'TRANSLATED_QUERY') {
    return { provenanceType: 'translated_seed', sourceProvenance: `translated_seed:translated_query:${identity}` };
  }
  if (sourceProvenanceFamily === 'COUNTRY_VOCABULARY') {
    return { provenanceType: 'bootstrap_vocabulary', sourceProvenance: `bootstrap_vocabulary:country_vocabulary:${identity}` };
  }
  return { provenanceType: 'bootstrap_vocabulary', sourceProvenance: `bootstrap_vocabulary:static_bootstrap:${identity}` };
}

export async function generateCountryNativeProposals(country: string, limit = 10): Promise<DiscoveryFrontierProposal[]> {
  const canonicalC = canonicalCountry(country);
  const normC = canonicalC.toUpperCase();
  const seedKey = country.toUpperCase().trim();

  try {
    const db = await getDb().catch(() => null);
    if (db) {
      // 1. First, check Phase 10 proposal-eligible native projections from canonical_trading_terms
      const nativeProjRes = await db.query(
        `SELECT
           t.id AS canonical_term_id,
           t.canonical_term,
           t.concept_id,
           t.language,
           t.script,
           p.dominant_locale,
           p.native_confidence_score,
           p.native_evidence_status,
           p.source_provenance_family,
           p.source_provenance_families,
           p.bootstrap_seed_count,
           p.quality_creator_count,
           p.native_quality_creator_count,
           p.distinct_creator_count,
           p.structured_entity_matched,
           p.evidence_revision,
           p.is_code_switched,
           p.code_switch_type,
           p.observed_creator_countries,
           p.observed_market_countries,
           p.last_observed_at
           ,p.updated_at AS projection_updated_at
         FROM country_native_evidence_projections p
         JOIN canonical_trading_terms t ON t.id = p.canonical_term_id
         WHERE UPPER(p.country) = $1 AND p.native_proposal_eligible = true
         ORDER BY p.native_confidence_score DESC, p.last_observed_at DESC, p.canonical_term_id ASC
         LIMIT $2`,
        [normC, limit]
      ).catch(() => ({ rows: [] }));

      if (nativeProjRes.rows.length > 0) {
        return nativeProjRes.rows.map(row => {
          const effective = effectiveProjectionProposalEvidence(row);
          const provenance = projectionProposalProvenance(
            effective.nativeEvidenceStatus,
            effective.sourceProvenanceFamily,
            Number(row.canonical_term_id)
          );
          return buildFrontierProposal({
            proposalFamily: 'COUNTRY_NATIVE',
            country: canonicalC,
            preserveCountryIdentity: true,
            concept: row.canonical_term,
            sourceProvenance: provenance.sourceProvenance,
            supportingEvidence: {
              provenanceType: provenance.provenanceType,
              nativeEvidenceStatus: effective.nativeEvidenceStatus,
              sourceProvenanceFamily: effective.sourceProvenanceFamily,
              canonicalTermId: Number(row.canonical_term_id),
              canonicalTerm: row.canonical_term,
              conceptId: row.concept_id || null,
              language: row.language || null,
              locale: row.dominant_locale || null,
              script: row.script || null,
              nativeConfidenceScore: Number(row.native_confidence_score),
              qualityCreatorCount: Number(row.quality_creator_count),
              nativeQualityCreatorCount: Number(row.native_quality_creator_count),
              distinctCreatorCount: Number(row.distinct_creator_count),
              isCodeSwitched: Boolean(row.is_code_switched),
              structuredEntityMatched: Boolean(row.structured_entity_matched),
              evidenceRevision: String(row.evidence_revision || '0'),
              projectionRevision: row.projection_updated_at instanceof Date
                ? row.projection_updated_at.toISOString() : row.projection_updated_at,
              codeSwitchType: row.code_switch_type || 'NONE',
              observedCreatorCountries: row.observed_creator_countries || [],
              observedMarketCountries: row.observed_market_countries || [],
              lastObservedAt: row.last_observed_at instanceof Date
                ? row.last_observed_at.toISOString()
                : row.last_observed_at,
              nativeTerm: row.canonical_term,
              market: canonicalC
            },
            confidence: Number(row.native_confidence_score),
            noveltyRationale: `Generated from eligible country-native concept projection for ${normC}.`
          });
        });
      }

      // 2. Fallback to country_vocabularies if present
      const vocabRes = await db.query(
        `SELECT native_trading_terminology, popular_instruments, local_market_phrases
         FROM country_vocabularies
         WHERE UPPER(country) = $1`,
        [normC]
      ).catch(() => ({ rows: [] }));

      if (vocabRes.rows.length > 0) {
        const row = vocabRes.rows[0];
        const parseList = (val: any): string[] => {
          if (!val) return [];
          if (Array.isArray(val)) return val.map(x => String(x).trim()).filter(Boolean);
          if (typeof val === 'string') {
            try {
              const parsed = JSON.parse(val);
              if (Array.isArray(parsed)) return parsed.map(x => String(x).trim()).filter(Boolean);
            } catch {
              return val.split(',').map(x => x.trim()).filter(Boolean);
            }
          }
          return [];
        };

        const observedTerms = Array.from(new Set([
          ...parseList(row.native_trading_terminology),
          ...parseList(row.popular_instruments),
          ...parseList(row.local_market_phrases)
        ])).slice(0, limit);

        if (observedTerms.length > 0) {
          return observedTerms.map(term =>
            buildFrontierProposal({
              proposalFamily: 'COUNTRY_NATIVE',
              country: canonicalC,
              preserveCountryIdentity: true,
              concept: term,
              sourceProvenance: `bootstrap_vocabulary:country_vocabularies:${term}`,
              supportingEvidence: {
                provenanceType: 'bootstrap_vocabulary',
                nativeEvidenceStatus: 'BOOTSTRAP_SEED',
                sourceProvenanceFamily: 'COUNTRY_VOCABULARY',
                sourceTable: 'country_vocabularies',
                nativeTerm: term,
                market: canonicalC
              },
              confidence: 0.85,
              noveltyRationale: `Generated from governed country vocabulary bootstrap evidence for ${normC}.`
            })
          );
        }
      }
    }
  } catch {
    // Database unavailable in unit test runtime; proceed to bootstrap vocabulary fallback
  }

  // 3. Fallback to static seed dictionary explicitly identified as bootstrap_vocabulary
  const isoSeedKey = countryIsoAlias(canonicalC);
  const seeds = (isoSeedKey ? NATIVE_FINANCIAL_SEEDS[isoSeedKey] : undefined) ||
    NATIVE_FINANCIAL_SEEDS[seedKey] || NATIVE_FINANCIAL_SEEDS[normC] ||
    ['local exchange trading', 'stock market investing', 'crypto trading'];
  return seeds.slice(0, limit).map(seed =>
    buildFrontierProposal({
      proposalFamily: 'COUNTRY_NATIVE',
      country: canonicalC,
      preserveCountryIdentity: true,
      concept: seed,
      sourceProvenance: `bootstrap_vocabulary:static_seed:${seed}`,
      supportingEvidence: {
        provenanceType: 'bootstrap_vocabulary',
        nativeEvidenceStatus: 'BOOTSTRAP_SEED',
        sourceProvenanceFamily: 'STATIC_BOOTSTRAP',
        isBootstrapSeed: true,
        nativeTerm: seed,
        market: canonicalC
      },
      confidence: 0.65,
      noveltyRationale: `Generated from bootstrap seed dictionary for ${normC}.`
    })
  );
}

/** Bounded Phase 10 materialization for the existing autonomous producer cycle. */
export async function materializeBoundedCountryNativeProposals(
  countries: string[],
  config: { globalCap?: number; perCountryCap?: number; fairnessCursor?: number; deadlineMs?: number } = {}
): Promise<{ generated: number; persisted: number; proposals: DiscoveryFrontierProposal[] }> {
  const globalCap = Math.min(100, Math.max(1, Math.floor(config.globalCap ?? 25)));
  const perCountryCap = Math.min(globalCap, Math.max(1, Math.floor(config.perCountryCap ?? 5)));
  const normalizedCountries = [...new Set(countries.map(canonicalCountry).filter(Boolean))].sort();
  const deadlineMs = Math.min(30_000, Math.max(100, Math.floor(config.deadlineMs ?? 2_500)));
  const groups = await Promise.all(normalizedCountries.map(async country => ({
    country,
    proposals: await settleBeforeDeadline(
      generateCountryNativeProposals(country, perCountryCap), deadlineMs, []
    )
  })));
  const proposals = selectFairCountryNativeProposals(groups, globalCap, config.fairnessCursor ?? 0);
  const persisted = await settleBeforeDeadline(persistFrontierProposals(proposals), deadlineMs, 0);
  return { generated: proposals.length, persisted, proposals };
}

/** A best-effort materializer may never extend the scheduler critical path past its budget. */
export async function settleBeforeDeadline<T>(work: Promise<T>, deadlineMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => fallback),
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), Math.max(0, deadlineMs)); })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Deterministic rotating round-robin selection prevents lexicographic country starvation. */
export function selectFairCountryNativeProposals(
  groups: Array<{ country: string; proposals: DiscoveryFrontierProposal[] }>,
  globalCap: number,
  fairnessCursor: number
): DiscoveryFrontierProposal[] {
  const ordered = groups
    .map(group => ({ ...group, proposals: [...group.proposals] }))
    .filter(group => group.proposals.length > 0)
    .sort((a, b) => a.country.localeCompare(b.country));
  if (!ordered.length || globalCap <= 0) return [];
  const offset = Math.max(0, Math.floor(fairnessCursor)) % ordered.length;
  const rotated = [...ordered.slice(offset), ...ordered.slice(0, offset)];
  const seen = new Set<string>();
  const selected: DiscoveryFrontierProposal[] = [];
  const maxDepth = Math.max(...rotated.map(group => group.proposals.length));
  for (let depth = 0; depth < maxDepth && selected.length < globalCap; depth++) {
    for (const group of rotated) {
      const proposal = group.proposals[depth];
      if (proposal && !seen.has(proposal.dedupKey)) {
        seen.add(proposal.dedupKey);
        selected.push(proposal);
        if (selected.length >= globalCap) break;
      }
    }
  }
  return selected;
}

// 5b. LLM NATIVE Generator
export function allocateNativeGenerationSlots(
  limit: number,
  available: Record<'OPEN_WORLD' | 'REAL_SIGNAL' | 'GROUNDED', number>,
): Record<'OPEN_WORLD' | 'REAL_SIGNAL' | 'GROUNDED', number> {
  const rows = NATIVE_GENERATION_MODES.map(({ mode, share }) => {
    const exact = Math.max(0, limit) * share;
    const base = Math.min(available[mode] || 0, Math.floor(exact));
    return { mode, exact, count: base, remainder: exact - Math.floor(exact) };
  });
  let assigned = rows.reduce((sum, row) => sum + row.count, 0);
  while (assigned < limit) {
    const next = rows
      .filter(row => row.count < (available[row.mode] || 0))
      .sort((a, b) => (b.remainder - a.remainder) || a.mode.localeCompare(b.mode))[0];
    if (!next) break;
    next.count += 1;
    next.remainder -= 1;
    assigned += 1;
  }
  return Object.fromEntries(rows.map(row => [row.mode, row.count])) as Record<'OPEN_WORLD' | 'REAL_SIGNAL' | 'GROUNDED', number>;
}

// Generated surfaces enter the same COUNTRY_NATIVE proposal path as static
// vocabulary. They are proposals, never executable query_library rows.
const NATIVE_GENERATION_MODES: Array<{ mode: 'OPEN_WORLD' | 'REAL_SIGNAL' | 'GROUNDED'; share: number }> = [
  { mode: 'OPEN_WORLD', share: 0.6 },
  { mode: 'REAL_SIGNAL', share: 0.25 },
  { mode: 'GROUNDED', share: 0.15 },
];

/** Stable identity for the cached batch set backing one mode. */
export function generationBatchIdentity(batchIds: Array<string | null | undefined>): string {
  const ids = [...new Set(batchIds.filter((id): id is string => typeof id === 'string' && id.length > 0))].sort();
  if (!ids.length) return 'nocache';
  return createHash('sha256').update(ids.join('|')).digest('hex').slice(0, 16);
}

export interface CachedSelectionCursor {
  batch: string;
  cursor: number;
}

/**
 * Bounded cursor key. There are only three modes and at most four supported
 * languages, so the language signature set is small and stable. A batch change
 * resets the cursor for that key instead of creating a new unbounded entry.
 */
export function generationSelectionKey(mode: string, languages: string[]): string {
  const signature = [...new Set(languages.filter(Boolean).map(language => language.toLowerCase()))].sort().join('+') || 'none';
  return `${mode}:${signature}`;
}

export function cachedSelectionStart(stored: CachedSelectionCursor | undefined, batchIdentity: string): number {
  return stored && stored.batch === batchIdentity ? stored.cursor : 0;
}

/** Rotate through a cached mode batch so later cycles surface unused candidates. */
export function rotateCachedSelection<T>(
  items: readonly T[],
  cursor: number,
  count: number,
): { selected: T[]; nextCursor: number } {
  const base = Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
  if (!items.length || count <= 0) return { selected: [], nextCursor: base };
  const start = base % items.length;
  const selected = [...items.slice(start), ...items.slice(0, start)].slice(0, Math.min(count, items.length));
  return { selected, nextCursor: base + selected.length };
}

async function nativeQueryCoverageGaps(country: string): Promise<string[]> {
  try {
    const db = await getDb();
    const result = await db.query(
      `SELECT segment_type, segment_key
       FROM neighborhood_health_diagnostics
       WHERE coverage_gap_identified = true
         AND (
           (segment_type = 'COUNTRY' AND UPPER(segment_key) = $1)
           OR segment_type IN ('INTENT', 'INSTRUMENT', 'NEIGHBORHOOD')
         )
       ORDER BY underexplored_quota_percent ASC, calculated_at DESC
       LIMIT 16`,
      [country.toUpperCase()],
    );
    return result.rows.map(row => `${row.segment_type}:${row.segment_key}`);
  } catch {
    return [];
  }
}

async function nativeQueryLocalVocabulary(country: string): Promise<string[]> {
  try {
    const vocabularies = await getCountryVocabularies();
    const vocabulary = vocabularies.find(item => item.country.toLowerCase() === country.toLowerCase());
    if (!vocabulary) return [];
    return [...new Set([
      ...(vocabulary.native_trading_terminology || []),
      ...(vocabulary.popular_instruments || []),
      ...(vocabulary.local_market_phrases || []),
      ...(vocabulary.common_content_format_names || []),
    ].map(String).filter(Boolean))].slice(0, 120);
  } catch {
    return [];
  }
}

export interface GeneratedNativeProposalBatch {
  proposals: DiscoveryFrontierProposal[];
  /** Cursors to persist only after the returned proposals are persisted. */
  nextSelectionCursors: Record<string, CachedSelectionCursor> | null;
}

export async function generateLlmNativeProposals(country: string, limit = 10): Promise<GeneratedNativeProposalBatch> {
  const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
  if (boundedLimit === 0) return { proposals: [], nextSelectionCursors: null };
  try {
    await assertCountryAllowed(country, 'native_query_generation');
    const enabled = await getAppSetting(
      'native_query_generation_enabled',
      process.env.NODE_ENV === 'production' && configuredGeminiRoutes().length > 0 ? 'true' : 'false',
    );
    if (String(enabled).trim().toLowerCase() !== 'true') return { proposals: [], nextSelectionCursors: null };
    const canonicalC = canonicalCountry(country);
    const languages = countryDiscoveryLanguagesByWeight(canonicalC);
    if (!languages.length) return { proposals: [], nextSelectionCursors: null };
    const maxLanguages = Math.max(1, Math.min(4, Number(await getAppSetting('native_query_generation_languages_per_cycle', '1')) || 1));
    const cursorKey = `native_query_generation_cursor:${canonicalC}`;
    const cursor = normalizeRotationCursor(await getAppSetting(cursorKey, '0'));
    const selectedLanguages = Array.from({ length: Math.min(maxLanguages, languages.length) }, (_, index) =>
      languages[(cursor + index) % languages.length],
    );
    const lastAttemptKey = `native_query_generation_last_attempt:${canonicalC}`;
    const lastAttempt = await getAppSetting(lastAttemptKey, '');
    const intervalMs = resolveQueryGenerationIntervalMs(
      await getAppSetting(NATIVE_QUERY_GENERATION_INTERVAL_SETTING, ''),
    );
    if (!queryGenerationIntervalDue(lastAttempt, Date.now(), intervalMs)) {
      return { proposals: [], nextSelectionCursors: null };
    }
    // Advance the language turn only when generation is actually attempted.
    // Cooldown-only calls must not consume a language slot.
    await setAppSetting(cursorKey, String(cursor + selectedLanguages.length)).catch(() => undefined);
    await setAppSetting(lastAttemptKey, new Date().toISOString()).catch(() => undefined);

    const existingQueries = (await getQueriesByCountry(canonicalC)).map(query => ({
      query: query.query,
      country: query.country,
      intent: query.intent,
    }));
    const coverageGaps = await nativeQueryCoverageGaps(canonicalC);
    const localVocabulary = await nativeQueryLocalVocabulary(canonicalC);
    const byMode: Record<'OPEN_WORLD' | 'REAL_SIGNAL' | 'GROUNDED', NativeQueryCandidate[]> = {
      OPEN_WORLD: [],
      REAL_SIGNAL: [],
      GROUNDED: [],
    };
    // All modes/languages share one history. A candidate accepted in the
    // open-world batch must not be proposed again as real-signal or grounded.
    const knownHistory: CandidateHistoryItem[] = [...existingQueries];
    const memoryRows: CandidateMemoryRow[] = [];

    for (const language of selectedLanguages) {
      const memory = await getCandidateMemory(canonicalC, language.code).catch(() => []);
      memoryRows.push(...memory);
      const autocompleteSuggestions = await getCachedAutocompleteSuggestions(canonicalC, language.code);
      for (const { mode, share } of NATIVE_GENERATION_MODES) {
        // The approved generation portfolio is a full 60/25/15 batch. The
        // per-family proposal cap limits what enters the frontier now, not the
        // cached provider batch that supplies later cycles.
        const count = Math.max(1, Math.round(NATIVE_QUERY_BATCH_SIZE * share));
        try {
          const batch = await generateNativeQueriesWithLlm({
            context: {
              country: canonicalC,
              language: language.code,
              regionCode: countryDiscoveryRegionCode(canonicalC),
              mode,
              existingQueries,
              candidateMemory: memory,
              coverageGaps,
              autocompleteSuggestions,
              localVocabulary,
            },
            count,
          });
          byMode[mode].push(...batch.candidates);
        } catch {
          // Provider failure is non-fatal; other families and the cache remain.
        }
      }
    }

    const modeCandidates = NATIVE_GENERATION_MODES.flatMap(({ mode }) => byMode[mode]);
    // A cached batch's own pending rows are excluded by the inner generator,
    // but the outer cross-mode dedupe sees them through candidate memory. If
    // they are not filtered here, the cache rejects its own output and the
    // frontier stays empty for the cache TTL. Admitted/rejected rows remain
    // real history and are still applied.
    const returnedBatchKeys = new Set(
      modeCandidates
        .map(candidate => candidate.batchId)
        .filter((batchId): batchId is string => typeof batchId === 'string' && batchId.length > 0),
    );
    const sharedHistory: CandidateHistoryItem[] = [
      ...knownHistory,
      ...memoryRows
        .filter(row => !(
          row.batchKey
          && returnedBatchKeys.has(row.batchKey)
          && (row.status === 'PROPOSED' || row.status === 'GENERATED')
        ))
        .map(row => ({
          query: row.normalizedQuery,
          country: canonicalC,
          intent: typeof row.metadata?.intent === 'string' ? row.metadata.intent : null,
        })),
    ];
    const crossModeAccepted = dedupeCandidateBatch(modeCandidates, sharedHistory).accepted;
    const dedupedByMode: Record<'OPEN_WORLD' | 'REAL_SIGNAL' | 'GROUNDED', NativeQueryCandidate[]> = {
      OPEN_WORLD: [],
      REAL_SIGNAL: [],
      GROUNDED: [],
    };
    for (const candidate of crossModeAccepted) dedupedByMode[candidate.mode].push(candidate);

    const slots = allocateNativeGenerationSlots(boundedLimit, {
      OPEN_WORLD: dedupedByMode.OPEN_WORLD.length,
      REAL_SIGNAL: dedupedByMode.REAL_SIGNAL.length,
      GROUNDED: dedupedByMode.GROUNDED.length,
    });
    // A cached 60/25/15 batch is reused across cycles. Always slicing the
    // first slots would surface the same five candidates forever; a persisted
    // per-mode/per-batch cursor rotates through the rest of the cached batch.
    // Keying by batch identity keeps alternating languages from consuming each
    // other's offsets.
    const selectionCursorKey = `native_query_generation_selection_cursor:${canonicalC}`;
    const selectionCursors: Record<string, CachedSelectionCursor> = {};
    try {
      const parsed = JSON.parse(await getAppSetting(selectionCursorKey, '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
          const row = value as Record<string, unknown>;
          if (typeof row.batch === 'string' && typeof row.cursor === 'number'
            && Number.isSafeInteger(row.cursor) && row.cursor >= 0) {
            selectionCursors[key] = { batch: row.batch, cursor: row.cursor };
          }
        }
      }
    } catch {
      // Start at the beginning of each batch if the cursor is malformed.
    }
    const selected: NativeQueryCandidate[] = [];
    for (const { mode } of NATIVE_GENERATION_MODES) {
      const batchIdentity = generationBatchIdentity(dedupedByMode[mode].map(candidate => candidate.batchId));
      // Key by mode + language signature: bounded (at most 3 x 15 entries),
      // and a new cached batch resets only that language/mode cursor.
      const cursorKey = generationSelectionKey(mode, dedupedByMode[mode].map(candidate => candidate.language));
      const start = cachedSelectionStart(selectionCursors[cursorKey], batchIdentity);
      const rotation = rotateCachedSelection(dedupedByMode[mode], start, slots[mode]);
      selectionCursors[cursorKey] = { batch: batchIdentity, cursor: rotation.nextCursor };
      selected.push(...rotation.selected);
    }
    return {
      nextSelectionCursors: selectionCursors,
      proposals: selected.map(candidate => buildFrontierProposal({
      proposalFamily: 'COUNTRY_NATIVE',
      country: canonicalC,
      preserveCountryIdentity: true,
      language: candidate.language,
      concept: candidate.query,
      intent: candidate.intent,
      primaryTermFamily: candidate.query,
      retrievalLane: 'VIDEO',
      sourceFamily: 'llm_native_query',
      sourceProvenance: `llm_native_query:${candidate.provider || 'unknown'}:${candidate.model || 'unknown'}:${candidate.batchId || 'nocache'}`,
      supportingEvidence: {
        nativeTerm: candidate.query,
        nativeEvidenceStatus: 'LLM_GENERATED',
        sourceProvenanceFamily: 'LLM_NATIVE_QUERY',
        provenanceType: 'llm_generated',
        language: candidate.language,
        market: canonicalC,
        llmBatchId: candidate.batchId,
        generationMode: candidate.mode,
        generationProvenance: candidate.provenance,
      },
      confidence: Math.min(0.85, Math.max(0.45, candidate.confidence)),
      ttlDays: 14,
      noveltyRationale: `LLM ${candidate.mode.toLowerCase()} native query for ${canonicalC} (${candidate.language}); generated as a new search surface rather than a translation of an existing query.`,
      })).slice(0, boundedLimit),
    };
  } catch {
    return { proposals: [], nextSelectionCursors: null };
  }
}

// 5c. YOUTUBE AUTOCOMPLETE Generator
export interface GeneratedAutocompleteProposalBatch {
  proposals: DiscoveryFrontierProposal[];
  /** Cursor to persist only after the returned proposals are persisted. */
  nextSelectionCursor: { key: string; cursor: number } | null;
}

export async function generateAutocompleteProposals(
  country: string,
  limit = 10,
  deps: { generateAutocomplete?: typeof generateAutocompleteQueries } = {},
): Promise<GeneratedAutocompleteProposalBatch> {
  const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
  if (boundedLimit === 0) return { proposals: [], nextSelectionCursor: null };
  try {
    const canonicalC = canonicalCountry(country);
    const generateAutocomplete = deps.generateAutocomplete || generateAutocompleteQueries;
    // The generator persists every accepted candidate it returns before the
    // prefix cursor advances, so the proposal slice must be the actual
    // consumption limit. Asking for a larger pool and slicing it here would
    // strand the excess in query_candidate_memory with no proposal cursor to
    // recover it.
    const result = await generateAutocomplete({
      country: canonicalC,
      limit: boundedLimit,
    });
    const selected = result.candidates.slice(0, boundedLimit);
    return {
      nextSelectionCursor: null,
      proposals: selected.map(candidate => buildFrontierProposal({
      proposalFamily: 'COUNTRY_NATIVE',
      country: canonicalC,
      preserveCountryIdentity: true,
      language: candidate.language,
      concept: candidate.query,
      intent: candidate.intent,
      primaryTermFamily: candidate.query,
      retrievalLane: 'VIDEO',
      sourceFamily: 'youtube_autocomplete',
      sourceProvenance: `youtube_autocomplete:${candidate.provenance.prefix || 'prefix'}:${candidate.batchId || 'cache'}`,
      supportingEvidence: {
        nativeTerm: candidate.query,
        nativeEvidenceStatus: 'AUTOCOMPLETE_OBSERVED',
        sourceProvenanceFamily: 'YOUTUBE_AUTOCOMPLETE',
        provenanceType: 'youtube_autocomplete',
        language: candidate.language,
        market: canonicalC,
        autocompletePrefix: candidate.provenance.prefix,
        generationProvenance: candidate.provenance,
      },
      confidence: Math.min(0.85, Math.max(0.5, candidate.confidence)),
      ttlDays: 14,
        noveltyRationale: `YouTube Autocomplete observed this local search surface for ${canonicalC} (${candidate.language}) from prefix "${candidate.provenance.prefix || ''}".`,
      })),
    };
  } catch {
    return { proposals: [], nextSelectionCursor: null };
  }
}

const generatedQueryCountriesInFlight = new Set<string>();

/**
 * Production entry point for the new query sources. The autonomous producer
 * calls this once per cycle outside its scheduling deadline, so a slow
 * provider cannot block the legacy query scheduler. The per-country cooldowns
 * in the generators keep this from repeating every cycle.
 */
export type PersistFrontierProposalsResult = number | PersistFrontierProposalsAccountedResult;

export async function materializeGeneratedQueryProposalsForCountry(
  country: string,
  deps: {
    generateLlmNative?: typeof generateLlmNativeProposals;
    generateAutocomplete?: typeof generateAutocompleteProposals;
    loadGeneratedSurfaceHistory?: typeof loadGeneratedSurfaceHistory;
    /** Numeric legacy seam or accounted result; production uses accounted persistence. */
    persistFrontierProposals?: (
      proposals: DiscoveryFrontierProposal[],
      dbOverride?: any,
      options?: PersistFrontierProposalOptions,
    ) => Promise<PersistFrontierProposalsResult>;
    markCandidatesFrontierPersisted?: typeof markQueryCandidatesFrontierPersisted;
    setAppSetting?: typeof setAppSetting;
  } = {},
): Promise<{
  generated: number;
  persisted: number;
  proposals: DiscoveryFrontierProposal[];
}> {
  const canonicalC = canonicalCountry(country);
  if (!canonicalC || generatedQueryCountriesInFlight.has(canonicalC)) {
    return { generated: 0, persisted: 0, proposals: [] };
  }
  generatedQueryCountriesInFlight.add(canonicalC);
  try {
    const generateLlm = deps.generateLlmNative || generateLlmNativeProposals;
    const generateAutocomplete = deps.generateAutocomplete || generateAutocompleteProposals;
    const loadHistory = deps.loadGeneratedSurfaceHistory || loadGeneratedSurfaceHistory;
    const persist = deps.persistFrontierProposals || persistFrontierProposalsAccounted;
    const markPersisted = deps.markCandidatesFrontierPersisted || markQueryCandidatesFrontierPersisted;
    const writeSetting = deps.setAppSetting || setAppSetting;
    const [llmBatch, autocompleteBatch] = await Promise.all([
      generateLlm(canonicalC, 5).catch(() => ({ proposals: [], nextSelectionCursors: null })),
      generateAutocomplete(canonicalC, 20).catch(() => ({ proposals: [], nextSelectionCursor: null })),
    ]);
    const proposals = [...llmBatch.proposals, ...autocompleteBatch.proposals];
    if (!proposals.length) return { generated: 0, persisted: 0, proposals: [] };
    const seen = new Set<string>();
    const history = await loadHistory(canonicalC);
    const batchSurfaces: string[] = [];
    const deduped = proposals.filter(proposal => {
      if (seen.has(proposal.dedupKey)) return false;
      seen.add(proposal.dedupKey);
      const text = String(proposal.supportingEvidence?.nativeTerm || proposal.concept || '').trim();
      const gate = assessGeneratedSurface(text, history, batchSurfaces);
      if (gate.allowed === false) return false;
      batchSurfaces.push(text);
      return true;
    });
    const confirmedKeys = new Set<string>();
    const markConfirmed = async () => {
      const confirmedEntries = deduped.filter(proposal => confirmedKeys.has(proposal.dedupKey));
      if (!confirmedEntries.length) return;
      try {
        await markPersisted(confirmedEntries.map(proposal => ({
          country: canonicalC,
          language: proposal.language || 'und',
          query: String(proposal.supportingEvidence?.nativeTerm || proposal.concept || ''),
        })));
      } catch {
        // Best-effort marker reconciliation; the frontier ledger is authoritative.
      }
    };
    let persisted = 0;
    let accountedResult: PersistFrontierProposalsAccountedResult | null = null;
    try {
      const persistResult = await persist(deduped, undefined, {
        onConfirmed: proposal => {
          if (proposal?.dedupKey) confirmedKeys.add(proposal.dedupKey);
        },
      });
      if (persistResult && typeof persistResult === 'object' && Array.isArray(persistResult.confirmed)) {
        accountedResult = persistResult as PersistFrontierProposalsAccountedResult;
        for (const key of persistResult.confirmed) confirmedKeys.add(String(key));
        persisted = persistResult.confirmed.length;
      } else {
        const count = typeof persistResult === 'number' ? persistResult : Number(persistResult);
        persisted = Number.isFinite(count) ? count : 0;
        // Legacy numeric seam: a full count confirms every entry; a partial
        // count has no per-key accounting and therefore marks nothing.
        if (deduped.length && persisted === deduped.length) {
          for (const proposal of deduped) confirmedKeys.add(proposal.dedupKey);
        }
      }
    } catch (error) {
      // Persistence can confirm earlier proposals before a later row throws.
      // Mark only those confirmed rows, best-effort, and leave the cursor
      // settings unwritten so the retry replays the unconfirmed remainder.
      if (confirmedKeys.size) await markConfirmed();
      throw error;
    }
    // Only mark candidate-memory rows after the frontier insert completed and
    // every proposal was accounted for. Unpersisted PROPOSED rows stay
    // eligible for autocomplete retry instead of suppressing themselves.
    if (deduped.length && confirmedKeys.size) await markConfirmed();
    const skippedKeys = new Set<string>();
    if (accountedResult) {
      // A projection-validation skip is permanent for this cached batch: its
      // precomputed projection revision/eligibility cannot become valid by
      // replaying the identical batch. Treat it as accounted so the cursor can
      // advance to fresh proposals instead of retrying it forever.
      for (const key of (Array.isArray(accountedResult.skipped) ? accountedResult.skipped : [])) {
        skippedKeys.add(String(key));
      }
    }
    const unconfirmedKeys = new Set<string>();
    if (accountedResult) {
      for (const key of (Array.isArray(accountedResult.failed) ? accountedResult.failed : [])) {
        unconfirmedKeys.add(String(key));
      }
    }
    // Account in every deduped proposal that was neither confirmed nor
    // permanently skipped (including legacy partial numeric persists) so its
    // generator keeps its previous cached-batch cursor instead of rotating
    // past a retryable candidate.
    for (const proposal of deduped) {
      if (!confirmedKeys.has(proposal.dedupKey) && !skippedKeys.has(proposal.dedupKey)) {
        unconfirmedKeys.add(proposal.dedupKey);
      }
    }
    const batchHasUnconfirmed = (batch: DiscoveryFrontierProposal[]) =>
      batch.some(proposal => unconfirmedKeys.has(proposal.dedupKey));
    // Advance each cached-batch selection cursor only after every proposal
    // from that generator was confirmed, permanently projection-skipped, or
    // filtered by the surface gate. Failed/unaccounted rows keep the previous
    // cursor so the next cycle retries the same candidates instead of skipping them.
    if (proposals.length > 0) {
      if (llmBatch.nextSelectionCursors && !batchHasUnconfirmed(llmBatch.proposals)) {
        await writeSetting(
          `native_query_generation_selection_cursor:${canonicalC}`,
          JSON.stringify(llmBatch.nextSelectionCursors),
        ).catch(() => undefined);
      }
      if (autocompleteBatch.nextSelectionCursor && !batchHasUnconfirmed(autocompleteBatch.proposals)) {
        await writeSetting(
          autocompleteBatch.nextSelectionCursor.key,
          String(autocompleteBatch.nextSelectionCursor.cursor),
        ).catch(() => undefined);
      }
    }
    return { generated: deduped.length, persisted, proposals: deduped };
  } finally {
    generatedQueryCountriesInFlight.delete(canonicalC);
  }
}

// 6. COVERAGE_GAP Generator
export async function generateCoverageGapProposals(country: string, limit = 10): Promise<DiscoveryFrontierProposal[]> {
  const db = await getDb();
  const res = await db.query(
    `SELECT segment_type, segment_key, underexplored_quota_percent
     FROM neighborhood_health_diagnostics
     WHERE coverage_gap_identified = true
       AND (
         (segment_type = 'COUNTRY' AND UPPER(segment_key) = $1) OR
         segment_type IN ('INTENT', 'INSTRUMENT', 'NEIGHBORHOOD')
       )
     ORDER BY underexplored_quota_percent ASC, calculated_at DESC
     LIMIT $2`,
    [country.toUpperCase(), limit]
  ).catch(() => ({ rows: [] }));

  return res.rows.map(row =>
    buildFrontierProposal({
      proposalFamily: 'COVERAGE_GAP',
      country,
      concept: row.segment_key,
      intent: row.segment_type === 'INTENT' ? row.segment_key : 'COVERAGE_EXPANSION',
      sourceProvenance: `health_diagnostic:${row.segment_type}:${row.segment_key}`,
      supportingEvidence: { underexploredQuotaPercent: row.underexplored_quota_percent },
      confidence: 0.80,
      noveltyRationale: `Hypothesis targeting identified discovery coverage gap in segment ${row.segment_type}:${row.segment_key}.`
    })
  );
}

// 7. TEMPORAL Generator
export async function generateTemporalProposals(country: string, limit = 10): Promise<DiscoveryFrontierProposal[]> {
  const db = await getDb();
  const res = await db.query(
    `SELECT event_key, title
     FROM temporal_research_events
     WHERE event_status = 'ACTIVE'
     ORDER BY created_at DESC
     LIMIT $2`,
    [limit]
  ).catch(() => ({ rows: [] }));

  return res.rows.map(row =>
    buildFrontierProposal({
      proposalFamily: 'TEMPORAL',
      country,
      concept: row.title || row.event_key,
      sourceProvenance: `temporal_event:${row.event_key}`,
      supportingEvidence: { eventKey: row.event_key },
      confidence: 0.70,
      noveltyRationale: `Derived from active temporal research event "${row.title || row.event_key}".`
    })
  );
}

/**
 * Persists proposals with stable identity; COUNTRY_NATIVE evidence upgrades only
 * when deterministic provenance precedence is stronger, or same-tier evidence
 * improves monotonically without losing an already persisted signal.
 */
export interface PersistFrontierProposalOptions {
  /** Insert new proposal rows only; never overwrite an existing proposal. */
  skipExisting?: boolean;
  /** `dbOverride` is an already-open client inside the caller's transaction. */
  existingTransactionClient?: boolean;
  /** Called once for each proposal confirmed present in the frontier ledger. */
  onConfirmed?: (proposal: DiscoveryFrontierProposal, index: number) => void;
}

export interface PersistFrontierProposalsAccountedResult {
  inserted: string[];
  confirmed: string[];
  skipped: string[];
  failed: string[];
}

/**
 * Persist proposals while reporting per-key accounting. `rowCount>0` confirms
 * the inserted/updated row immediately; `rowCount=0` candidates are verified
 * with one batched dedup-key read so unchanged conflicts are still confirmed
 * while genuinely missing rows remain retryable.
 */
export async function persistFrontierProposalsAccounted(
  proposals: DiscoveryFrontierProposal[],
  dbOverride?: any,
  options: PersistFrontierProposalOptions = {},
): Promise<PersistFrontierProposalsAccountedResult> {
  const result: PersistFrontierProposalsAccountedResult = { inserted: [], confirmed: [], skipped: [], failed: [] };
  if (!proposals.length) return result;
  const db = dbOverride || await getDb();
  const skipExisting = options.skipExisting === true;
  const existingTransactionClient = options.existingTransactionClient === true;
  const pendingConfirmation: Array<{ proposal: DiscoveryFrontierProposal; index: number }> = [];

  for (let index = 0; index < proposals.length; index++) {
    const p = proposals[index];
    let client: any = null;
    let runner: any = db;
    let insertedThisIteration = false;
    try {
      const canonicalTermId = Number(p.supportingEvidence.canonicalTermId);
      const needsProjectionValidation = p.proposalFamily === 'COUNTRY_NATIVE'
        && Number.isSafeInteger(canonicalTermId) && canonicalTermId > 0;
      if (needsProjectionValidation) {
        if (existingTransactionClient) {
          // The caller already owns the transaction and the connection; do not
          // open a nested one or call connect() on an open client.
          runner = db;
        } else {
          if (typeof db.connect !== 'function') {
            throw new Error('persistFrontierProposals requires a connection pool to validate country-native projection evidence.');
          }
          client = await db.connect();
          runner = client;
          await runner.query('BEGIN');
        }
        await runner.query('SELECT id FROM canonical_trading_terms WHERE id=$1 FOR SHARE', [canonicalTermId]);
        const authoritative = await runner.query(
          `SELECT native_evidence_status,source_provenance_family,source_provenance_families,
                  bootstrap_seed_count,native_quality_creator_count,structured_entity_matched,
                  native_proposal_eligible,evidence_revision,updated_at
           FROM country_native_evidence_projections
           WHERE canonical_term_id=$1 FOR SHARE`,
          [canonicalTermId]
        );
        if (!authoritative.rowCount) {
          if (client) { await runner.query('ROLLBACK'); client.release(); client = null; }
          result.skipped.push(p.dedupKey);
          continue;
        }
        const row = authoritative.rows[0];
        const effective = effectiveProjectionProposalEvidence(row);
        const incomingProjectionRevision = new Date(String(p.supportingEvidence.projectionRevision || 0)).getTime();
        const currentProjectionRevision = new Date(row.updated_at).getTime();
        const currentRevision = String(row.evidence_revision || '0');
        if (!row.native_proposal_eligible || incomingProjectionRevision !== currentProjectionRevision ||
            String(p.supportingEvidence.evidenceRevision || '0') !== currentRevision ||
            p.supportingEvidence.nativeEvidenceStatus !== effective.nativeEvidenceStatus ||
            p.supportingEvidence.sourceProvenanceFamily !== effective.sourceProvenanceFamily) {
          if (client) { await runner.query('ROLLBACK'); client.release(); client = null; }
          result.skipped.push(p.dedupKey);
          continue;
        }
      }
      if (p.targetNeighborhoodKey) {
      const d = p.targetDimensions;
      await runner.query(
        `INSERT INTO discovery_neighborhoods(
           neighborhood_key,neighborhood_checksum,country,language,query_intent,
           primary_term_family,retrieval_lane,search_ordering,instrument_or_theme,source_family,metadata
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'{}'::jsonb)
         ON CONFLICT(neighborhood_key) DO NOTHING`,
        [p.targetNeighborhoodKey, createNeighborhoodChecksum(p.targetNeighborhoodKey), d.country, d.language,
          d.queryIntent, d.primaryTermFamily, d.retrievalLane, d.searchOrdering, d.instrumentOrTheme, d.sourceFamily]
      );
      }
      const insertSql = skipExisting
        ? `INSERT INTO frontier_discovery_proposals(
             dedup_key, proposal_family, country, language, concept,
             target_neighborhood_key, target_dimensions, source_provenance,
             supporting_evidence, confidence, novelty_rationale, trial_status, expires_at
           )
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT(dedup_key) DO NOTHING`
        : `INSERT INTO frontier_discovery_proposals(
             dedup_key, proposal_family, country, language, concept,
             target_neighborhood_key, target_dimensions, source_provenance,
             supporting_evidence, confidence, novelty_rationale, trial_status, expires_at
           )
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT(dedup_key) DO UPDATE SET
             country=excluded.country,
             language=excluded.language,
             target_neighborhood_key=excluded.target_neighborhood_key,
             target_dimensions=excluded.target_dimensions,
             source_provenance=excluded.source_provenance,
             supporting_evidence=excluded.supporting_evidence,
             confidence=excluded.confidence,
             novelty_rationale=excluded.novelty_rationale,
             trial_status=CASE
               WHEN frontier_discovery_proposals.trial_status IN ('TRIED','EXPIRED') THEN frontier_discovery_proposals.trial_status
               WHEN frontier_discovery_proposals.trial_status='DISABLED' THEN excluded.trial_status
               ELSE frontier_discovery_proposals.trial_status
             END,
             expires_at=excluded.expires_at
           WHERE frontier_discovery_proposals.proposal_family='COUNTRY_NATIVE'
             AND excluded.proposal_family='COUNTRY_NATIVE'
             AND ((CASE
               WHEN excluded.supporting_evidence->>'nativeEvidenceStatus'='NATIVE_OBSERVED' THEN 400
               WHEN excluded.supporting_evidence->>'sourceProvenanceFamily'='COUNTRY_VOCABULARY' THEN 300
               WHEN excluded.supporting_evidence->>'nativeEvidenceStatus'='TRANSLATED_SEED' THEN 200
               WHEN excluded.supporting_evidence->>'sourceProvenanceFamily'='STATIC_BOOTSTRAP' THEN 100
               ELSE 0 END)
             > (CASE
               WHEN frontier_discovery_proposals.supporting_evidence->>'nativeEvidenceStatus'='NATIVE_OBSERVED' THEN 400
               WHEN frontier_discovery_proposals.supporting_evidence->>'sourceProvenanceFamily'='COUNTRY_VOCABULARY' THEN 300
               WHEN frontier_discovery_proposals.supporting_evidence->>'nativeEvidenceStatus'='TRANSLATED_SEED' THEN 200
               WHEN frontier_discovery_proposals.supporting_evidence->>'sourceProvenanceFamily'='STATIC_BOOTSTRAP' THEN 100
               ELSE 0 END)
             OR (
               (CASE
                 WHEN excluded.supporting_evidence->>'nativeEvidenceStatus'='NATIVE_OBSERVED' THEN 400
                 WHEN excluded.supporting_evidence->>'sourceProvenanceFamily'='COUNTRY_VOCABULARY' THEN 300
                 WHEN excluded.supporting_evidence->>'nativeEvidenceStatus'='TRANSLATED_SEED' THEN 200
                 WHEN excluded.supporting_evidence->>'sourceProvenanceFamily'='STATIC_BOOTSTRAP' THEN 100
                 ELSE 0 END)
               = (CASE
                 WHEN frontier_discovery_proposals.supporting_evidence->>'nativeEvidenceStatus'='NATIVE_OBSERVED' THEN 400
                 WHEN frontier_discovery_proposals.supporting_evidence->>'sourceProvenanceFamily'='COUNTRY_VOCABULARY' THEN 300
                 WHEN frontier_discovery_proposals.supporting_evidence->>'nativeEvidenceStatus'='TRANSLATED_SEED' THEN 200
                 WHEN frontier_discovery_proposals.supporting_evidence->>'sourceProvenanceFamily'='STATIC_BOOTSTRAP' THEN 100
                 ELSE 0 END)
               AND (
                 COALESCE((excluded.supporting_evidence->>'lastObservedAt')::timestamptz,'epoch'::timestamptz)
                   > COALESCE((frontier_discovery_proposals.supporting_evidence->>'lastObservedAt')::timestamptz,'epoch'::timestamptz)
                 OR (
                   COALESCE((excluded.supporting_evidence->>'lastObservedAt')::timestamptz,'epoch'::timestamptz)
                     = COALESCE((frontier_discovery_proposals.supporting_evidence->>'lastObservedAt')::timestamptz,'epoch'::timestamptz)
                   AND (
                     COALESCE((excluded.supporting_evidence->>'evidenceRevision')::numeric,0)
                       > COALESCE((frontier_discovery_proposals.supporting_evidence->>'evidenceRevision')::numeric,0)
                     OR (
                       COALESCE((excluded.supporting_evidence->>'evidenceRevision')::numeric,0)
                         = COALESCE((frontier_discovery_proposals.supporting_evidence->>'evidenceRevision')::numeric,0)
                       AND COALESCE((excluded.supporting_evidence->>'projectionRevision')::timestamptz,'epoch'::timestamptz)
                         > COALESCE((frontier_discovery_proposals.supporting_evidence->>'projectionRevision')::timestamptz,'epoch'::timestamptz)
                     )
                   )
                 )
               )
             )
             OR (
               excluded.supporting_evidence ? 'projectionRevision'
               AND excluded.supporting_evidence->>'canonicalTermId' = frontier_discovery_proposals.supporting_evidence->>'canonicalTermId'
               AND excluded.supporting_evidence->>'nativeEvidenceStatus' IS DISTINCT FROM frontier_discovery_proposals.supporting_evidence->>'nativeEvidenceStatus'
               AND COALESCE((excluded.supporting_evidence->>'projectionRevision')::timestamptz,'epoch'::timestamptz)
                 > COALESCE((frontier_discovery_proposals.supporting_evidence->>'projectionRevision')::timestamptz,'epoch'::timestamptz)
             ))`;
      const res = await runner.query(
        insertSql,
        [
          p.dedupKey,
          p.proposalFamily,
          p.country,
          p.language,
          p.concept,
          p.targetNeighborhoodKey,
          JSON.stringify(p.targetDimensions),
          p.sourceProvenance,
          JSON.stringify(p.supportingEvidence),
          p.confidence,
          p.noveltyRationale,
          p.trialStatus,
          p.expiresAt
        ]
      );
      if (res.rowCount) {
        insertedThisIteration = true;
      } else {
        pendingConfirmation.push({ proposal: p, index });
      }
      if (client) await runner.query('COMMIT');
    } catch (error) {
      if (client) await runner.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      if (client) client.release();
    }
    if (insertedThisIteration) {
      result.inserted.push(p.dedupKey);
      result.confirmed.push(p.dedupKey);
      options.onConfirmed?.(p, index);
    }
  }

  if (pendingConfirmation.length) {
    const pendingKeys = [...new Set(pendingConfirmation.map(item => item.proposal.dedupKey))];
    const existing = await db.query(
      `SELECT dedup_key FROM frontier_discovery_proposals WHERE dedup_key = ANY($1::text[])`,
      [pendingKeys],
    );
    const confirmedKeys = new Set((existing.rows || []).map((row: any) => String(row.dedup_key)));
    for (const item of pendingConfirmation) {
      if (confirmedKeys.has(item.proposal.dedupKey)) {
        result.confirmed.push(item.proposal.dedupKey);
        options.onConfirmed?.(item.proposal, item.index);
      } else {
        result.failed.push(item.proposal.dedupKey);
      }
    }
  }

  return result;
}

export async function persistFrontierProposals(
  proposals: DiscoveryFrontierProposal[],
  dbOverride?: any,
  options: PersistFrontierProposalOptions = {},
): Promise<number> {
  const result = await persistFrontierProposalsAccounted(proposals, dbOverride, options);
  return result.inserted.length;
}

/**
 * Runs all proposal generators for a country, applying governance caps and deduplication.
 */
export async function generateFrontierProposalsForCountry(
  country: string,
  config: ProposalGenerationConfig = {}
): Promise<{ generated: number; persisted: number; proposals: DiscoveryFrontierProposal[] }> {
  const perFamilyCap = config.perFamilyCap ?? 5;
  const globalCap = config.globalCap ?? 25;
  // Zero is a valid cap and must generate/persist nothing. Return before any
  // generator query so neither the family cap nor the global cap can be
  // exceeded by the in-memory dedup loop.
  if (perFamilyCap <= 0 || globalCap <= 0) {
    return { generated: 0, persisted: 0, proposals: [] };
  }

  const [
    learned,
    derived,
    neighborhood,
    playlist,
    native,
    coverageGap,
    temporal
  ] = await Promise.all([
    generateLearnedProposals(country, perFamilyCap).catch(() => []),
    generateCreatorDerivedProposals(country, perFamilyCap).catch(() => []),
    generateCreatorNeighborhoodProposals(country, perFamilyCap).catch(() => []),
    generatePlaylistTopicProposals(country, perFamilyCap).catch(() => []),
    generateCountryNativeProposals(country, perFamilyCap).catch(() => []),
    generateCoverageGapProposals(country, perFamilyCap).catch(() => []),
    generateTemporalProposals(country, perFamilyCap).catch(() => [])
  ]);

  const allProposals = [
    ...learned,
    ...derived,
    ...neighborhood,
    ...playlist,
    ...native,
    ...coverageGap,
    ...temporal
  ];

  // Deduplicate in memory first
  const seenDedupKeys = new Set<string>();
  const deduped: DiscoveryFrontierProposal[] = [];

  for (const p of allProposals) {
    if (seenDedupKeys.has(p.dedupKey)) continue;
    seenDedupKeys.add(p.dedupKey);
    deduped.push(p);
    if (deduped.length >= globalCap) break;
  }

  const persistedCount = await persistFrontierProposals(deduped);
  return {
    generated: deduped.length,
    persisted: persistedCount,
    proposals: deduped
  };
}
