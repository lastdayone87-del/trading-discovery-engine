import { EvidenceCollectionReport, EvidenceItem, EvidenceProvider, LayeredKnowledgeContext, ProviderExecutionReport, RawChannelInput, VerificationDecision, ScoringEngineConfig } from './types';
import { getLayeredKnowledgeContext, LANGUAGE_KNOWLEDGE_PACKS } from './knowledgePacks';
import { ChannelMetadataProvider } from './providers/ChannelMetadataProvider';
import { VideoMetadataProvider } from './providers/VideoMetadataProvider';
import { ExternalLinkProvider } from './providers/ExternalLinkProvider';
import { CountryKnowledgeProvider } from './providers/CountryKnowledgeProvider';
import { GeminiSemanticProvider, attachSemanticEvaluationBudget, isSemanticAttemptBudgetError, isSemanticGlobalAttemptBudgetError, semanticGlobalAttemptBudget, SEMANTIC_ATTEMPT_BUDGET_REASON, SEMANTIC_PROVIDER_BUDGET_REASON } from './providers/GeminiSemanticProvider';
import { GroqSemanticProvider, shouldUseGroqSemantic } from './providers/GroqSemanticProvider';
import { GeminiFreeSemanticProvider, shouldUseGeminiFreeSemantic } from './providers/GeminiFreeSemanticProvider';
import { DiscordProvider } from './providers/DiscordProvider';
import { MultilingualContextProvider } from './providers/MultilingualContextProvider';
import { ConfigurableWeightedStrategy } from './scoringEngine';
import { evaluateClassificationStages } from './stagedClassification';
import { buildCanonicalEvidenceCorpus, validateEvidenceProvenance } from './canonicalEvidencePlane';
import { contentLanguagePacks } from './multilingualTerminology';
import { buildContextualComposition, isThinRetrievalComposition } from './contextualComposition';
import { assessRecognitionState } from './recognitionState';
import { hasCreatorLevelSemanticUnrelatedNegative } from './negativeEvidenceRole';
import type { ContextualCompositionReport } from './contextualComposition';
import type { RecognitionAssessment } from './recognitionState';
import { hasMeaningfulCreatorFields } from './creatorText';
import { evaluateSemanticPrefilter, semanticPrefilterInputFromRaw, semanticPrefilterMode } from '../semanticPrefilter';
import { createHash } from 'node:crypto';

/**
 * Parse a positive finite millisecond budget. Non-numeric, zero/negative and
 * non-finite values fall back to the stage default instead of producing NaN,
 * which `deadlineRace` would treat as an unbounded deadline.
 */
function semanticBudgetMs(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function safeProviderFailureReasonCodes(err: any, timeout: boolean): string[] {
  const errorClass = String(err?.errorClass || '');
  const status = Number(err?.status || err?.code || 0);
  // C4 error taxonomy: auth/permission/model failures are distinct from a
  // generic permanent input failure so operators can route them correctly.
  const taxonomy = status === 401 ? 'PROVIDER_AUTH_FAILED'
    : status === 403 ? 'PROVIDER_PERMISSION_DENIED'
    : status === 404 ? 'PROVIDER_MODEL_NOT_FOUND'
    : null;
  const primary = taxonomy || (timeout || errorClass === 'TIMEOUT' ? 'PROVIDER_TIMEOUT'
    : errorClass === 'RATE_LIMIT' ? 'PROVIDER_RATE_LIMIT'
    : errorClass === 'PERMANENT_INPUT' ? 'PROVIDER_PERMANENT_INPUT'
    : errorClass === 'CANCELLED' ? 'PROVIDER_CANCELLED'
    : errorClass === 'CREDENTIALS_EXHAUSTED' ? 'PROVIDER_CREDENTIALS_EXHAUSTED'
    : errorClass === 'TRANSIENT' ? 'PROVIDER_TRANSIENT_FAILURE'
    : 'PROVIDER_EXECUTION_FAILED');
  const providerReasons = Array.isArray(err?.providerReasons)
    ? err.providerReasons.map(String).filter((value: string) => /^[A-Z0-9_.:-]{1,80}$/.test(value)).slice(0, 6)
    : [];
  return [primary, ...providerReasons.filter((value: string) => value !== primary)];
}

function deadlineRace<T>(promise: Promise<T>, deadlineAtMs: number | undefined, onTimeout?: () => void): Promise<T> {
  if (deadlineAtMs == null || !Number.isFinite(deadlineAtMs)) return promise;
  const timeoutError = () => Object.assign(new Error('Semantic attempt deadline exceeded.'), { errorClass: 'TIMEOUT', retryable: true });
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) {
    // The caller still receives a timeout, but the provider promise may start
    // or reject later (for example after the abort we are about to give it).
    // Subscribe to it so a late rejection is never unhandled.
    promise.catch(() => {});
    onTimeout?.();
    return Promise.reject(timeoutError());
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      // The provider may continue running for the full provider deadline
      // unless it receives the cancellation. Abort it before starting the
      // fallback so a timed-out request cannot keep spending quota.
      onTimeout?.();
      reject(timeoutError());
    }, remainingMs);
    timer.unref?.();
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

