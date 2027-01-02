import { createHash } from 'node:crypto';
import { isReviewedNativePhrase, isSearchableTradingTerm, LEGACY_COMPATIBILITY_TOKEN_LIMIT, type SearchabilityTermType } from '../terminologySearchability';
import { getCountryMarketProfile, isProductionConfiguredCountry, isRegisteredCountry } from './profiles';
import type {
  CountryMarketProfile,
  QueryAdmission,
  QueryAtom,
  QueryCandidate,
  QueryCompositionTier,
  TermAttestation,
  TermSense,
} from './types';

export const QUERY_COMPOSITION_VERSION = 'query-composition-v1';
export const QUERY_ADMISSION_VERSION = 'query-admission-v1';

const BARE_SHORT_TICKER = /^[A-Z0-9]{2,4}$/i;
const LICENSED_RELATIONS = new Set([
  'ANCHOR_MODIFIER',
  'ANCHOR_LEARNED',
  'ANCHOR_ORGANIC',
  'MARKET_INSTRUMENT',
  'METHOD_INSTRUMENT',
  'INSTRUMENT_FUTURES',
  'INSTRUMENT_INDEX',
]);

export interface SemanticQuerySignature {
  readonly key: string;
  readonly tokens: readonly string[];
  readonly tokenSet: ReadonlySet<string>;
}

/** Caller-scoped cache for repeated semantic-duplicate checks (e.g. one selector pool pass). */
export type SemanticQueryCache = Map<string, SemanticQuerySignature>;

export function createSemanticQueryCache(): SemanticQueryCache {
  return new Map();
}

export interface CompositionContext {
  profile?: CountryMarketProfile;
  attestations?: TermAttestation[];
  /** Existing queries used for duplicate suppression, with their country. */
  history?: Array<{ query: string; country: string; aliasOf?: string }>;
  /** Optional caller-scoped cache to avoid re-normalizing repeated query strings across a batch. */
  semanticCache?: SemanticQueryCache;
  policyVersions?: Record<string, string>;
  now?: string;
  /**
   * The row carries a live operator scope-promotion marker. A registered but
   * dormant country may then sweep while it remains selected; removing the
   * selection restores dormant behaviour (execution authority rechecks it).
   */
  scopeAuthorized?: boolean;
}

const WHITESPACE_SPLIT = /\s+/u;
const TRIM_NON_ALNUM_EDGES = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const EMPTY_TOKENS: readonly string[] = Object.freeze([]);
const EMPTY_TOKEN_SET: ReadonlySet<string> = new Set();
const MODULE_SEMANTIC_CACHE_LIMIT = 2048;
const MODULE_SEMANTIC_CACHE_MAX_KEY_LENGTH = 256;
const MODULE_SEMANTIC_CACHE: SemanticQueryCache = new Map();

export function normalizeCompositionTerm(term: string): string {
  return term.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('und');
}

function splitNormalizedTokens(normalized: string): string[] {
  if (!normalized) return [];
  return normalized.split(WHITESPACE_SPLIT).filter(Boolean);
}

export function queryCompositionTokens(query: string): string[] {
  return splitNormalizedTokens(normalizeCompositionTerm(query));
}

function buildSemanticSignature(query: string): SemanticQuerySignature {
  const normalized = normalizeCompositionTerm(query);
  if (!normalized) {
    return { key: '', tokens: EMPTY_TOKENS, tokenSet: EMPTY_TOKEN_SET };
  }
  const unique = new Set<string>();
  for (const rawToken of splitNormalizedTokens(normalized)) {
    const stripped = rawToken.replace(TRIM_NON_ALNUM_EDGES, '');
    if (stripped) unique.add(stripped);
  }
  if (unique.size === 0) {
    return { key: '', tokens: EMPTY_TOKENS, tokenSet: EMPTY_TOKEN_SET };
  }
  const tokens = [...unique].sort();
  return {
    key: tokens.join(' '),
    tokens,
    tokenSet: unique,
  };
}

