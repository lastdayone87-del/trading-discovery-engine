import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { buildClassifierV13DirectClassification } from './directClassification.ts';
import {
  estimateStratifiedPrevalence,
  parseOfflineAuditJsonl,
} from '../../scripts/sampleLivePrevalence.ts';
import {
  evaluateStrictRejection,
  hasActiveTradingEvidence,
  hasChannelFinanceAdjacentWithoutDecisiveActiveTrading,
  isFinanceAdjacentWithoutActiveTrading,
} from '../channelAdmission/deterministic.ts';
import { textMatchesTerm } from '../evidenceEngine/utils/textMatching.ts';
import { findScopedTermMatches } from '../evidenceEngine/utils/claimPolarity.ts';
import { contentLanguagePacks } from '../evidenceEngine/multilingualTerminology.ts';
import { getLayeredKnowledgeContext } from '../evidenceEngine/knowledgePacks.ts';

const repoRoot = process.cwd();
const fetcherPath = join(repoRoot, 'scripts', 'fetchClassifierV13Model.mjs');

test('fetchClassifierV13Model rejects http:// URLs and redacts query credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-fetch-test-'));
  try {
    const outPath = join(dir, 'model.int8.onnx');
    const res = spawnSync(
      process.execPath,
      [fetcherPath, '--url', 'http://example.com/model.int8.onnx?sig=SECRET123', '--out', outPath],
      {
        encoding: 'utf8',
        env: { ...process.env, CLASSIFIER_V13_MODEL_BEARER_TOKEN: 'tok_secret' },
      },
    );
    assert.notEqual(res.status, 0);
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.match(combined, /CLASSIFIER_V13_MODEL_URL_MUST_USE_HTTPS/);
    assert.ok(!combined.includes('SECRET123'), 'signed query string must not appear in logs');
    assert.ok(!combined.includes('tok_secret'), 'bearer token must not appear in logs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchClassifierV13Model fails on corrupt existing model even with --allow-missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-fetch-corrupt-'));
  try {
    const outPath = join(dir, 'model.int8.onnx');
    writeFileSync(outPath, 'corrupt-bytes');
    const env = { ...process.env };
    delete env.CLASSIFIER_V13_MODEL_URL;
    delete env.CLASSIFIER_V13_MODEL_LOCAL_PATH;
    const res = spawnSync(
      process.execPath,
      [fetcherPath, '--out', outPath, '--allow-missing'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}\n${res.stderr}`, /CLASSIFIER_V13_MODEL_HASH_MISMATCH/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sampleLivePrevalence rejects invalid/null labels, empty strata, and reports ambiguity bounds', () => {
  assert.throws(
    () => parseOfflineAuditJsonl(
      [
        JSON.stringify({ kind: 'stratum_total', stratum: 'ADMIT', populationN: 100 }),
        JSON.stringify({ channelId: 'c1', stratum: 'ADMIT', label: 'INVALID' }),
      ].join('\n'),
    ),
    /INVALID_AUDIT_LABEL/,
  );
  assert.throws(
    () => parseOfflineAuditJsonl(
      [
        JSON.stringify({ kind: 'stratum_total', stratum: 'ADMIT', populationN: 100 }),
        JSON.stringify({ channelId: 'c1', stratum: 'ADMIT', label: null }),
      ].join('\n'),
    ),
    /INVALID_AUDIT_LABEL/,
  );

  // Empty resolved stratum fails closed instead of returning piHat=0.
  assert.throws(
    () => estimateStratifiedPrevalence(
      [
        { stratum: 'ADMIT', populationN: 100 },
        { stratum: 'REJECT', populationN: 100 },
      ],
      [
        { channelId: 'a1', stratum: 'ADMIT', label: 'T' },
        { channelId: 'a2', stratum: 'ADMIT', label: 'A' },
        { channelId: 'r1', stratum: 'REJECT', label: 'AMBIGUOUS' },
      ],
    ),
    /STRATUM_UNAUDITED/,
  );

  // Ambiguous rows produce explicit full-population bounds.
  const bounded = estimateStratifiedPrevalence(
    [
      { stratum: 'ADMIT', populationN: 500 },
      { stratum: 'REJECT', populationN: 500 },
    ],
    [
      { channelId: 'a1', stratum: 'ADMIT', label: 'T', v13Score: 0.96 },
      { channelId: 'a2', stratum: 'ADMIT', label: 'A', v13Score: 0.80 },
      { channelId: 'a3', stratum: 'ADMIT', label: 'AMBIGUOUS', v13Score: 0.94 },
      { channelId: 'r1', stratum: 'REJECT', label: 'N', v13Score: null },
      { channelId: 'r2', stratum: 'REJECT', label: 'N', v13Score: null },
      ...Array.from({ length: 20 }, (_, i) => ({
        channelId: `ax${i}`,
        stratum: 'ADMIT',
        label: 'T' as const,
        v13Score: 0.95,
      })),
    ],
  );
  assert.equal(bounded.excludedAmbiguousN, 1);
  assert.ok(bounded.bounds.ambAsNonT.piHat < bounded.bounds.ambAsT.piHat);
  // Missing scored rows in REJECT must withhold threshold projection instead of emitting fprHat=0.
  assert.equal(bounded.projectedPrecisionAtThreshold, undefined);
  assert.match(bounded.projectionUnavailableReason || '', /MISSING_SCORED_STRATA: REJECT/);
});

test('buildClassifierV13DirectClassification preserves honest probabilities below 0.70', () => {
  const built = buildClassifierV13DirectClassification(
    { channel_id: 'UC_LOW', channel_name: 'Low Threshold Test', description: 'Live trading' },
    { pA: 0.30, pN: 0.20, pT: 0.50, version: 'classifier-v13-me5-int8-1', modelSha256: 'abcdef1234567890' },
    0.50,
  );
  assert.equal(built.decision.confidenceScore, 50);
  assert.equal(built.decision.decisionPolicy?.tradingProbability, 50);
  assert.equal(built.decision.decisionPolicy?.nonTradingProbability, 50);
  assert.equal(built.decision.positiveEvidence[0].confidence, 50);
});

test('deterministic finance guard includes playlists and strict rejection preserves raw disclaimer finance terms without hashtag/URL noise', () => {
  const playlistFinAdj = {
    channelId: 'UC_PL_FIN',
    channelName: 'Market Helper',
    description: 'Simple channel',
    links: [],
    playlists: [{ name: 'Personal Finance & Dividend Portfolio', description: 'Retirement ETF basics' }],
    videos: [
      { title: 'How I review my stop loss', description: 'One trading video' },
      { title: 'Weekly routine', description: 'Coffee and books' },
      { title: 'Morning walk', description: 'Outdoors' },
    ],
    country: 'US',
  } as any;
  assert.equal(hasChannelFinanceAdjacentWithoutDecisiveActiveTrading(playlistFinAdj), true);

  // Weak hashtag/URL/email tokens must not trigger finance-adjacent deferral.
  assert.equal(isFinanceAdjacentWithoutActiveTrading('Pasta recipes #investing https://broker.example tax@example.com'), false);
  // Explicit disclaimer finance clause still protects from strict unrelated rejection.
  assert.equal(isFinanceAdjacentWithoutActiveTrading('Disclaimer: licensed insurance agent.'), true);
  const strict = evaluateStrictRejection({
    channelId: 'UC_INS_DISC',
    channelName: 'Chef Mario',
    description: 'Cooking pasta and baking bread recipes every week. Disclaimer: licensed insurance agent.',
    links: [],
    playlists: [],
    videos: [
      { title: 'Best pasta sauce recipe', description: 'Kitchen cooking meal tutorial' },
      { title: 'Sourdough bread baking', description: 'Chef dessert pastry guide' },
    ],
    country: 'US',
  } as any);
  assert.equal(strict, null);
});

test('Korean slang 손절 does not trigger active trading, while spaced and unspaced Hangul trading terms match', () => {
  assert.equal(hasActiveTradingEvidence('친구 손절했다 정말 힘들었어'), false);
  assert.equal(hasActiveTradingEvidence('오늘 손절가 설정과 스캘핑 매매기법 정리'), true);
  assert.equal(hasActiveTradingEvidence('정확한 손절라인과 손절타이밍 잡기'), true);
  assert.equal(textMatchesTerm('익절 단타 매매', '익절'), true);
  assert.equal(textMatchesTerm('익절 단타 매매', '단타'), true);
  const packs = contentLanguagePacks(
    { channel_name: '주식 채널', description: '익절 단타 스캘핑' },
    getLayeredKnowledgeContext('United States'),
  );
  assert.ok(packs.some((p) => p.languageCode === 'ko'));
});

test('claimPolarity detects negation in newly added languages without intra-word false positives', () => {
  const koNeg = findScopedTermMatches('절대 수익보장 없다', ['수익보장'], 'ko');
  assert.equal(koNeg[0]?.polarity, 'NEGATED');
  const faNeg = findScopedTermMatches('بدون سود تضمینی در بازار', ['سود تضمینی'], 'fa');
  assert.equal(faNeg[0]?.polarity, 'NEGATED');
  const ruNeg = findScopedTermMatches('нет гарантированная прибыль здесь', ['гарантированная прибыль'], 'ru');
  assert.equal(ruNeg[0]?.polarity, 'NEGATED');
  const thNeg = findScopedTermMatches('ไม่มี กำไรการันตี ในการลงทุน', ['กำไรการันตี'], 'th');
  assert.equal(thNeg[0]?.polarity, 'NEGATED');
  // Ordinary Devanagari ("चैनल") and Cyrillic ("бизнес") words must NOT trigger negation.
  const hiAssert = findScopedTermMatches('यह चैनल ट्रेडिंग', ['ट्रेडिंग'], 'hi');
  assert.equal(hiAssert[0]?.polarity, 'ASSERTED');
  const ruAssert = findScopedTermMatches('бизнес трейдинг канал', ['трейдинг'], 'ru');
  assert.equal(ruAssert[0]?.polarity, 'ASSERTED');
  // Arabic proclitic conjunctions (و/ف) attached to negation cues must still negate.
  const arWaLa = findScopedTermMatches('ولا ربح مضمون في السوق', ['ربح مضمون'], 'ar');
  assert.equal(arWaLa[0]?.polarity, 'NEGATED');
  const arWaLaysa = findScopedTermMatches('وليس تداول الأسهم للجميع', ['تداول الأسهم'], 'ar');
  assert.equal(arWaLaysa[0]?.polarity, 'NEGATED');
  const arFaLa = findScopedTermMatches('فلا توصيات مجانية هنا', ['توصيات مجانية'], 'ar');
  assert.equal(arFaLa[0]?.polarity, 'NEGATED');
  // Korean words containing 못 (잘못/못생긴) must NOT trigger negation.
  const koJalmot = findScopedTermMatches('개미들이 잘못 알고 있는 손절 타이밍', ['손절 타이밍'], 'ko');
  assert.equal(koJalmot[0]?.polarity, 'ASSERTED');
  const koUgly = findScopedTermMatches('못생긴 차트분석 강의', ['차트분석'], 'ko');
  assert.equal(koUgly[0]?.polarity, 'ASSERTED');
  // Mixed-script Hinglish must still apply English negation cues.
  const hiEnNeg = findScopedTermMatches('हिंदी में | never use stop loss', ['stop loss'], 'hi');
  assert.equal(hiEnNeg[0]?.polarity, 'NEGATED');
  // Numeric "No.1" labels must NOT trigger English negation in mixed-script text.
  const koNo1 = findScopedTermMatches('No.1 트레이딩 차트분석 채널', ['차트분석'], 'ko');
  assert.equal(koNo1[0]?.polarity, 'ASSERTED');
  // Post-term Korean negation (both spaced and attached).
  const koPostSpaced = findScopedTermMatches('수익보장 없다', ['수익보장'], 'ko');
  assert.equal(koPostSpaced[0]?.polarity, 'NEGATED');
  const koPostAttached = findScopedTermMatches('수익보장없다', ['수익보장'], 'ko');
  assert.equal(koPostAttached[0]?.polarity, 'NEGATED');
});

test('sampleLivePrevalence ledger CTE includes undecided PENDING candidates and skips empty-evidence rows', async () => {
  const { LATEST_ADMISSION_CTE, hasUsableSampleEvidence } = await import('../../scripts/sampleLivePrevalence.ts');
  assert.match(LATEST_ADMISSION_CTE, /'PENDING'/);
  assert.match(LATEST_ADMISSION_CTE, /NOT EXISTS\s*\(/i);
  assert.equal(hasUsableSampleEvidence({ channelName: '  ', description: '', videos: [{ title: '', description: '' }], links: [] }), false);
  assert.equal(hasUsableSampleEvidence({ channelName: 'FX Lab', description: '', videos: [], links: [] }), true);
  assert.equal(hasUsableSampleEvidence({ channelName: '', description: '', videos: [{ title: 'NQ recap' }], links: [] }), true);
});