const SEMANTIC_PROVIDER_NAMES = ['gemini_semantic', 'groq_semantic', 'gemini_free_semantic'] as const;
type SemanticProviderName = typeof SEMANTIC_PROVIDER_NAMES[number];

function isSemanticProviderName(name: string): name is SemanticProviderName {
  return (SEMANTIC_PROVIDER_NAMES as readonly string[]).includes(name);
}

/**
 * Ordered semantic provider chain for one evaluation. The configured primary
 * (current selection semantics, unchanged) runs first; when it is
 * unconfigured or fails, the remaining keyed providers are tried in a fixed
 * resilience order (Groq, then free-tier Gemini) so a single provider outage
 * cannot stall classification. An explicit SEMANTIC_PROVIDER_FORCE_GEMINI
 * pins Gemini-only behavior and disables fallback. Pure function of env for
 * testability; key presence is checked per provider at execution.
 */
export function resolveSemanticProviderChain(
  primaryName: string,
  env: NodeJS.ProcessEnv = process.env
): SemanticProviderName[] {
  const chain: SemanticProviderName[] = isSemanticProviderName(primaryName) ? [primaryName] : [];
  if (env.SEMANTIC_PROVIDER_FORCE_GEMINI === 'true') return chain;
  const probe = (name: SemanticProviderName, selectorEnv: NodeJS.ProcessEnv): boolean => {
    if (chain.includes(name)) return false;
    if (name === 'groq_semantic') return shouldUseGroqSemantic(selectorEnv);
    if (name === 'gemini_free_semantic') return shouldUseGeminiFreeSemantic(selectorEnv);
    return false;
  };
  if (probe('groq_semantic', { ...env, SEMANTIC_PROVIDER: 'groq' })) chain.push('groq_semantic');
  if (probe('gemini_free_semantic', { ...env, SEMANTIC_PROVIDER: 'gemini-free' })) chain.push('gemini_free_semantic');
  return chain;
}

type SemanticChainResult = {
  items: EvidenceItem[];
  reports: ProviderExecutionReport[];
};

/**
 * Execute an ordered semantic chain. Stops at the first provider that
 * returns a verdict — including abstention, which is a valid model verdict,
 * never a reason to shop for a second opinion. Unconfigured providers are
 * skipped silently; failed providers are recorded and the next keyed
 * provider is tried. Never throws: total provider outage degrades to empty
 * evidence with FAILED reports, exactly as a single-provider failure does.
 */
const semanticChainInFlight = new Map<string, { promise: Promise<SemanticChainResult>; deadlineAtMs?: number }>();

function semanticChainFlightKey(
  candidates: EvidenceProvider[],
  input: RawChannelInput,
  options: { deadlineAtMs?: number; attemptTimeoutMs?: number } = {},
): string {
  // Every classification-relevant field participates: coalescing evaluations
  // that [[differ]] in playlists/transcripts/links/languages — or that carry
  // incompatible deadlines (Stage 0 2.5s vs enrichment 15s) — would return
  // evidence computed from the wrong inputs under the wrong budget.
  const deadlineBucket = options.deadlineAtMs != null
    ? Math.ceil(Math.max(0, options.deadlineAtMs - Date.now()) / 250)
    : null;
  return createHash('sha256').update(JSON.stringify([
    candidates.map(provider => provider.name),
    input.channel_id || '',
    input.channel_name || '',
    input.description || '',
    input.video_titles || [],
    input.video_descriptions || [],
    (input.videos || []).map(video => [video.id || '', video.title || '', video.description || '']),
    (input.playlists || []).map(playlist => [playlist.name || '', playlist.description || '']),
    input.pinned_comment || '',
    (input.transcript_excerpts || []).map(excerpt => excerpt.text || ''),
    (input.visual_evidence || []).map(visual => visual.description || ''),
    input.external_links || [],
    (input.detected_languages || []).map(language => [language.language, language.confidence ?? null, language.field || '']),
    input.topic_details ?? null,
    input.location_tag || '',
    input.discord_invite || '',
    (input as any).search_match_context ?? null,
    input.country || '',
    input.enrichment_stage || 0,
    options.attemptTimeoutMs ?? null,
    deadlineBucket,
  ])).digest('hex');
}

/**
 * Single-flight coalescing: concurrent evaluations of identical evidence
 * (e.g. admission and pipeline overlapping) share one provider chain run
 * instead of paying twice. Sequential duplicates still resolve via the
 * semantic result cache inside each provider.
 */