function getSemanticSignature(query: string, cache?: SemanticQueryCache): SemanticQuerySignature {
  if (cache) {
    const cached = cache.get(query);
    if (cached) return cached;
    const signature = MODULE_SEMANTIC_CACHE.get(query) ?? buildSemanticSignature(query);
    cache.set(query, signature);
    return signature;
  }
  if (query.length <= MODULE_SEMANTIC_CACHE_MAX_KEY_LENGTH) {
    const cached = MODULE_SEMANTIC_CACHE.get(query);
    if (cached) return cached;
    const signature = buildSemanticSignature(query);
    if (MODULE_SEMANTIC_CACHE.size >= MODULE_SEMANTIC_CACHE_LIMIT) {
      const oldestKey = MODULE_SEMANTIC_CACHE.keys().next().value;
      if (oldestKey !== undefined) MODULE_SEMANTIC_CACHE.delete(oldestKey);
    }
    MODULE_SEMANTIC_CACHE.set(query, signature);
    return signature;
  }
  return buildSemanticSignature(query);
}

/** Reorder-insensitive key; aliases/handles/trailing punctuation collapse. */
export function semanticQueryKey(query: string): string {
  return getSemanticSignature(query).key;
}

function jaccardSignatures(left: SemanticQuerySignature, right: SemanticQuerySignature): number {
  const leftSize = left.tokenSet.size;
  const rightSize = right.tokenSet.size;
  if (!leftSize && !rightSize) return 1;
  if (!leftSize || !rightSize) return 0;
  // Upper bound: intersection <= min, union >= max, so jaccard <= min / max.
  const minSize = leftSize <= rightSize ? leftSize : rightSize;
  const maxSize = leftSize <= rightSize ? rightSize : leftSize;
  if (minSize / maxSize < 0.8) return 0;
  const smaller = leftSize <= rightSize ? left.tokenSet : right.tokenSet;
  const larger = leftSize <= rightSize ? right.tokenSet : left.tokenSet;
  let intersection = 0;
  for (const token of smaller) if (larger.has(token)) intersection++;
  return intersection / (leftSize + rightSize - intersection);
}

function isSignatureDuplicate(target: SemanticQuerySignature, other: SemanticQuerySignature): boolean {
  return other.key === target.key || jaccardSignatures(target, other) >= 0.8;
}

export function isSemanticDuplicate(
  query: string,
  history: Array<{ query: string; country: string; aliasOf?: string }> = [],
  country?: string,
  cache?: SemanticQueryCache,
): boolean {
  const effectiveCache = cache ?? (history.length > 1 ? createSemanticQueryCache() : undefined);
  const target = getSemanticSignature(query, effectiveCache);
  return history.some(item => {
    if (country && item.country !== country) return false;
    const other = getSemanticSignature(item.aliasOf || item.query, effectiveCache);
    return isSignatureDuplicate(target, other);
  });
}

export interface SelectionHistoryRecord {
  id: number;
  query: string;
  country: string;
  aliasOf?: string;
}

/**
 * Duplicate-suppression history for an already-persisted query.
 *
 * Producers persist a row even when admission marks it SEMANTIC_DUPLICATE (the
 * row stays for audit), so two mutually duplicate rows can both exist. Passing
 * every other row makes them suppress each other forever. The deterministic
 * lowest-id row of a duplicate group is the stable winner: higher-id duplicate
 * rows are omitted from that winner's history, while the losing rows still see
 * the winner and stay rejected.
 */
export function selectionHistoryFor(
  query: SelectionHistoryRecord,
  all: SelectionHistoryRecord[],
  cache?: SemanticQueryCache,
): Array<{ query: string; country: string; aliasOf?: string }> {
  const effectiveCache = cache ?? (all.length > 1 ? createSemanticQueryCache() : undefined);
  const target = getSemanticSignature(query.query, effectiveCache);
  const history: Array<{ query: string; country: string; aliasOf?: string }> = [];
  for (const other of all) {
    if (other.id === query.id) continue;
    if (other.id > query.id && (!query.country || other.country === query.country)) {
      const otherSig = getSemanticSignature(other.aliasOf || other.query, effectiveCache);
      if (isSignatureDuplicate(target, otherSig)) continue;
    }
    history.push({
      query: other.query,
      country: other.country,
      ...(other.aliasOf ? { aliasOf: other.aliasOf } : {}),
    });
  }
  return history;
}

