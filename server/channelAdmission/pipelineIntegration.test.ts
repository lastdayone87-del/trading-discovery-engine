import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { buildAdmissionConfirmedClassification, normalizeAdmissionTradingConfidence } from './confirmedTrading';
import { normalizeTradingFocus } from './confidence';
import { normalizeSemanticJudgment } from './policy';
import { admissionEvidenceExpired, isPreCatalogProviderDeferredDecision, nextAdmissionEvidenceAttempt, parseAdmissionReviewAction } from './index';
import { classificationStageForCandidate } from '../youtube';
import { admissionShortcutEligible } from '../ingestionPipeline';
import { hasAiLedTradingConfirmation } from '../evidenceEngine/decisionPolicy';

const pipeline = readFileSync(new URL('../ingestionPipeline.ts', import.meta.url), 'utf8');
const queue = readFileSync(new URL('../queueManager.ts', import.meta.url), 'utf8');
const index = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
const dbCore = readFileSync(new URL('../dbCore.ts', import.meta.url), 'utf8');
const queryIntelligence = readFileSync(new URL('../queryIntelligence.ts', import.meta.url), 'utf8');

function functionSource(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}(`);
  if (start < 0) return '';
  const next = source.indexOf('\nexport ', start + 10);
  return source.slice(start, next < 0 ? undefined : next);
}

test('confident admission produces a first-class TRADING_CONFIRMED result without #618 re-decision', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Confirmed Trader', description: 'technical analysis and price action', country: 'United Arab Emirates' },
    {
      channelId: 'UC-confirmed',
      channelName: 'Confirmed Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-confirmed',
      description: 'technical analysis and price action',
      videoTitles: ['Gold analysis'],
      admissionDecisionId: 'decision-1',
      admissionStatus: 'ADMITTED',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 93,
      admissionCategory: 'General Trading',
      admissionModel: 'gemini/gemini-3.8-flash',
      admissionProvider: 'gemini_semantic',
      admissionCitations: [
        { field: 'bio', quote: 'technical analysis and price action', supports: 'TRADING' },
        { field: 'video_title', index: 0, quote: 'Gold analysis', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.classificationMethod, 'SEMANTIC_ADMISSION');
  assert.equal(built.decision.recognitionState, 'DECISIVE_TRADING');
  assert.equal(built.decision.confidenceScore, 93);
});

test('fractional semantic admission confidence is normalized to an integer percentage', () => {
  assert.equal(normalizeAdmissionTradingConfidence(0.9), 90);
  assert.equal(normalizeAdmissionTradingConfidence(0.85), 85);
  assert.equal(normalizeAdmissionTradingConfidence(0.95), 95);
  assert.equal(normalizeAdmissionTradingConfidence(0.5), 50);
  assert.equal(normalizeAdmissionTradingConfidence(0.01), 1);
  assert.equal(normalizeAdmissionTradingConfidence(85.5), 86);
  assert.equal(normalizeAdmissionTradingConfidence(1), 1, 'exactly 1 on the percentage scale must not become 100');
  assert.equal(normalizeAdmissionTradingConfidence(93), 93);
  assert.equal(normalizeAdmissionTradingConfidence(0), 0);
  assert.equal(normalizeAdmissionTradingConfidence(150), 100);
  assert.equal(normalizeAdmissionTradingConfidence('0.85'), 85);
  assert.equal(normalizeAdmissionTradingConfidence(''), 0);
  assert.equal(normalizeAdmissionTradingConfidence(undefined), 0);
  assert.equal(normalizeAdmissionTradingConfidence(true), 0);
  assert.equal(normalizeAdmissionTradingConfidence([0.9]), 0);
  assert.equal(normalizeAdmissionTradingConfidence({ value: 0.9 }), 0);

  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Fractional Trader', description: 'gold technical analysis', country: 'France' },
    {
      channelId: 'UC-fractional',
      channelName: 'Fractional Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-fractional',
      description: 'gold technical analysis',
      videoTitles: ['Gold weekly analysis'],
      admissionDecisionId: 'decision-fractional',
      admissionStatus: 'ADMITTED',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 0.9,
      admissionCategory: 'General Trading',
      admissionModel: 'gemini/gemini-3.6-flash',
      admissionProvider: 'gemini_semantic',
      admissionCitations: [
        { field: 'bio', quote: 'gold technical analysis', supports: 'TRADING' },
        { field: 'video_title', index: 0, quote: 'Gold weekly analysis', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.confidenceScore, 90);
  assert.equal(built.decision.confidenceScore, 90);
  assert.ok(Number.isInteger(built.result.confidenceScore));
  assert.ok(Number.isInteger(built.decision.confidenceScore));
});

test('semantic judgment focus is normalized before policy thresholds', () => {
  assert.equal(normalizeTradingFocus(0.9, 'TRADING'), 90);
  assert.equal(normalizeTradingFocus(0.9, 'MIXED'), 90);
  assert.equal(normalizeTradingFocus(0.9, 'UNRELATED'), 1, 'an unrelated low focus must stay low');
  assert.equal(normalizeTradingFocus(0.9, 'FINANCE_ADJACENT'), 1);
  assert.equal(normalizeTradingFocus(1, 'TRADING'), 1);
  assert.equal(normalizeTradingFocus(85.5, 'TRADING'), 86);

  const trading = normalizeSemanticJudgment({
    main_subject: 'TRADING',
    trading_focus: 0.9,
    evidence_citations: [],
  });
  assert.equal(trading?.tradingFocus, 90);
  const unrelated = normalizeSemanticJudgment({
    main_subject: 'UNRELATED',
    trading_focus: 0.9,
    unrelated_domains: [{ domain: 'COOKING', confidence: 0.9 }],
    evidence_citations: [],
  });
  assert.equal(unrelated?.tradingFocus, 1);
});

test('confirmed admission branch precedes the legacy classifier in the pipeline slice', () => {
  const start = pipeline.indexOf('const admissionShortcutEligibleRaw =');
  const end = pipeline.indexOf('const classificationRouting = productionClassification.decision.deterministicRouting;', start);
  assert.ok(start > -1 && end > start, 'classification branch must exist');
  const slice = pipeline.slice(start, end);
  // The actual ternary selection branch, not the eligibility precomputation.
  const confirmed = slice.indexOf(': admissionShortcut');
  // Cascade seam: the legacy engine is invoked via classifyWithCascadeRss()
  // (RSS-before-engine for sparse channels), selected last in the ternary.
  const classifier = slice.indexOf('await classifyWithCascadeRss()');
  assert.ok(confirmed > -1 && classifier > confirmed, 'confirmed admission must be selected before the full classifier');
  // Validated Qwen direct and v13 auto-T keep precedence over unified
  // semantic re-evaluation, mirroring admission (validated row -> v13 ->
  // semantic judge). The Qwen guard keys on whether the shortcut will
  // actually fire (checksum match), so a changed-evidence candidate still
  // reaches the validated tiers.
  assert.match(slice, /const qwenDirect = !admissionShortcutWillUse/);
  const qwen = slice.indexOf('const qwenDirect =');
  const v13 = slice.indexOf('evaluateGate2V13Direct(scoringInput');
  const unified = slice.indexOf('findUnifiedEvaluation(candidate.channelId');
  assert.ok(qwen > -1 && v13 > qwen && unified > v13, 'validated Qwen and v13 must precede unified re-evaluation');
  assert.match(slice, /qwenLookupFailed = true/, 'Qwen lookup failure must be distinguished from an absent row');
  assert.match(slice, /!qwenDirect && !qwenLookupFailed && cascadeV13Enabled/, 'Gate-2 v13 must not run when higher-priority Qwen lookup failed');
  assert.match(slice, /buildAdmissionConfirmedClassification/);
  assert.match(slice, /classifyTradingRelevanceDetailed\(enrichedInput\)/, 'legacy engine still invoked after RSS enrichment');
  assert.match(slice, /admissionShortcutEligible\(candidate, await getAdmissionMode\(\)\)/);
  assert.match(pipeline, /admissionDecisionSource === 'DETERMINISTIC'/);
  assert.match(pipeline, /admissionDecisionSource === 'HUMAN'/);
  assert.match(pipeline, /ADMISSION_CONFIRMATION_MIN_CONFIDENCE/);
});

test('legacy dashboard predicate hides pre-admission rows', () => {
  assert.match(dbCore, /scan_status <> 'INTAKE_DEFERRED'/);
  assert.match(dbCore, /scan_status <> 'CLASSIFICATION_PENDING'/);
});

test('search-worker admission path stores the sighting and never falls through to the pipeline', () => {
  const admit = functionSource(queue, 'admitDiscoveredChannel');
  assert.ok(admit.length > 0, 'admitDiscoveredChannel must exist');
  assert.match(admit, /upsertAdmissionCandidate/);
  assert.match(admit, /enqueueAdmissionVerification/);
  assert.match(admit, /pending: true/);
  assert.ok(!admit.includes('processChannelThroughPipeline'), 'admission must not fall through to the ungated pipeline');
  assert.match(queue, /matchedDocument: raw\.matchedDocument \|\| null/);
  assert.match(queue, /getAdmissionPageOutcomes/);
  assert.match(queue, /evaluateQueryAdmissionGuard/);
  const pageGuardBlock = queue.slice(
    queue.indexOf('const [admissionOutcomes'),
    queue.indexOf('// Pending admission verdicts'),
  );
  assert.ok(pageGuardBlock.length > 0, 'normal-page admission guard block must exist');
  for (const expected of [
    'getAutonomousRunSettledYield(',
    'outcomes: admissionPageOutcomes,',
    'runQualityChannels: admissionRunYield?.qualityChannels,',
    'runTradingConfirmed: admissionRunYield?.tradingConfirmed,',
    'runClassificationPending: admissionRunYield?.classificationPending,',
    'runYieldAvailable: admissionRunYield !== null,',
    'priorQueryRuns:',
    'priorQueryQualityChannels:',
    'priorQueryUniqueChannels:',
  ]) {
    assert.ok(pageGuardBlock.includes(expected), `normal-page guard must include ${expected}`);
  }
  const settledGuardBlock = queue.slice(
    queue.indexOf('const [settledMetrics'),
    queue.indexOf('if (settledGuard.stop'),
  );
  assert.ok(settledGuardBlock.length > 0, 'orphan-recovery admission guard block must exist');
  for (const expected of [
    'getAutonomousRunSettledYield(',
    'outcomes: pageOutcomes,',
    'runQualityChannels: settledRunYield?.qualityChannels,',
    'runTradingConfirmed: settledRunYield?.tradingConfirmed,',
    'runClassificationPending: settledRunYield?.classificationPending,',
    'runYieldAvailable: settledRunYield !== null,',
    'priorQueryQualityChannels:',
    'priorQueryUniqueChannels:',
  ]) {
    assert.ok(settledGuardBlock.includes(expected), `orphan guard must include ${expected}`);
  }
  assert.match(queue, /quarantineQuery\(queryId, admissionGuard\.reasonCodes\)/);
});

test('deterministic admission is a first-class classification without AI provenance', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Deterministic Trader', description: 'technical analysis and price action' },
    {
      channelId: 'UC-deterministic',
      channelName: 'Deterministic Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-deterministic',
      description: 'technical analysis and price action',
      videoTitles: ['Gold analysis'],
      admissionDecisionId: 'decision-det-1',
      admissionStatus: 'ADMITTED',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 96,
      admissionCategory: 'General Trading',
      admissionDecisionSource: 'DETERMINISTIC',
      admissionCitations: [
        { field: 'bio', quote: 'technical analysis', supports: 'TRADING' },
        { field: 'video_title', index: 0, quote: 'Gold analysis', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.classificationMethod, 'DETERMINISTIC_EVIDENCE');
  assert.equal(built.decision.evidenceCollection.sufficiency, 'SUFFICIENT');
  assert.equal(built.decision.deterministicRouting?.semanticUsed, false);
  assert.equal(built.decision.deterministicRouting?.semanticAttempted, false);
  assert.equal(built.decision.positiveEvidence[0].source, 'channel_metadata');
});

test('human review admission is a first-class confirmed classification', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Reviewed Trader', description: 'technical analysis' },
    {
      channelId: 'UC-reviewed',
      channelName: 'Reviewed Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-reviewed',
      description: 'technical analysis',
      videoTitles: ['Gold analysis'],
      admissionDecisionId: 'decision-human-1',
      admissionStatus: 'ADMITTED',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 100,
      admissionCategory: 'General Trading',
      admissionDecisionSource: 'HUMAN',
      admissionCitations: [
        { field: 'bio', quote: 'technical analysis', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.classificationMethod, 'HUMAN_REVIEW_ADMISSION');
  assert.equal(built.decision.evidenceCollection.sufficiency, 'SUFFICIENT');
  assert.equal(built.decision.deterministicRouting?.semanticUsed, false);
  assert.equal(built.decision.versions.geminiModelVersion, 'human-review-admission-v1');
  assert.deepEqual(built.decision.countryContextUsed.matchedTerms, ['HUMAN_REVIEW_ADMISSION']);
  assert.equal(built.result.breakdown.ai_reviewed, false);

  const lowScoreApproval = buildAdmissionConfirmedClassification(
    { channel_name: 'Reviewed Unknown', description: 'short bio' },
    {
      channelId: 'UC-reviewed-low',
      channelName: 'Reviewed Unknown',
      youtubeUrl: 'https://youtube.com/channel/UC-reviewed-low',
      description: 'short bio',
      videoTitles: [],
      admissionDecisionId: 'decision-human-2',
      admissionStatus: 'ADMITTED',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 40,
      admissionDecisionSource: 'HUMAN',
      admissionCitations: [],
    },
  );
  assert.equal(lowScoreApproval.result.status, 'TRADING_CONFIRMED');
  assert.equal(lowScoreApproval.decision.recognitionState, 'DECISIVE_TRADING');
});

test('review CLI rejects conflicting actions and maps each action explicitly', () => {
  assert.equal(parseAdmissionReviewAction({ admit: true }), 'ADMIT');
  assert.equal(parseAdmissionReviewAction({ reject: true }), 'REJECT');
  assert.equal(parseAdmissionReviewAction({ requeue: true }), 'REQUEUE');
  assert.equal(parseAdmissionReviewAction({}), null);
  assert.throws(() => parseAdmissionReviewAction({ admit: true, reject: true }), /REVIEW_ACTION_CONFLICT/);
  assert.throws(() => parseAdmissionReviewAction({ admit: true, requeue: true }), /REVIEW_ACTION_CONFLICT/);
});

test('confirmed semantic admission without provider metadata stays confirmed', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Da Stock Analyst', description: '', country: 'Unknown' },
    {
      channelId: 'UC-confirmed-semantic',
      channelName: 'Da Stock Analyst',
      youtubeUrl: 'https://youtube.com/channel/UC-confirmed-semantic',
      description: '',
      videoTitles: ['#STI breakout', '#STI next week'],
      admissionDecisionId: 'decision-semantic-1',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 88,
      admissionCategory: 'General Trading',
      admissionModel: 'gemini-3.5-flash-lite',
      admissionCitations: [
        { field: 'channel_title', quote: 'day trading', supports: 'TRADING' },
        { field: 'channel_bio', quote: 'swing trade alerts', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.deterministicRouting?.humanReview, false);
  assert.equal(built.decision.deterministicRouting?.route, 'SEMANTIC_TRADING');
  assert.equal(built.decision.evidenceCollection.sufficiency, 'SUFFICIENT');
  assert.equal(built.decision.evidenceCollection.providers[0]?.provider, 'admission_decision');
  assert.ok(built.decision.positiveEvidence.some(item => item.source === 'admission_decision'));
});

test('legacy semantic probability boundary normalizes to 100 for a confirmed admission', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Legacy Probability Trader', description: '', country: 'Unknown' },
    {
      channelId: 'UC-legacy-probability',
      channelName: 'Legacy Probability Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-legacy-probability',
      description: '',
      videoTitles: ['Gold analysis'],
      admissionDecisionId: 'decision-legacy-probability',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 1,
      admissionCitations: [
        { field: 'bio', quote: 'market sentiment and options strategies', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.confidenceScore, 100);
  assert.equal(built.decision.deterministicRouting?.humanReview, false);
  assert.equal(built.decision.positiveEvidence[0]?.provenance?.fields?.[0]?.field, 'channel_bio');
});

test('finance-adjacent admission citations do not become AI-led trading evidence', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Finance Adjacent', description: '', country: 'Unknown' },
    {
      channelId: 'UC-finance-adjacent',
      channelName: 'Finance Adjacent',
      youtubeUrl: 'https://youtube.com/channel/UC-finance-adjacent',
      description: '',
      videoTitles: [],
      admissionDecisionId: 'decision-finance-adjacent',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 88,
      admissionProvider: 'gemini_semantic',
      admissionCitations: [
        { field: 'bio', quote: 'personal finance and investing', supports: 'FINANCE_ADJACENT' },
      ],
    },
  );
  assert.equal(built.decision.positiveEvidence[0]?.provenance?.semantic?.taxonomyLabel, 'FINANCE_ADJACENT');
  assert.equal(hasAiLedTradingConfirmation(built.decision.positiveEvidence), false);
});

test('admission evidence with a real provider exposes the AI-led trading label', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Provider Trader', description: '', country: 'Unknown' },
    {
      channelId: 'UC-provider-trader',
      channelName: 'Provider Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-provider-trader',
      description: '',
      videoTitles: [],
      admissionDecisionId: 'decision-provider-trader',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 88,
      admissionProvider: 'gemini_semantic',
      admissionCitations: [
        { field: 'bio', quote: 'price action and risk management', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.decision.positiveEvidence[0]?.provenance?.semantic?.taxonomyLabel, 'ACTIVE_TRADING');
  assert.equal(hasAiLedTradingConfirmation(built.decision.positiveEvidence), true);
});

test('legacy probability normalization does not fire without a usable trading citation', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Title Only Legacy', description: '', country: 'Unknown' },
    {
      channelId: 'UC-legacy-title-only',
      channelName: 'Title Only Legacy',
      youtubeUrl: 'https://youtube.com/channel/UC-legacy-title-only',
      description: '',
      videoTitles: [],
      admissionDecisionId: 'decision-legacy-title-only',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 1,
      admissionCitations: [
        { field: 'channel_name', quote: 'Title Only Legacy', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'UNCERTAIN');
  assert.equal(built.decision.confidenceScore, 1);
});

test('a genuinely low confirmed semantic admission remains reviewable', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Low Focus Trader', description: '', country: 'Unknown' },
    {
      channelId: 'UC-low-focus',
      channelName: 'Low Focus Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-low-focus',
      description: '',
      videoTitles: [],
      admissionDecisionId: 'decision-low-focus',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 5,
      admissionCitations: [
        { field: 'bio', quote: 'some trading content', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'UNCERTAIN');
  assert.equal(built.decision.confidenceScore, 5);
  assert.equal(built.decision.deterministicRouting?.humanReview, true);
});

test('production-shaped semantic admission with bio citations survives missing provider', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Da Stock Analyst', description: '', country: 'Unknown' },
    {
      channelId: 'UC-production-bio',
      channelName: 'Da Stock Analyst',
      youtubeUrl: 'https://youtube.com/channel/UC-production-bio',
      description: '',
      videoTitles: ['#STI breakout', '#STI next week'],
      admissionDecisionId: 'decision-production-bio',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 88,
      admissionModel: 'gemini-3.5-flash-lite',
      admissionCitations: [
        { field: 'bio', quote: 'stocks', supports: 'TRADING' },
        { field: 'bio', quote: 'trader', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'TRADING_CONFIRMED');
  assert.equal(built.decision.deterministicRouting?.humanReview, false);
  assert.equal(built.decision.deterministicRouting?.route, 'SEMANTIC_TRADING');
  assert.equal(built.decision.evidenceCollection.providers[0]?.provider, 'admission_decision');
  assert.equal(built.decision.positiveEvidence.length, 2);
});

test('confirmed semantic admission without creator-owned citations stays reviewable', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Legacy Trader', description: 'market analysis', country: 'France' },
    {
      channelId: 'UC-confirmed-legacy',
      channelName: 'Legacy Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-confirmed-legacy',
      description: 'market analysis',
      videoTitles: [],
      admissionDecisionId: 'decision-semantic-2',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 91,
      admissionCitations: [],
    },
  );
  assert.equal(built.result.status, 'UNCERTAIN');
  assert.equal(built.decision.status, 'UNCERTAIN');
  assert.equal(built.decision.evidenceCollection.sufficiency, 'INSUFFICIENT');
  assert.equal(built.decision.deterministicRouting?.humanReview, true);
  assert.match(built.decision.evidenceCollection.reasonCodes.join(','), /SEMANTIC_ADMISSION_CITATIONS_MISSING/);
});

test('confirmed semantic admission with only title citations stays reviewable', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Title Only Trader', description: '', country: 'Unknown' },
    {
      channelId: 'UC-confirmed-title',
      channelName: 'Title Only Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-confirmed-title',
      description: '',
      videoTitles: [],
      admissionDecisionId: 'decision-semantic-title',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 91,
      admissionCitations: [
        { field: 'channel_name', quote: 'Title Only Trader', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'UNCERTAIN');
  assert.equal(built.decision.deterministicRouting?.humanReview, true);
  assert.match(built.decision.deterministicRouting?.fallbackReason || '', /TITLE_ONLY/);
  // The production handoff emits `channel_name`, not `channel_title`; both
  // title forms must remain review-only.
  const legacyTitle = buildAdmissionConfirmedClassification(
    { channel_name: 'Legacy Title Trader', description: '', country: 'Unknown' },
    {
      channelId: 'UC-confirmed-title-legacy',
      channelName: 'Legacy Title Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-confirmed-title-legacy',
      description: '',
      videoTitles: [],
      admissionDecisionId: 'decision-semantic-title-legacy',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 91,
      admissionCitations: [
        { field: 'channel_title', quote: 'Legacy Title Trader', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(legacyTitle.result.status, 'UNCERTAIN');
});

test('a low-confidence confirmed semantic admission still requires review', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Weak Signal', description: 'price action and risk management', country: 'Unknown' },
    {
      channelId: 'UC-confirmed-low',
      channelName: 'Weak Signal',
      youtubeUrl: 'https://youtube.com/channel/UC-confirmed-low',
      description: 'price action and risk management',
      videoTitles: [],
      admissionDecisionId: 'decision-semantic-low',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'SEMANTIC',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 40,
      admissionCitations: [
        { field: 'channel_bio', quote: 'price action and risk management', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.status, 'UNCERTAIN');
  assert.equal(built.decision.deterministicRouting?.humanReview, true);
  assert.equal(built.decision.evidenceCollection.sufficiency, 'SUFFICIENT');
});

test('rediscovery paths enqueue held candidates through the reopen-safe helper', () => {
  const admit = functionSource(queue, 'admitDiscoveredChannel');
  const shared = functionSource(queue, 'processDiscoveredChannel');
  assert.match(admit, /enqueueAdmissionRediscoveryVerification/);
  assert.match(shared, /enqueueAdmissionRediscoveryVerification/);
});

test('classification re-evaluation degrades unprovisioned lanes and defers transient outages', () => {
  const classification = readFileSync(new URL('../unifiedAdmission/classification.ts', import.meta.url), 'utf8');
  assert.match(pipeline, /if \(unifiedLaneUnavailable\(unifiedReevaluation\)\) \{\s*unifiedReevaluation = null;/);
  assert.match(pipeline, /'UNIFIED_REEVALUATION_UNAVAILABLE', 'DECISION2_UNAVAILABLE', 'SEMANTIC_HOLD'/);
  assert.match(classification, /ADJUDICATOR_DEFERRAL_REASON/);
  assert.match(classification, /unifiedProviderUnavailable\(evaluation\)/);
  // GLM-admitted cohort on changed evidence: a pure Decision 2 outage
  // outcome lets Tier 3 GLM run (cascade operational) instead of parking
  // UNCERTAIN ahead of the cascade. The evaluation is KEPT: Tier 3
  // DIRECT/park wins below, and GLM FALLTHROUGH lands back on the unified
  // hold — the legacy engine must never decide this cohort (GLM N/U never
  // rejects). The re-evaluation is never nulled for the outage cohort.
  const flagIdx = pipeline.indexOf("const glmOutageFallback = candidate.admissionDecisionSource === 'GLM'");
  const readyIdx = pipeline.indexOf('const classificationDecisionReady =');
  assert.ok(flagIdx > 0 && readyIdx > flagIdx, 'GLM outage flag must precede ready computation');
  assert.match(pipeline, /&& unifiedDecision2Unavailable\(unifiedReevaluation\);/);
  assert.match(pipeline, /Boolean\(unifiedEvaluationClassification\) && !glmOutageFallback/);
  assert.match(pipeline, /const productionClassification = glmOutageFallback && \(glmDirect \|\| glmParkedForBatch\)/);
  assert.doesNotMatch(pipeline.slice(flagIdx, readyIdx), /unifiedReevaluation = null;/, 'outage cohort evaluation must be kept as the fallthrough hold');
});

test('failed-glyph uncertainty maps to a bounded provider-deferred admission hold', () => {
  const admission = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const store = readFileSync(new URL('./store.ts', import.meta.url), 'utf8');
  // Admission hold branch: provider-unavailable evaluations (incl. the
  // synthesized GLYPH_UNAVAILABLE:* code) persist PROVIDER_DEFERRED with a
  // delayed nextCheckAt and attempts/expiry preserved; plain uncertainty
  // stays WAITING_EVIDENCE with no scheduled retry.
  assert.match(admission, /const providerUnavailable = unifiedProviderUnavailable\(evaluation\);/);
  assert.match(admission, /const status = providerUnavailable \? 'PROVIDER_DEFERRED' : 'WAITING_EVIDENCE';/);
  assert.match(admission, /\.\.\.\(providerUnavailable \? providerDeferredCandidateFields\(row\.attempts\) : \{\}\)/);
  assert.match(admission, /nextCheckAt: providerUnavailable\s*\?\s*new Date\(Date\.now\(\) \+ retryDelayMs\(1\)\)\.toISOString\(\)\s*:\s*null,/);
  assert.match(admission, /decision: providerUnavailable \? 'PROVIDER_DEFERRED' : 'HOLD_MISSING_EVIDENCE',/);
  // Bounded: verification jobs cap at maxAttempts 3, and provider retries
  // follow the durable job attempt (not the frozen candidate counter).
  assert.match(store, /maxAttempts: 3,/);
});

test('unified rejects require terminal-negative coverage on both admission and classification', () => {
  const classification = readFileSync(new URL('../unifiedAdmission/classification.ts', import.meta.url), 'utf8');
  const admission = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  assert.match(classification, /unifiedTerminalNegativeCoverage/);
  assert.match(classification, /UNIFIED_REJECT_WITHOUT_TERMINAL_COVERAGE/);
  assert.match(admission, /independentUnrelated < 2/);
  assert.match(admission, /UNIFIED_REJECT_WITHOUT_TERMINAL_COVERAGE/);
  assert.match(admission, /independentCitationCount\(evidence, judged, 'UNRELATED'\)/);
});

test('unified confirmed admission carries one consistent effective model identity', () => {
  const built = buildAdmissionConfirmedClassification(
    { channel_name: 'Unified Trader', description: 'Daily technical analysis and risk management education' },
    {
      channelId: 'UC-unified-model',
      channelName: 'Unified Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-unified-model',
      description: 'Daily technical analysis and risk management education',
      videoTitles: [],
      admissionDecisionId: 'decision-unified-model',
      admissionStatus: 'ADMITTED',
      admissionDecisionSource: 'GEMINI_DECISION_2',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 93,
      admissionCitations: [
        { field: 'bio', quote: 'Daily technical analysis and risk management education', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(built.result.breakdown.admission_model, 'gemini-decision-2');
  assert.equal(built.result.breakdown.ai_model, 'gemini-decision-2');
  assert.equal(built.decision.positiveEvidence[0]?.provenance?.semantic?.modelVersion, 'gemini-decision-2');
});

test('admission handoff records the acquired evidence stage, not just 1', () => {
  const admission = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  // The handoff takes the evidence snapshot stage and records the maximum of
  // (1, candidate stage, evidence stage): a stage-2 retry fetch must not be
  // recorded as stage 1 or downstream enrichment repeats stage 2.
  assert.match(admission, /enrichmentStage: Math\.max\(1, input\.candidate\.enrichmentStage \|\| 0, Number\(input\.evidenceStage \|\| 0\)\)/);
  assert.match(admission, /evidenceStage: evidence\.evidenceStage,/);
});

test('admission dedupe and admitted preservation prevent duplicate classification/enrichment', () => {
  const admit = functionSource(queue, 'admitDiscoveredChannel');
  const shared = functionSource(queue, 'processDiscoveredChannel');
  assert.match(admit, /hasActiveAdmissionJob/);
  assert.match(shared, /hasActiveAdmissionJob/);
  assert.match(admit, /shouldPreserveExistingChannel/);
  assert.match(admit, /hasActiveEnrichmentJob/);
  assert.match(admit, /shouldReclassifyPreservedCompletedChannel/);
  assert.ok(admit.indexOf('hasActiveAdmissionJob') < admit.indexOf('enqueueAdmissionVerification'),
    'active admission job must be checked before any enqueue');
  assert.ok(shared.indexOf('hasActiveAdmissionJob') < shared.indexOf('enqueueAdmissionVerification'),
    'shared discovery path must check the active job before enqueue');
  const worker = readFileSync(new URL('./worker.ts', import.meta.url), 'utf8');
  assert.match(worker, /nextAdmissionVerificationAttempt/);
  assert.match(worker, /resumeAdmittedCandidate/);
  const index = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  assert.match(index, /export async function resolveAdmissionReview/);
  const reviewScript = readFileSync(new URL('../../scripts/reviewAdmissionCandidates.ts', import.meta.url), 'utf8');
  assert.match(reviewScript, /resolveAdmissionReview/);
  const verify = functionSource(index, 'verifyAdmissionCandidate');
  assert.ok(verify.indexOf('options.archiveRejectedExistingChannel') > -1
    && verify.indexOf('options.archiveRejectedExistingChannel') < verify.lastIndexOf('recordAdmissionOutcome'),
  'rejection side effects must complete before the terminal decision commit');
  assert.ok(worker.indexOf('if (isRejectedAdmissionStatus(row.status))') > -1
    && worker.indexOf('if (isRejectedAdmissionStatus(row.status))') < worker.indexOf('verifyAdmissionCandidate(input'),
  'review/rejected rows must not re-enter verification');
  assert.match(verify, /classificationCandidateForAdmission\(input\.candidate, \{ \.\.\.row, evidence_snapshot: evidence \}\)/);
  assert.match(verify, /NO_CREATOR_CONTENT_CONTEXT/);
  assert.match(verify, /PRE_CATALOG_CLASSIFICATION_UNCERTAIN/);
  assert.match(verify, /classifyTradingRelevanceDetailed/);
  assert.doesNotMatch(verify, /ProviderAdmissionJudge|judge\.judge\(evidence/);
  assert.doesNotMatch(verify, /decision: 'ADMIT_AMBIGUOUS'/);
  assert.match(verify, /EVIDENCE_ACQUISITION_REQUIRED/);

  assert.match(index, /admissionStatus === 'ADMITTED_AMBIGUOUS' && decisionSource === 'DETERMINISTIC'/);
});

test('classification stage reflects the admission handoff without claiming hydration', () => {
  assert.equal(classificationStageForCandidate({ admissionClassified: true, enrichmentStage: 0 }), 1);
  assert.equal(classificationStageForCandidate({ admissionClassified: true, enrichmentStage: 2 }), 2);
  assert.equal(classificationStageForCandidate({ admissionClassified: false, enrichmentStage: 0 }), 0);
  assert.equal(classificationStageForCandidate({ admissionClassified: false, enrichmentStage: 1 }), 1);
  assert.equal(classificationStageForCandidate({ admissionClassified: false }), 0);
});

test('admission classification marks the handoff without mutating hydration state', () => {
  const start = index.indexOf('async function enqueueClassificationAfterAdmission(');
  assert.ok(start >= 0, 'classification handoff must exist');
  const end = index.indexOf('\nexport ', start + 10);
  const enqueue = index.slice(start, end < 0 ? undefined : end);
  assert.match(enqueue, /admissionClassified: true/);
  assert.doesNotMatch(enqueue, /enrichmentStage: Math\.max\(1, Number\(input\.candidate\.enrichmentStage \|\| 0\)\)/);
  assert.doesNotMatch(enqueue, /UPDATE jobs/);
  assert.match(pipeline, /enrichment_stage:classificationStageForCandidate\(candidate\)/);
});

test('extracted query offer uses the trading-anchor/gambling guard', () => {
  assert.match(queryIntelligence, /assessExtractedQueryAdmission/);
  assert.match(queryIntelligence, /sourceTitle: candidate\.sourceTitle/);
});

test('query guard and revalidation are wired as first-class components', () => {
  const revalidation = readFileSync(new URL('../../scripts/revalidateIntakeDeferredChannels.ts', import.meta.url), 'utf8');
  assert.match(revalidation, /verifyAdmissionCandidate/);
  assert.match(revalidation, /archiveRejectedExistingChannel: apply/);
  assert.match(revalidation, /dryRun: !apply/);
  assert.match(revalidation, /intake_deferred_revalidation_summary/);
});

test('all discovery sources pass the admission gate and admission honors the kill switch', () => {
  const shared = functionSource(queue, 'processDiscoveredChannel');
  const admission = functionSource(queue, 'admitDiscoveredChannel');
  assert.ok(shared.length > 0 && admission.length > 0);
  assert.match(shared, /getAdmissionMode/);
  assert.match(shared, /admissionBypass/);
  assert.match(shared, /upsertAdmissionCandidate/);
  const gate = shared.indexOf("if (!options?.admissionBypass && (await getAdmissionMode()) === 'ACTIVE')");
  const legacyHandoff = shared.indexOf('return processChannelThroughPipeline(raw, targetCountry, source, false, false, options);');
  assert.ok(gate > -1 && legacyHandoff > gate, 'the admission gate must precede the legacy pipeline handoff');
  assert.match(queue, /admissionModeActive = \(await getAdmissionMode\(\)\) === 'ACTIVE'/);
  assert.match(queue, /const admissionSemanticClaimable = admissionModeActive;/);
  assert.doesNotMatch(queue, /admissionSemanticRouteHealthy/);
  const worker = readFileSync(new URL('./worker.ts', import.meta.url), 'utf8');
  assert.match(worker, /getAdmissionMode\(\)\) === 'OFF'/);
});

test('legacy apply is guarded against unstable paging and silent failures', () => {
  const revalidation = readFileSync(new URL('../../scripts/revalidateIntakeDeferredChannels.ts', import.meta.url), 'utf8');
  assert.match(revalidation, /APPLY_REQUIRES_OFFSET_ZERO/);
  assert.match(revalidation, /INVALID_LIMIT/);
  assert.match(revalidation, /process\.exitCode = 1/);
  assert.match(revalidation, /target-country/);
  assert.match(revalidation, /getChannelById\(row\.channel_id\)/);
});

test('confirmed admission carries citations and flags missing confidence for review', () => {
  const withProvenance = buildAdmissionConfirmedClassification(
    { channel_name: 'Cited Trader', description: 'technical analysis' },
    {
      channelId: 'UC-cited',
      channelName: 'Cited Trader',
      youtubeUrl: 'https://youtube.com/channel/UC-cited',
      description: 'technical analysis',
      videoTitles: ['Gold analysis'],
      admissionDecisionId: 'decision-2',
      admissionStatus: 'ADMITTED',
      admissionConfirmedTrading: true,
      admissionTradingConfidence: 88,
      admissionCategory: 'General Trading',
      admissionModel: 'gemini-2.5-flash-lite',
      admissionProvider: 'gemini_free_semantic',
      admissionCitations: [
        { field: 'bio', quote: 'technical analysis', supports: 'TRADING' },
        { field: 'video_title', index: 0, quote: 'Gold analysis', supports: 'TRADING' },
      ],
    },
  );
  assert.equal(withProvenance.decision.confidenceScore, 88);
  assert.equal(withProvenance.decision.positiveEvidence.length, 2);
  assert.equal(withProvenance.decision.evidenceCollection.sufficiency, 'SUFFICIENT');
  assert.equal(withProvenance.decision.evidenceCollection.providers[0].provider, 'gemini_free_semantic');
  assert.equal(withProvenance.decision.deterministicRouting?.humanReview, false);

  const missingConfidence = buildAdmissionConfirmedClassification(
    { channel_name: 'No Score', description: 'technical analysis' },
    {
      channelId: 'UC-no-score',
      channelName: 'No Score',
      youtubeUrl: 'https://youtube.com/channel/UC-no-score',
      description: 'technical analysis',
      videoTitles: [],
      admissionDecisionId: 'decision-3',
      admissionStatus: 'ADMITTED',
      admissionConfirmedTrading: true,
    },
  );
  assert.equal(missingConfidence.decision.confidenceScore, 0);
  assert.equal(missingConfidence.decision.status, 'UNCERTAIN');
  assert.equal(missingConfidence.result.status, 'UNCERTAIN');
  assert.equal(missingConfidence.decision.evidenceCollection.sufficiency, 'INSUFFICIENT');
  assert.equal(missingConfidence.decision.deterministicRouting?.humanReview, true);
});

test('pre-catalog semantic decisions are reused by the post-catalog handoff', () => {
  const base = { admissionConfirmedTrading: true, admissionDecisionId: 'decision-1', admissionDecisionSource: 'SEMANTIC' as const };
  assert.equal(admissionShortcutEligible({ ...base, admissionClassified: false }, 'ACTIVE'), false);
  assert.equal(admissionShortcutEligible({ ...base, admissionClassified: true }, 'ACTIVE'), true);
});

test('CLASSIFIER_V13 admission flow retains v13 provenance, non-semantic flags, CLASSIFIER_V13_AUTO_T, and DECISIVE_TRADING end-to-end', async () => {
  const { buildClassifierV13DirectClassification } = await import('../classifierV13/directClassification.ts');
  const { withAdmissionEvidenceFields } = await import('./preSemanticGate.ts');
  const { tradingCitations } = await import('./deterministic.ts');
  const { resumeAdmissionDecisionSource } = await import('./index.ts');

  const evidence = {
    channelId: 'UC-v13-resume',
    channelName: 'NQ Orderflow Lab',
    youtubeUrl: 'https://youtube.com/channel/UC-v13-resume',
    description: 'Live NQ futures execution and order flow recaps',
    links: [],
    playlists: [],
    videos: [{ id: 'v1', title: 'NQ live session recap', description: 'Stop loss and entry review' }],
    country: 'US',
  } as any;

  const runEndToEnd = (pT: number) => {
    const built = buildClassifierV13DirectClassification(
      { channel_id: evidence.channelId, channel_name: evidence.channelName, description: evidence.description, videos: evidence.videos },
      { pA: 0.04, pN: Math.max(0, 0.96 - pT), pT, version: 'classifier-v13-me5-int8-1', modelSha256: 'f5c0888fe75d7bd3' },
      0.5,
    );
    const enriched = withAdmissionEvidenceFields(built.decision, evidence);
    const citations = tradingCitations(evidence, enriched);
    assert.ok(citations.length >= 1, 'v13 enriched decision must yield citations');

    const persistedModel = enriched.positiveEvidence[0]?.provenance?.semantic?.modelVersion || 'classifier-v13';
    const resumedSource = resumeAdmissionDecisionSource({
      decisionKey: 'cand-1:v13',
      semanticOutput: { model: persistedModel, tradingFocus: enriched.confidenceScore },
    });
    assert.equal(resumedSource, 'CLASSIFIER_V13');

    return buildAdmissionConfirmedClassification(
      { channel_name: evidence.channelName, description: evidence.description },
      {
        channelId: evidence.channelId,
        channelName: evidence.channelName,
        youtubeUrl: evidence.youtubeUrl,
        description: evidence.description,
        videoTitles: evidence.videos.map((v: any) => v.title),
        admissionDecisionId: 'decision-v13-1',
        admissionStatus: 'ADMITTED',
        admissionDecisionSource: resumedSource,
        admissionConfirmedTrading: true,
        admissionTradingConfidence: enriched.confidenceScore,
        admissionModel: persistedModel,
        admissionCitations: citations,
      },
    );
  };

  const high = runEndToEnd(0.93);
  assert.equal(high.result.status, 'TRADING_CONFIRMED');
  assert.equal(high.result.breakdown.ai_reviewed, false);
  assert.equal(high.result.breakdown.classification_method, 'CLASSIFIER_V13_DIRECT');
  assert.equal(high.result.breakdown.ai_model, 'classifier-v13-me5-int8-1');
  assert.equal(high.decision.deterministicRouting?.semanticUsed, false);
  assert.equal(high.decision.deterministicRouting?.semanticAttempted, false);
  assert.equal(high.decision.deterministicRouting?.humanReview, false);
  assert.equal(high.decision.evidenceCollection.degraded, false);
  assert.equal(high.decision.evidenceCollection.providers[0].provider, 'classifier_v13');
  assert.deepEqual(high.decision.evidenceCollection.providers[0].reasonCodes, ['CLASSIFIER_V13_AUTO_T']);
  assert.equal(high.decision.positiveEvidence[0].id, 'classifier-v13-admission-1');
  assert.equal(high.decision.positiveEvidence[0].source, 'classifier_v13');
  assert.equal(high.decision.positiveEvidence[0].provenance.provider, 'classifier_v13');
  assert.equal(high.decision.positiveEvidence[0].provenance.type, 'classifier_v13_admission_citation');
  assert.equal(high.decision.recognitionState, 'DECISIVE_TRADING');
  assert.equal(high.decision.deterministicRouting?.recognitionState, 'DECISIVE_TRADING');

  // Even if tauT were lowered below ADMISSION_CONFIRMATION_MIN_CONFIDENCE (80), v13 must not degrade.
  const lowered = runEndToEnd(0.72);
  assert.equal(lowered.result.status, 'TRADING_CONFIRMED');
  assert.equal(lowered.decision.status, 'TRADING_CONFIRMED');
  assert.equal(lowered.decision.evidenceCollection.degraded, false);
  assert.equal(lowered.decision.deterministicRouting?.humanReview, false);
  assert.equal(lowered.decision.recognitionState, 'DECISIVE_TRADING');
  assert.equal(lowered.decision.deterministicRouting?.recognitionState, 'DECISIVE_TRADING');
  assert.equal(lowered.result.breakdown.ai_reviewed, false);
  assert.equal(lowered.decision.deterministicRouting?.semanticUsed, false);

  // Provider provenance wins over env-overridden model name matching classifier-v13.
  assert.equal(
    resumeAdmissionDecisionSource({
      decisionKey: 'cand-2:d2',
      semanticOutput: { provider: 'gemini_decision2', model: 'classifier-v13-custom-override' },
    }),
    'GEMINI_DECISION_2',
  );
  assert.equal(
    resumeAdmissionDecisionSource({
      decisionKey: 'cand-3:glyph',
      semanticOutput: { raw: { source: 'GLYPH_CLUSTER' }, model: 'classifier-v13-custom-override' },
    }),
    'GLYPH_CLUSTER',
  );
});

test('semantic provider outages become provider-deferred instead of missing evidence', () => {
  const base = { evidenceCollection: { providers: [{ provider: 'gemini_semantic', availability: 'FAILED', outcome: 'FAILED_TIMEOUT' }] }, decisionPolicy: { reasonCodes: [] } } as any;
  assert.equal(isPreCatalogProviderDeferredDecision(base), true);
  assert.equal(isPreCatalogProviderDeferredDecision({
    ...base,
    evidenceCollection: { providers: [{ provider: 'gemini_semantic', availability: 'AVAILABLE', outcome: 'EXECUTED_WITH_EVIDENCE' }] },
  }), false);
  assert.equal(isPreCatalogProviderDeferredDecision({
    ...base,
    evidenceCollection: { providers: [] },
    decisionPolicy: { reasonCodes: ['PRECISION_ADJUDICATOR_CAPACITY_DEFERRED'] },
  }), true);
  assert.equal(isPreCatalogProviderDeferredDecision({
    ...base,
    evidenceCollection: { providers: [{ provider: 'gemini_semantic', availability: 'UNAVAILABLE', outcome: 'UNAVAILABLE_CONFIGURATION' }] },
  }), true);
});

test('snapshot-only audits preserve attempts and never expire', () => {
  assert.equal(nextAdmissionEvidenceAttempt(2, true), 2);
  assert.equal(nextAdmissionEvidenceAttempt(2, false), 3);
  assert.equal(admissionEvidenceExpired(3, true, null), false);
  assert.equal(admissionEvidenceExpired(3, false, null), true);
  assert.equal(admissionEvidenceExpired(1, false, '2000-01-01T00:00:00.000Z'), true);
});