function withCallerDeadline<T>(promise: Promise<T>, deadlineAtMs?: number): Promise<T> {
  if (deadlineAtMs == null) return promise;
  const remaining = deadlineAtMs - Date.now();
  if (remaining <= 0) {
    return Promise.reject(Object.assign(new Error('Semantic chain deadline exceeded for coalesced caller.'), { errorClass: 'TIMEOUT' }));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Semantic chain deadline exceeded for coalesced caller.'), { errorClass: 'TIMEOUT' })), remaining);
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

export async function executeSemanticChain(
  candidates: EvidenceProvider[],
  input: RawChannelInput,
  knowledgeContext: LayeredKnowledgeContext,
  options: { deadlineAtMs?: number; attemptTimeoutMs?: number } = {}
): Promise<SemanticChainResult> {
  const key = semanticChainFlightKey(candidates, input, options);
  const existing = semanticChainInFlight.get(key);
  // Skip joining when the in-flight run's deadline differs materially from
  // this caller's: the shared run would abort at the earlier deadline.
  const deadlinesCompatible = !existing
    || (existing.deadlineAtMs == null && options.deadlineAtMs == null)
    || (existing.deadlineAtMs != null && options.deadlineAtMs != null
      && Math.abs(existing.deadlineAtMs - options.deadlineAtMs) <= 250);
  if (existing && deadlinesCompatible) {
    const shared = await withCallerDeadline(existing.promise, options.deadlineAtMs);
    return structuredClone(shared);
  }
  const pending = executeSemanticChainInternal(candidates, input, knowledgeContext, options);
  if (!existing) semanticChainInFlight.set(key, { promise: pending, deadlineAtMs: options.deadlineAtMs });
  try {
    return await pending;
  } finally {
    if (semanticChainInFlight.get(key)?.promise === pending) semanticChainInFlight.delete(key);
  }
}

async function executeSemanticChainInternal(
  candidates: EvidenceProvider[],
  input: RawChannelInput,
  knowledgeContext: LayeredKnowledgeContext,
  options: { deadlineAtMs?: number; attemptTimeoutMs?: number } = {}
): Promise<SemanticChainResult> {
  const items: EvidenceItem[] = [];
  const reports: SemanticChainResult['reports'] = [];
  // Global per-evaluation attempt budget shared by every provider/route in
  // this chain (gateway). Per-provider caps still apply inside each provider;
  // only global exhaustion stops the chain.
  const globalLimit = semanticGlobalAttemptBudget();
  attachSemanticEvaluationBudget(input, {
    remaining: globalLimit,
    limit: globalLimit,
  });
  let priorFailed = false;
  for (const provider of candidates) {
    const started = Date.now();
    if (options.deadlineAtMs != null && Date.now() >= options.deadlineAtMs) {
      reports.push({ provider: provider.name, availability: 'UNAVAILABLE', evidenceCount: 0,
        outcome: 'SUPPRESSED_BY_POLICY', reasonCodes: ['SEMANTIC_CHAIN_DEADLINE_EXCEEDED'], durationMs: 0 });
      continue;
    }
    const declared = provider.availability?.(input) || { availability: 'AVAILABLE' as const };
    if (declared.availability === 'NOT_APPLICABLE') {
      reports.push({ provider: provider.name, availability: 'NOT_APPLICABLE', evidenceCount: 0,
        outcome: 'NOT_APPLICABLE', reasonCodes: ['PROVIDER_INPUT_NOT_APPLICABLE'], reason: (declared as { reason?: string }).reason, durationMs: Date.now() - started });
      return { items, reports };
    }
    if (declared.availability !== 'AVAILABLE') {
      reports.push({ provider: provider.name, availability: 'UNAVAILABLE', evidenceCount: 0,
        outcome: 'UNAVAILABLE_CONFIGURATION', reasonCodes: ['PROVIDER_CONFIGURATION_UNAVAILABLE'], reason: (declared as { reason?: string }).reason, durationMs: Date.now() - started });
      continue;
    }
    try {
      const attemptDeadline = options.attemptTimeoutMs != null
        ? Math.min(options.deadlineAtMs ?? Number.POSITIVE_INFINITY, Date.now() + options.attemptTimeoutMs)
        : options.deadlineAtMs;
      const attemptController = new AbortController();
      const collected = await deadlineRace(
        provider.collectEvidence(input, knowledgeContext, attemptController.signal),
        attemptDeadline,
        () => attemptController.abort(Object.assign(new Error('Semantic attempt deadline exceeded.'), { errorClass: 'TIMEOUT', retryable: true })),
      );
      const abstention = collected.find(item => item.category === 'SEMANTIC_ABSTENTION');
      const semanticReasons = abstention?.provenance?.semantic?.reasonCodes || [];
      const unsupported = semanticReasons.some(code => /UNSUPPORTED_LANGUAGE|LANGUAGE.*UNSUPPORTED/.test(code));
      const extraCodes = priorFailed ? ['SEMANTIC_FALLBACK_SUCCEEDED'] : [];
      reports.push({ provider: provider.name, availability: 'AVAILABLE', evidenceCount: collected.filter(item => item.rawMatches.length > 0).length,
        outcome: abstention ? (unsupported ? 'ABSTAINED_UNSUPPORTED_LANGUAGE' : 'ABSTAINED_LOW_CONFIDENCE') : collected.length ? 'EXECUTED_WITH_EVIDENCE' : 'EXECUTED_NO_MATCH',
        reasonCodes: [...(abstention ? semanticReasons : [collected.length ? 'PROVIDER_EVIDENCE_EMITTED' : 'PROVIDER_NO_GOVERNED_MATCH']), ...extraCodes], durationMs: Date.now() - started });
      return { items: collected, reports };
    } catch (err: any) {
      console.warn(`[EvidenceEngine] Semantic provider ${provider.name} error:`, err?.message || err);
      const timeout = err?.errorClass === 'TIMEOUT' || /timeout|timed out|abort/i.test(String(err?.message || err));
      // Preserve the failed quota-organization (when the provider error
      // carries one) so retry scheduling can align with that account's
      // cooldown. Omitted when absent to keep report shapes stable.
      const failedOrg = [ (err as { groqOrg?: unknown })?.groqOrg, (err as { geminiOrg?: unknown })?.geminiOrg ]
        .map(value => String(value || '').trim()).find(Boolean);
      // The provider boundary marks a real upstream quota/credential failure
      // with the circuit reset time. Preserve it so the operational wrapper and
      // decideJobFailure can park without consuming the generic retry budget.
      const providerCapacityExhausted = (err as { providerCapacityExhausted?: unknown })?.providerCapacityExhausted === true;
      const capacityRetryAt = Number((err as { retryAt?: unknown })?.retryAt);
      const globalBudgetExhausted = isSemanticGlobalAttemptBudgetError(err);
      const anyBudgetExhausted = isSemanticAttemptBudgetError(err);
      reports.push({ provider: provider.name, availability: 'FAILED', evidenceCount: 0,
        outcome: timeout ? 'FAILED_TIMEOUT' : 'FAILED_PROVIDER',
        reasonCodes: anyBudgetExhausted
          ? [...new Set([...safeProviderFailureReasonCodes(err, timeout),
              globalBudgetExhausted ? SEMANTIC_ATTEMPT_BUDGET_REASON : SEMANTIC_PROVIDER_BUDGET_REASON])]
          : safeProviderFailureReasonCodes(err, timeout),
        // Keep the report to the error class; raw provider SDK messages can
        // carry request details and remain on the existing log line only.
        reason: `Provider failure (${String(err?.errorClass || 'UNKNOWN')}).`,
        durationMs: Date.now() - started,
        ...(failedOrg ? { orgId: failedOrg } : {}),
        ...(providerCapacityExhausted
          ? {
              providerCapacityExhausted: true,
              ...(Number.isFinite(capacityRetryAt) && capacityRetryAt > Date.now() ? { retryAt: capacityRetryAt } : {}),
            }
          : {}) });
      // Global gateway budget: stop the chain instead of spending the next
      // provider's quota on an evaluation that already exhausted the global
      // budget. A per-provider cap alone advances to the next provider, which
      // spends from the same remaining global budget.
      if (globalBudgetExhausted) return { items, reports };
      priorFailed = true;
    }
  }
  return { items, reports };
}

export class EvidenceBasedTradingEngine {
  private providers: EvidenceProvider[];
  private decisionStrategy: ConfigurableWeightedStrategy;

  constructor(customProviders?: EvidenceProvider[], customConfig?: Partial<ScoringEngineConfig>) {
    this.providers = customProviders || [
      new ChannelMetadataProvider(),
      new VideoMetadataProvider(),
      new ExternalLinkProvider(),
      new CountryKnowledgeProvider(),
      new MultilingualContextProvider(),
      new GeminiSemanticProvider(),
      new DiscordProvider()
    ];
    this.decisionStrategy = new ConfigurableWeightedStrategy(customConfig);
  }

  public async evaluateChannel(input: RawChannelInput, options: { semanticMode?: 'ON' | 'OFF' } = {}): Promise<VerificationDecision> {
    // Accept the field-aware schema while retaining the legacy parallel arrays at
    // the provider boundary during the migration.
    input = {
      ...input,
      video_titles: input.video_titles?.length ? input.video_titles : input.videos?.map(video => video.title),
      video_descriptions: input.video_descriptions?.length ? input.video_descriptions : input.videos?.map(video => video.description || ''),
      external_links: input.external_links?.length ? input.external_links : input.external_link_details?.map(link => link.url)
    };
    input.evidence_corpus=buildCanonicalEvidenceCorpus(input);
    const country = input.country || 'UNKNOWN';
    const knowledgeContext = getLayeredKnowledgeContext(country);
    const routedCodes=contentLanguagePacks(input,knowledgeContext).map(pack=>pack.languageCode);
    knowledgeContext.languageKnowledgePacks=[...new Map([...(knowledgeContext.languageKnowledgePacks||[]),...routedCodes.map(code=>LANGUAGE_KNOWLEDGE_PACKS[code]||{languageCode:code,languageName:code,positiveTerms:[],negativeTerms:[],commonPhrases:[]})].map(pack=>[pack.languageCode,pack])).values()];

    // C5 composition is deterministic and computed before any provider runs,
    // so C6 can skip semantic work for decisive/query-only candidates.
    const composition = buildContextualComposition(input, knowledgeContext);

    // Collect evidence from all independent providers in parallel. Semantic
    // routing is resolved per evaluation (not at construction) so
    // SEMANTIC_PROVIDER / SEMANTIC_PROVIDER_FORCE_GEMINI take effect without
    // a restart; default (unset) keeps Gemini exactly as before.
    // SEMANTIC_PROVIDER names a single provider, so the gemini-free and groq
    // selectors are mutually exclusive by construction; neither is a fallback
    // for the other.
    const providers = shouldUseGeminiFreeSemantic()
      ? this.providers.map(provider => provider.name === 'gemini_semantic' ? new GeminiFreeSemanticProvider() : provider)
      : shouldUseGroqSemantic()
      ? this.providers.map(provider => provider.name === 'gemini_semantic' ? new GroqSemanticProvider() : provider)
      : this.providers;
    // Semantic providers run as an ordered resilience chain (configured
    // primary, then keyed fallbacks) rather than a single slot: one provider
    // outage must not stall classification. Deterministic providers keep the
    // existing parallel fan-out, untouched. SEMANTIC_PROVIDER_FORCE_GEMINI is
    // an operational safety switch: it pins Gemini-only execution, so a
    // custom Groq/free-tier primary is replaced (never executed) and no
    // fallback chain is built.
    const forceGeminiOnly = process.env.SEMANTIC_PROVIDER_FORCE_GEMINI === 'true';
    const semanticPrimary = forceGeminiOnly
      ? (providers.find(provider => provider.name === 'gemini_semantic') || new GeminiSemanticProvider())
      : providers.find(provider => isSemanticProviderName(provider.name));
    const deterministicProviders = providers.filter(provider => !isSemanticProviderName(provider.name));
    const semanticChain: EvidenceProvider[] = semanticPrimary
      ? [semanticPrimary, ...resolveSemanticProviderChain(semanticPrimary.name)
          .filter(name => name !== semanticPrimary.name)
          .map(name => name === 'groq_semantic' ? new GroqSemanticProvider() : new GeminiFreeSemanticProvider())]
      : [];

    // A provider object in the chain is not proof of configuration: the
    // default Gemini provider remains present without an API key.
    const semanticMode = options.semanticMode === 'OFF' ? 'OFF' : 'ON';
    const semanticAvailable = semanticMode === 'ON' && semanticChain.some(provider =>
      (provider.availability?.(input) || { availability: 'AVAILABLE' as const }).availability === 'AVAILABLE');
    const decisionConfig = this.decisionStrategy.policyConfig();

    const runProvider = async (provider: EvidenceProvider) => {
      const started = Date.now();
      const declared = provider.availability?.(input) || { availability: 'AVAILABLE' as const };
      if (declared.availability !== 'AVAILABLE') {
        return { items: [] as EvidenceItem[], report: { provider: provider.name, availability: declared.availability, evidenceCount: 0,
          outcome: declared.availability === 'NOT_APPLICABLE' ? 'NOT_APPLICABLE' as const : 'UNAVAILABLE_CONFIGURATION' as const,
          reasonCodes: [declared.availability === 'NOT_APPLICABLE' ? 'PROVIDER_INPUT_NOT_APPLICABLE' : 'PROVIDER_CONFIGURATION_UNAVAILABLE'], reason: declared.reason, durationMs: Date.now()-started } };
      }
      try {
        const items = await provider.collectEvidence(input, knowledgeContext);
        const abstention=items.find(item=>item.category==='SEMANTIC_ABSTENTION');
        const semanticReasons=abstention?.provenance?.semantic?.reasonCodes || [];
        const unsupported=semanticReasons.some(code=>/UNSUPPORTED_LANGUAGE|LANGUAGE.*UNSUPPORTED/.test(code));
        return { items, report: { provider: provider.name, availability: 'AVAILABLE' as const, evidenceCount: items.filter(item=>item.rawMatches.length>0).length,
          outcome: abstention ? (unsupported ? 'ABSTAINED_UNSUPPORTED_LANGUAGE' as const : 'ABSTAINED_LOW_CONFIDENCE' as const) : items.length ? 'EXECUTED_WITH_EVIDENCE' as const : 'EXECUTED_NO_MATCH' as const,
          reasonCodes: abstention ? semanticReasons : [items.length ? 'PROVIDER_EVIDENCE_EMITTED' : 'PROVIDER_NO_GOVERNED_MATCH'], durationMs:Date.now()-started } };
      } catch (err: any) {
        console.warn(`[EvidenceEngine] Provider ${provider.name} error:`, err?.message || err);
        const timeout=err?.errorClass==='TIMEOUT'||/timeout|timed out|abort/i.test(String(err?.message||err));
        const errorClass=String(err?.errorClass||'UNKNOWN');
        return { items: [] as EvidenceItem[], report: { provider: provider.name, availability: 'FAILED' as const, evidenceCount: 0,
          outcome:timeout?'FAILED_TIMEOUT' as const:'FAILED_PROVIDER' as const,
          reasonCodes:safeProviderFailureReasonCodes(err,timeout),
          // Keep the report to the error class; the raw provider/SDK message
          // stays on the log line above and can carry request details.
          reason:`Provider failure (${errorClass}).`,durationMs:Date.now()-started } };
      }
    };

    const buildCollection = (results: Array<{ items: EvidenceItem[]; report: EvidenceCollectionReport['providers'][number] }>, evidence: EvidenceItem[]): EvidenceCollectionReport => {
      const provenanceErrors=validateEvidenceProvenance(evidence);
      const fieldsPresent = [
        input.channel_name?.trim() && 'channel_name', input.description?.trim() && 'description',
        input.video_titles?.length && 'video_titles', input.video_descriptions?.length && 'video_descriptions',
        input.external_links?.length && 'external_links', input.location_tag?.trim() && 'location_tag', input.discord_invite && 'discord_invite'
        , input.playlists?.length && 'playlists', input.detected_languages?.length && 'detected_languages'
        , input.transcript_excerpts?.length && 'transcript_excerpts', input.visual_evidence?.length && 'visual_evidence'
        , input.pinned_comment?.trim() && 'pinned_comment', input.activity_metadata && 'activity_metadata'
      ].filter(Boolean) as string[];
      const sparseMetadata = !input.description?.trim() && !(input.video_titles?.length) && !(input.video_descriptions?.length) && !(input.external_links?.length);
      const degraded = results.some(result => result.report.availability === 'FAILED');
      const explicitNegative = evidence.some(item => item.polarity === 'NEGATIVE' && item.category !== 'MULTI_VIDEO_CONSISTENCY');
      const substantiveEvidence=evidence.some(item=>item.rawMatches.length>0&&item.category!=='SEMANTIC_ABSTENTION');
      // Terminal negative decisions require creator-level coverage or independent
      // underlying observations. Multiple providers interpreting the same document
      // remain one observation and cannot manufacture rejection sufficiency.
      const negativeFields=evidence.filter(item=>item.polarity==='NEGATIVE').flatMap(item=>item.provenance?.fields||[]);
      const negativeObservationKeys=new Set(negativeFields.map(field=>field.sourceFamilyId||`${field.field}:${field.sourceId||field.index||''}`));
      const negativeSourceFamilies=new Set(negativeFields.map(field=>field.sourceFamilyId).filter((value):value is string=>!!value));
      // A governed top-tier semantic `UNRELATED` verdict that cites the creator
      // bio is creator-level evidence in its own right. Bio length is not a
      // reliable proxy for attribution quality: a short real bio is still
      // creator-owned evidence, while a long unrelated bio does not by itself
      // make a non-semantic observation terminal.
      const semanticCreatorLevelNegative = hasCreatorLevelSemanticUnrelatedNegative(evidence, input);
      const legacyCreatorLevelCoverage = (input.description?.trim().length || 0) >= 40 && negativeFields.some(field => field.field === 'channel_bio');
      // Prefilter v3 Tier A: explicit unrelated domain with sufficient creator
      // evidence and no narrow trading signal is creator-level negative
      // coverage in its own right, so deterministic negative evidence can
      // terminate without spending semantic quota.
      const prefilterTierA = (() => {
        try {
          // Mode-gated: Tier-A creator-level coverage is an enforcement effect
          // and must never apply in off/shadow modes. It also requires real
          // deterministic negative evidence — a prefilter hit alone is routing,
          // not evidence of non-trading focus.
          if (semanticPrefilterMode(process.env) !== 'enforce') return false;
          if (!evidence.some(item => !isSemanticProviderName(item.source) && item.polarity === 'NEGATIVE' && (item.provenance?.fields?.length || 0) > 0)) return false;
          const decision = evaluateSemanticPrefilter(semanticPrefilterInputFromRaw(input), Date.now(), process.env);
          return decision.disposition === 'WITHHOLD_SEMANTIC' && decision.reasonCodes.includes('PREFILTER_TIER_A');
        } catch (err: any) { console.warn('[EvidenceEngine] Prefilter Tier-A evaluation failed:', err?.message || err); return false; }
      })();
      const creatorLevelCoverage = semanticCreatorLevelNegative || legacyCreatorLevelCoverage || prefilterTierA;
      const independentNegativeSupport=negativeObservationKeys.size>=2&&(negativeSourceFamilies.size>=2||new Set(negativeFields.map(field=>field.field==='video_title'||field.field==='video_description'?`video:${field.sourceId||field.index}`:field.field)).size>=2);
      const terminalNegativeSufficiency={status:creatorLevelCoverage||independentNegativeSupport?'SUFFICIENT' as const:'INSUFFICIENT' as const,creatorLevelCoverage,independentSourceFamilies:negativeSourceFamilies.size,independentObservations:negativeObservationKeys.size,reasonCodes:semanticCreatorLevelNegative?['SEMANTIC_CREATOR_LEVEL_NEGATIVE']:prefilterTierA?['PREFILTER_TIER_A_CREATOR_LEVEL_COVERAGE']:creatorLevelCoverage?['CREATOR_LEVEL_NEGATIVE_COVERAGE']:independentNegativeSupport?['INDEPENDENT_NEGATIVE_SUPPORT']:['TERMINAL_NEGATIVE_EVIDENCE_INSUFFICIENT']};
      // C3: provider coverage, a populated field or a long bio never suffices
      // on its own. Only a real evidence item, or an explicit creator-level
      // negative, can make the collection SUFFICIENT.
      const sufficiency = fieldsPresent.length === 0 ? 'MISSING' : (substantiveEvidence || (explicitNegative && terminalNegativeSufficiency.status === 'SUFFICIENT')) ? 'SUFFICIENT' : 'INSUFFICIENT';
      const reasonCodes = [
        sparseMetadata && 'SPARSE_METADATA', degraded && 'PROVIDER_COVERAGE_DEGRADED',
        sufficiency === 'MISSING' && 'NO_CLASSIFIABLE_METADATA',
        sufficiency === 'INSUFFICIENT' && 'INSUFFICIENT_CLASSIFICATION_EVIDENCE',
        sufficiency === 'INSUFFICIENT' && degraded && 'DEGRADED_INSUFFICIENT',
        isThinRetrievalComposition(input, composition) && 'THIN_RETRIEVAL_CONTEXT',
        ...provenanceErrors
      ].filter(Boolean) as string[];
      return { sufficiency, sparseMetadata, degraded, fieldsPresent, reasonCodes, providers: results.map(result => result.report), terminalNegativeSufficiency };
    };

    const deterministicResults = await Promise.all(deterministicProviders.map(runProvider));
    const preliminaryEvidence = deterministicResults.flatMap(result => result.items);
    const preliminaryCollection = buildCollection(deterministicResults, preliminaryEvidence);
    const preliminaryStages = evaluateClassificationStages(input, preliminaryEvidence, preliminaryCollection, composition);
    // Creator context means actual creator-owned material. Activity metadata,
    // country, language hints, subscriber counts, the channel title, Discord
    // invites and search-match context are retrieval/platform facts and must
    // never make an otherwise empty channel eligible for semantic judgment.
    const hasCreatorContext = hasMeaningfulCreatorFields(input);
    const preliminaryRecognition = assessRecognitionState({
      composition,
      evidence: preliminaryEvidence,
      collection: preliminaryCollection,
      lifecycleAction: preliminaryStages.lifecycleAction,
      semanticAvailable,
      hasCreatorContext,
      staged: preliminaryStages,
      minimumPositiveWeightTrading: decisionConfig.minimumPositiveWeightTrading,
      minimumTradingScore: decisionConfig.minimumTradingScore,
    });

    let semanticResult: SemanticChainResult = { items: [], reports: [] };
    const shouldRunSemantic = semanticAvailable
      && hasCreatorContext
      && preliminaryRecognition.semanticPolicy !== 'SKIP'
      && preliminaryRecognition.semanticPolicy !== 'NONE';
    if (shouldRunSemantic) {
      // C4 bounded semantic mechanics: deterministic evidence has already
      // decided everything decisive; ambiguous candidates get a short race.
      // Stage 0 recognition uses a 2.5s aggregate / 2s attempt budget.
      const stage0 = Number(input.enrichment_stage || 0) === 0;
      const aggregateBudgetMs = semanticBudgetMs(process.env.SEMANTIC_CHAIN_DEADLINE_MS, stage0 ? 2500 : 15000);
      const attemptBudgetMs = semanticBudgetMs(process.env.SEMANTIC_ATTEMPT_TIMEOUT_MS, stage0 ? 2000 : 10000);
      semanticResult = await executeSemanticChain(semanticChain, input, knowledgeContext, {
        deadlineAtMs: Date.now() + Math.max(1, aggregateBudgetMs),
        attemptTimeoutMs: Math.max(1, attemptBudgetMs),
      });
    } else if (semanticMode === 'OFF') {
      // Deterministic-only admission evaluation: the semantic route is
      // deliberately suppressed, never marked as a provider/configuration
      // failure.
      semanticResult.reports = semanticChain.map(provider => ({
        provider: provider.name,
        availability: 'UNAVAILABLE' as const,
        evidenceCount: 0,
        outcome: 'SUPPRESSED_BY_POLICY' as const,
        reasonCodes: ['DETERMINISTIC_ONLY'],
      }));
    } else if (!semanticAvailable && semanticChain.length > 0) {
      // Configuration absence is not a policy skip. Keep each provider
      // visible with its declared state so operators can distinguish an
      // unconfigured chain from a deterministic decision or provider failure.
      semanticResult.reports = semanticChain.map(provider => {
        const declared = provider.availability?.(input) || { availability: 'AVAILABLE' as const };
        const notApplicable = declared.availability === 'NOT_APPLICABLE';
        return {
          provider: provider.name,
          availability: notApplicable ? 'NOT_APPLICABLE' as const : 'UNAVAILABLE' as const,
          evidenceCount: 0,
          outcome: notApplicable ? 'NOT_APPLICABLE' as const : 'UNAVAILABLE_CONFIGURATION' as const,
          reasonCodes: [notApplicable ? 'PROVIDER_INPUT_NOT_APPLICABLE' : 'PROVIDER_CONFIGURATION_UNAVAILABLE'],
          reason: (declared as { reason?: string }).reason,
        };
      });
    } else {
      semanticResult.reports = preliminaryRecognition.semanticSkippedReason
        ? [{ provider: semanticChain[0]?.name || 'gemini_semantic', availability: 'UNAVAILABLE', evidenceCount: 0, outcome: 'SUPPRESSED_BY_POLICY', reasonCodes: [preliminaryRecognition.semanticSkippedReason] }]
        : [];
    }

    // Flatten chain attempts into the providers ledger: only the winning
    // (last) report carries items; every attempt stays visible for
    // provenance, metrics, and recovery decisions.
    const providerResults = [
      ...deterministicResults,
      ...semanticResult.reports.map((report, index) => ({
        items: index === semanticResult.reports.length - 1 ? semanticResult.items : ([] as EvidenceItem[]),
        report,
      })),
    ];
    const allEvidence = providerResults.flatMap(result => result.items);
    const collection = buildCollection(providerResults, allEvidence);
    const stages = evaluateClassificationStages(input, allEvidence, collection, composition);
    const recognition = assessRecognitionState({
      composition,
      evidence: allEvidence,
      collection,
      lifecycleAction: stages.lifecycleAction,
      semanticAvailable,
      semanticAttempted: shouldRunSemantic,
      hasCreatorContext,
      staged: stages,
      minimumPositiveWeightTrading: decisionConfig.minimumPositiveWeightTrading,
      minimumTradingScore: decisionConfig.minimumTradingScore,
    });
    return this.decisionStrategy.evaluateDecision(allEvidence, knowledgeContext, country, collection, stages, composition, recognition);
  }
}

// Global Singleton Instance
const defaultEngine = new EvidenceBasedTradingEngine();

export async function verifyChannelTradingRelevance(input: RawChannelInput, options: { semanticMode?: 'ON' | 'OFF' } = {}): Promise<VerificationDecision> {
  return defaultEngine.evaluateChannel(input, options);
}

export * from './types';
export * from './config';
export * from './knowledgePacks';
export * from './scoringEngine';
export * from './reportGenerator';
export * from './stagedClassification';
export * from './canonicalEvidencePlane';
export * from './decisionPolicy';
export * from './tradingSignalTaxonomy';
export * from './negativeEvidenceRole';
export * from './documentTypes';
export * from './documentProjection';
export * from './documentSampling';
export * from './documentReplay';
export * from './providerV2';
export * from './coverage';
export * from './documentIndependence';
export * from './hypothesisTaxonomy';
export * from './documentSemanticProvider';
export * from './creatorFocusAggregation';
export * from './classifierV4';