/**
 * Q0 applies to learned/extracted terminology. Curated, country-vocabulary and
 * organic surfaces are already admitted by their producer contract (Q1
 * retrieval specificity plus country registry); they still have to pass the
 * shape, script, CTA and term-type checks, but not the semantic lexicon match.
 */
const GOVERNED_LICENSED_PROVENANCE = /^(?:CURATED|COUNTRY_VOCABULARY|ORGANIC|PERSISTENT_RESEARCH|PR557|MANUAL)$/iu;

function gateTypeFor(type: TermSense['type']): SearchabilityTermType {
  if (type === 'INSTRUMENT') return 'INSTRUMENT';
  if (type === 'FORMAT') return 'FORMAT';
  return 'TERMINOLOGY';
}

function requiresTradingSemantics(provenance: string | undefined): boolean {
  return !GOVERNED_LICENSED_PROVENANCE.test(String(provenance || ''));
}

function gateAtom(
  atom: QueryAtom,
  extractedStandalone = false,
  generatedStandalone = false,
): ReturnType<typeof isSearchableTradingTerm> {
  return isSearchableTradingTerm({
    term: atom.term,
    termType: gateTypeFor(atom.sense.type),
    country: atom.sense.country,
    language: atom.sense.language,
    // Extracted standalone candidates carry ledger proof of trading intent.
    // Generated standalone candidates only carry provider metadata, which is
    // not an admission proof at this boundary, so they still require governed
    // trading semantics. A mixed candidate must not bypass either.
    requireTradingSemantics: generatedStandalone
      ? true
      : extractedStandalone
        ? false
        : requiresTradingSemantics(atom.provenance),
    // The legacy bridge uses the stored query as one atom; it may be longer
    // than a normal atom without becoming an unbounded term.
    allowExtendedTokens: atom.provenance === 'LEGACY_COMPATIBILITY',
    maxTokens: extractedStandalone || generatedStandalone ? 6 : undefined,
  });
}

function isExtractedStandaloneCandidate(candidate: QueryCandidate): boolean {
  return candidate.atoms.length === 1
    && candidate.atoms[0].provenance === 'EXTRACTED_STANDALONE'
    && normalizeCompositionTerm(candidate.atoms[0].term) === normalizeCompositionTerm(candidate.query);
}

function isGeneratedNativeStandaloneCandidate(candidate: QueryCandidate): boolean {
  return candidate.generatedNativePhrase === true
    && candidate.atoms.length === 1
    && normalizeCompositionTerm(candidate.atoms[0].term) === normalizeCompositionTerm(candidate.query);
}

function attestationMatches(attestation: TermAttestation, sense: TermSense, profile: CountryMarketProfile): boolean {
  if (attestation.country !== profile.country) return false;
  if (normalizeCompositionTerm(attestation.term) !== sense.normalizedTerm) return false;
  if (!profile.languages.includes(attestation.language)) return false;
  if (attestation.market !== profile.primaryMarket && attestation.market !== sense.market) return false;
  return true;
}

/** Determine the highest composition tier the candidate evidence supports. */
export function resolveCompositionTier(candidate: QueryCandidate, context: CompositionContext): QueryCompositionTier {
  const profile = context.profile || getCountryMarketProfile(candidate.country);
  const attestations = context.attestations || [];
  const extractedStandalone = isExtractedStandaloneCandidate(candidate);
  const generatedStandalone = isGeneratedNativeStandaloneCandidate(candidate);
  const exact = candidate.atoms.every(atom => attestations.some(attestation => attestation.kind === 'EXACT' && attestationMatches(attestation, atom.sense, profile)));
  if (exact && candidate.atoms.length > 0) return 'ATTESTED_EXACT';
  const licensed = candidate.atoms.length > 0 && candidate.atoms.every(atom =>
    profile.languages.includes(atom.sense.language)
    && (atom.sense.country === candidate.country || atom.sense.country === 'GLOBAL')
    && gateAtom(atom, extractedStandalone, generatedStandalone).eligible
  );
  if (licensed) return 'LICENSED_UNSEEN';
  return 'SPECULATIVE';
}

export interface BuildCandidateInput {
  query: string;
  country: string;
  language?: string;
  market?: string;
  atoms: Array<{ term: string; role?: QueryAtom['role']; type?: TermSense['type']; provenance?: string; country?: string; language?: string; market?: string }>;
  source: QueryCandidate['source'];
  relation?: string;
  compositionFamily?: string;
  /** Only the internal zero-atom migration bridge may use the legacy token allowance. */
  allowLegacyCompatibility?: boolean;
  /** Bounded whole-query surface produced by LLM/autocomplete generation. */
  generatedNativePhrase?: boolean;
}

/** Build a typed candidate from producer atoms, before any admission call. */
export function buildQueryCandidate(input: BuildCandidateInput): QueryCandidate {
  const profile = getCountryMarketProfile(input.country);
  const language = input.language || profile.languages[0] || 'en';
  const market = input.market || profile.primaryMarket;
  const atoms: QueryAtom[] = input.atoms.map((atom, index) => ({
    term: atom.term.normalize('NFKC').trim().replace(/\s+/gu, ' '),
    role: atom.role || (index === 0 ? 'ANCHOR' : 'MODIFIER'),
    sense: {
      term: atom.term.normalize('NFKC').trim().replace(/\s+/gu, ' '),
      normalizedTerm: normalizeCompositionTerm(atom.term),
      language: atom.language || language,
      // An atom may carry explicit licensing metadata. Without it the atom is
      // scoped to the candidate country, which is the planner's normal path.
      country: atom.country || input.country,
      market: atom.market || market,
      instrumentClass: atom.type === 'INSTRUMENT' ? 'INSTRUMENT' : 'METHOD',
      type: atom.type || 'TERMINOLOGY',
      attestationIds: [],
    },
    provenance: atom.provenance && (atom.provenance.toUpperCase() !== 'LEGACY_COMPATIBILITY' || input.allowLegacyCompatibility)
      ? atom.provenance
      : input.source,
  }));
  const tier = resolveCompositionTier({
    query: input.query,
    country: input.country,
    language,
    market,
    atoms,
    tier: 'SPECULATIVE',
    compositionFamily: input.compositionFamily || '',
    relation: input.relation,
    source: input.source,
    primaryTerm: atoms[0]?.term || input.query,
    generatedNativePhrase: input.generatedNativePhrase === true,
  }, { profile });
  return {
    query: input.query.normalize('NFKC').trim().replace(/\s+/gu, ' '),
    country: input.country,
    language,
    market,
    atoms,
    tier,
    compositionFamily: input.compositionFamily || compositionFamilyFor(atoms),
    relation: input.relation,
    source: input.source,
    primaryTerm: atoms[0]?.term || input.query,
    generatedNativePhrase: input.generatedNativePhrase === true,
  };
}

export function compositionFamilyFor(atoms: QueryAtom[]): string {
  const types = [...new Set(atoms.map(atom => atom.sense.type))].sort();
  return `family:${types.join('+') || 'EMPTY'}`;
}

export function candidateHash(candidate: QueryCandidate, tier: QueryCompositionTier = candidate.tier): string {
  return createHash('sha256').update(JSON.stringify({
    query: normalizeCompositionTerm(candidate.query),
    country: candidate.country,
    language: candidate.language,
    market: candidate.market,
    relation: candidate.relation,
    source: candidate.source,
    primaryTerm: candidate.primaryTerm,
    generatedNativePhrase: candidate.generatedNativePhrase === true,
    atoms: candidate.atoms.map(atom => ({
      term: atom.sense.normalizedTerm,
      role: atom.role,
      type: atom.sense.type,
      provenance: atom.provenance,
      country: atom.sense.country,
      language: atom.sense.language,
      market: atom.sense.market,
      instrumentClass: atom.sense.instrumentClass,
      attestationIds: [...atom.sense.attestationIds].sort(),
    })),
    tier,
    family: candidate.compositionFamily,
  })).digest('hex').slice(0, 24);
}

export interface CompositionDecision {
  eligible: boolean;
  tier: QueryCompositionTier;
  reasonCodes: string[];
}

/**
 * Validate one composition against the country/market/language contract.
 * This is a pure gate; it never spends quota or writes data.
 */
export function evaluateQueryComposition(candidate: QueryCandidate, context: CompositionContext = {}): CompositionDecision {
  const profile = context.profile || getCountryMarketProfile(candidate.country);
  const reasons: string[] = [];
  const normalized = normalizeCompositionTerm(candidate.query);
  const tokens = splitNormalizedTokens(normalized);
  // The legacy bridge is exactly one whole-query atom. A mixed candidate that
  // happens to carry a marked atom must not inherit the extended limit.
  const legacyCompatibility = candidate.atoms.length === 1
    && candidate.atoms[0].provenance === 'LEGACY_COMPATIBILITY'
    && normalizeCompositionTerm(candidate.atoms[0].term) === normalized;
  // A reviewed native phrase is a bounded whole-surface exception to the
  // three-token precision cap. It must be the entire query and a single atom;
  // using it as a modifier would otherwise smuggle an unbounded length.
  const reviewedNativePhrase = candidate.atoms.length === 1
    && isReviewedNativePhrase(normalized)
    && normalizeCompositionTerm(candidate.atoms[0].term) === normalized;
  const extractedStandalone = isExtractedStandaloneCandidate(candidate);
  const generatedStandalone = isGeneratedNativeStandaloneCandidate(candidate);

  if (!isRegisteredCountry(candidate.country)) reasons.push('UNSUPPORTED_COUNTRY');
  // Registration only proves the country is known to the fixture. Dormant
  // markets (for example Italy, Japan, Spain and the UAE) must not reach
  // selection and spend quota unless production explicitly configures them.
  if (isRegisteredCountry(candidate.country) && !isProductionConfiguredCountry(candidate.country) && !context.scopeAuthorized) {
    reasons.push('COUNTRY_NOT_PRODUCTION_CONFIGURED');
  }
  if (!normalized || tokens.length === 0) reasons.push('EMPTY_QUERY');
  const tokenLimit = legacyCompatibility
    ? LEGACY_COMPATIBILITY_TOKEN_LIMIT
    : (reviewedNativePhrase || extractedStandalone || generatedStandalone)
      ? 6
      : 3;
  if (tokens.length > tokenLimit) reasons.push('TOO_MANY_TOKENS');
  if (normalized.length > ((extractedStandalone || generatedStandalone) ? 80 : 40)) reasons.push('TOO_LONG');
  if (tokens.length === 1 && BARE_SHORT_TICKER.test(tokens[0])) reasons.push('BARE_SHORT_TICKER');
  if (candidate.atoms.length === 0) reasons.push('NO_TYPED_ATOMS');
  if (candidate.atoms.length > 3) reasons.push('TOO_MANY_ATOMS');
  if (candidate.atoms.some(atom => atom.role === 'ANCHOR') === false) reasons.push('NO_ANCHOR');
  if (new Set(candidate.atoms.map(atom => atom.role)).size === 0) reasons.push('NO_TYPED_ATOMS');

  // Market/language isolation: an atom may travel only inside its own
  // country/language profile unless it is explicitly global and script
  // compatible. No country-specific exceptions.
  if (candidate.market && !profile.markets.includes(candidate.market)) reasons.push('MARKET_MISMATCH');
  for (const atom of candidate.atoms) {
    if (atom.sense.country !== candidate.country && atom.sense.country !== 'GLOBAL') reasons.push('CROSS_COUNTRY_ATOM');
    if (!profile.languages.includes(atom.sense.language)) reasons.push('LANGUAGE_MISMATCH');
    if (!profile.languages.includes(candidate.language)) reasons.push('LANGUAGE_MISMATCH');
    if (atom.sense.market && !profile.markets.includes(atom.sense.market)) reasons.push('MARKET_MISMATCH');
    if (atom.sense.market && candidate.market && atom.sense.market !== candidate.market) reasons.push('CROSS_MARKET_ATOM');
    const gate = gateAtom(atom, extractedStandalone, generatedStandalone);
    if (!gate.eligible) reasons.push(...gate.reasons.map(reason => `TERM_${reason.toUpperCase().replace(/-/g, '_')}`));
  }

  // Ambiguous instrument pairs (`OBX ES`) need an explicit market/relation
  // qualifier; short polysemous surfaces never combine by adjacency alone.
  const instrumentAtoms = candidate.atoms.filter(atom => atom.sense.type === 'INSTRUMENT' || BARE_SHORT_TICKER.test(queryCompositionTokens(atom.term)[0] || ''));
  if (instrumentAtoms.length >= 2 && !LICENSED_RELATIONS.has(String(candidate.relation || '').toUpperCase())) {
    reasons.push('AMBIGUOUS_INSTRUMENT_PAIR');
  }
  if (candidate.relation && !LICENSED_RELATIONS.has(candidate.relation.toUpperCase())) reasons.push('UNLICENSED_RELATION');

  if (context.history && isSemanticDuplicate(candidate.query, context.history, candidate.country, context.semanticCache)) reasons.push('SEMANTIC_DUPLICATE');

  const resolvedTier = resolveCompositionTier(candidate, { ...context, profile });
  if (resolvedTier === 'SPECULATIVE') reasons.push('SPECULATIVE_EVIDENCE_ONLY');
  // Tier fields are derived, never trusted from a producer-supplied label.
  // The gate is pure, so the derived tier is returned to the caller rather
  // than written back onto the caller's candidate.

  return {
    eligible: reasons.length === 0,
    tier: resolvedTier,
    reasonCodes: [...new Set(reasons)],
  };
}

/** Admit a candidate and return the durable, execution-revalidatable record. */
export function admitQueryCandidate(candidate: QueryCandidate, context: CompositionContext = {}): QueryAdmission {
  const decision = evaluateQueryComposition(candidate, context);
  return {
    version: QUERY_ADMISSION_VERSION,
    candidateHash: candidateHash(candidate, decision.tier),
    eligible: decision.eligible,
    tier: decision.tier,
    reasonCodes: decision.reasonCodes,
    compositionFamily: candidate.compositionFamily,
    country: candidate.country,
    language: candidate.language,
    market: candidate.market,
    source: candidate.source,
    admittedAt: context.now || new Date().toISOString(),
    policyVersions: {
      composition: QUERY_COMPOSITION_VERSION,
      admission: QUERY_ADMISSION_VERSION,
      ...(context.policyVersions || {}),
    },
  };
}

/** Execution-time revalidation: policy/term/registry drift invalidates admission. */
export function revalidateAdmission(
  stored: QueryAdmission,
  currentCandidate: QueryCandidate,
  context: CompositionContext = {},
): QueryAdmission {
  const fresh = admitQueryCandidate(currentCandidate, context);
  // `SEMANTIC_DUPLICATE` depends on history that the execution-time gate does
  // not load. Without a history argument, re-admitting would silently erase a
  // stored duplicate rejection; preserve it (fail closed) until a caller
  // explicitly rechecks against current history.
  const storedDuplicateRejected = stored.eligible === false
    && (stored.reasonCodes || []).includes('SEMANTIC_DUPLICATE');
  const historyChecked = context.history !== undefined;
  const preserveDuplicateRejection = storedDuplicateRejected && !historyChecked;
  const drift = fresh.candidateHash !== stored.candidateHash
    || stored.eligible !== fresh.eligible
    || Object.entries(fresh.policyVersions).some(([key, version]) => stored.policyVersions[key] !== version);
  if (!drift && !preserveDuplicateRejection) return { ...stored, admittedAt: fresh.admittedAt };
  return {
    ...fresh,
    eligible: fresh.eligible && !preserveDuplicateRejection,
    reasonCodes: [...new Set([
      ...fresh.reasonCodes,
      ...(preserveDuplicateRejection ? ['SEMANTIC_DUPLICATE'] : []),
      'STALE_ADMISSION_REVALIDATED',
    ])],
  };
}
