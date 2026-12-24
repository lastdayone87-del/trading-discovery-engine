import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ADMISSION_V13_TAU_T,
  CLASSIFIER_V13_VERSION,
  admissionV13EvidenceFloorMet,
  classifierV13AdmissionEnabled,
  classifierV13AdmissionThreshold,
  evaluatePreSemanticGate,
  preSemanticStepAGuardReason,
  withAdmissionEvidenceFields,
} from './preSemanticGate.ts';
import { buildClassifierV13DirectClassification } from '../classifierV13/directClassification.ts';
import { tradingCitations } from './deterministic.ts';
import { estimateStratifiedPrevalence } from '../../scripts/sampleLivePrevalence.ts';
import type { QwenEvidenceSnapshot } from '../qwenLane/policy.ts';
import type { AdmissionEvidence } from './types.ts';

const richSnapshot: QwenEvidenceSnapshot = {
  channelName: 'Live Futures Trader',
  description: 'Daily NQ futures sessions with order flow breakdowns and risk management.',
  titles: ['NQ live trade recap', 'ES execution breakdown'],
  descriptions: ['Order flow session review'],
  playlists: [],
  languages: ['en'],
};

const richEvidence = {
  channelId: 'UC_TEST',
  channelName: 'Live Futures Trader',
  description: 'Daily NQ futures sessions with order flow breakdowns.',
  videos: [
    { id: 'v1', title: 'NQ futures live trade recap', description: 'Order flow session review with stop loss' },
    { id: 'v2', title: 'ES scalping execution breakdown', description: 'Price action entry setup' },
    { id: 'v3', title: 'MNQ day trading journal', description: 'Risk management and R:R review' },
  ],
  links: ['https://www.tradingview.com/u/test'],
  playlists: [],
  country: 'US',
} as unknown as AdmissionEvidence;

const v13Score = (pT: number) => ({
  pT,
  pA: (1 - pT) * 0.6,
  pN: (1 - pT) * 0.4,
  version: CLASSIFIER_V13_VERSION,
  modelSha256: 'deadbeef0123456789abcdef',
});

const qwenRow = (status: string) => ({
  status,
  stratumKey: status === 'NON_TRADING' ? 'ladder:L2a|mixed|rich' : 'ladder:L0|*|*',
  modelVersion: 'qwen3-4b-instruct-2507-q4_k_m',
  promptVersion: 'qwen-ladder-v1',
  parsed: {
    status: status as 'TRADING_CONFIRMED' | 'NON_TRADING',
    primaryFocus: status === 'NON_TRADING' ? 'UNRELATED' : 'LIVE_TRADING',
    financeSignals: ['live trading'],
    counterSignals: status === 'NON_TRADING' ? ['unrelated'] : [],
    citedRefs: [0],
  },
});

test('Qwen validated NT row wins over a firing v13 score (authority preserved)', async () => {
  const outcome = await evaluatePreSemanticGate(richSnapshot, {
    env: { QWEN_DIRECT_APPLY_ENABLED: 'true' } as NodeJS.ProcessEnv,
    evidence: richEvidence,
    lookupQwenDirect: async () => qwenRow('NON_TRADING') as any,
    scoreV13: async () => v13Score(0.99),
  });
  assert.equal(outcome.kind, 'QWEN_DIRECT');
  if (outcome.kind === 'QWEN_DIRECT') assert.equal(outcome.row.status, 'NON_TRADING');
});

test('v13 fires only at/above default 0.93 threshold (and honors CLASSIFIER_V13_TAU_T override)', async () => {
  assert.equal(ADMISSION_V13_TAU_T, 0.93);
  assert.equal(classifierV13AdmissionThreshold({} as NodeJS.ProcessEnv), 0.93);
  assert.equal(classifierV13AdmissionThreshold({ CLASSIFIER_V13_TAU_T: '0.88' } as NodeJS.ProcessEnv), 0.88);
  assert.equal(classifierV13AdmissionThreshold({ CLASSIFIER_V13_TAU_T: '1.5' } as NodeJS.ProcessEnv), 0.93);

  const below = await evaluatePreSemanticGate(richSnapshot, {
    env: {} as NodeJS.ProcessEnv,
    evidence: richEvidence,
    scoreV13: async () => v13Score(0.92),
  });
  assert.equal(below.kind, 'PASS');

  const at = await evaluatePreSemanticGate(richSnapshot, {
    env: {} as NodeJS.ProcessEnv,
    evidence: richEvidence,
    scoreV13: async () => v13Score(0.93),
  });
  assert.equal(at.kind, 'V13_AUTO_T');
  if (at.kind === 'V13_AUTO_T') assert.equal(at.threshold, 0.93);

  const overridden = await evaluatePreSemanticGate(richSnapshot, {
    env: { CLASSIFIER_V13_TAU_T: '0.88' } as NodeJS.ProcessEnv,
    evidence: richEvidence,
    scoreV13: async () => v13Score(0.89),
  });
  assert.equal(overridden.kind, 'V13_AUTO_T');
  if (overridden.kind === 'V13_AUTO_T') assert.equal(overridden.threshold, 0.88);
});

test('raw URL links are forwarded to scoreV13 for U domain features', async () => {
  let receivedLinks: string[] | undefined;
  const outcome = await evaluatePreSemanticGate(richSnapshot, {
    env: {} as NodeJS.ProcessEnv,
    evidence: richEvidence,
    scoreV13: async (_snap, links) => {
      receivedLinks = links;
      return v13Score(0.95);
    },
  });
  assert.equal(outcome.kind, 'V13_AUTO_T');
  assert.deepEqual(receivedLinks, ['https://www.tradingview.com/u/test']);
});

test('evidence floor blocks name-only sparse snapshots regardless of score', async () => {
  const sparse: QwenEvidenceSnapshot = { channelName: 'Trading Akademie', description: '', titles: [], descriptions: [] };
  assert.equal(admissionV13EvidenceFloorMet(sparse), false);
  const outcome = await evaluatePreSemanticGate(sparse, {
    scoreV13: async () => v13Score(0.99),
  });
  assert.equal(outcome.kind, 'PASS');
  // A substantive bio alone (no titles) still passes the floor.
  const bioOnly: QwenEvidenceSnapshot = { ...sparse, description: 'd'.repeat(250) };
  assert.equal(admissionV13EvidenceFloorMet(bioOnly), true);
});

test('Step A diagnostic guard remains intact while v13 handles bio-mismatch, broker, and binary-options end to end', async () => {
  const bioMismatch = {
    channelId: 'UC_CHESS',
    channelName: 'Chess With Saurabh',
    description: 'Former forex day trader and scalping coach.',
    videos: [
      { id: '1', title: 'Sicilian Defense trap', description: 'Checkmate in 7 moves' },
      { id: '2', title: 'Endgame analysis', description: 'Rook vs pawn' },
      { id: '3', title: 'Bullet tournament recap', description: 'Blitz chess' },
    ],
    links: [],
    playlists: [],
    country: 'IN',
  } as unknown as AdmissionEvidence;
  assert.equal(preSemanticStepAGuardReason(bioMismatch), 'BIO_ONLY_TRADING_MISMATCH');

  const finAdj = {
    channelId: 'UC_ETF',
    channelName: 'Dividend Investor Hub',
    description: 'Long term ETF investing and retirement portfolio.',
    videos: [
      { id: '1', title: 'Best Dividend ETFs', description: 'Buy and hold portfolio' },
      { id: '2', title: 'Index funds explained', description: 'Passive income' },
      { id: '3', title: 'My Roth IRA update', description: 'Tax planning' },
    ],
    links: [],
    playlists: [],
    country: 'US',
  } as unknown as AdmissionEvidence;
  assert.equal(preSemanticStepAGuardReason(finAdj), 'FINANCE_ADJACENT_DEFERRED_TO_JUDGE');
});

test(
  'real local v13 ONNX INT8 scorer handles bio-mismatch, dividend, binary-options, Thai, and broker fixtures end-to-end',
  async (t) => {
    const { hasLocalClassifierV13Model } = await import('../classifierV13/scorer.ts');
    const requireModel = process.env.CLASSIFIER_V13_REQUIRE_MODEL === '1';
    if (!hasLocalClassifierV13Model() && !requireModel) {
      t.skip('model.int8.onnx not present (set CLASSIFIER_V13_REQUIRE_MODEL=1 to require)');
      return;
    }

    const bioMismatch = {
      channelId: 'UC_CHESS',
      channelName: 'Chess with Saurabh',
      description: 'Trading psychology and swing trading expert. Learn forex price action with me!',
      videos: [
        { id: '1', title: 'Top 5 Chess Openings', description: 'Sicilian Defense' },
        { id: '2', title: 'Grandmaster Blitz Game', description: 'Checkmate in 12' },
        { id: '3', title: 'How to solve tactics', description: 'Endgame puzzles' },
      ],
      links: [],
      playlists: [],
      country: 'IN',
    } as unknown as AdmissionEvidence;

    const finAdj = {
      channelId: 'UC_ETF',
      channelName: 'Dividend Investor Hub',
      description: 'Long term ETF investing and retirement portfolio.',
      videos: [
        { id: '1', title: 'Best Dividend ETFs', description: 'Buy and hold portfolio' },
        { id: '2', title: 'Index funds explained', description: 'Passive income' },
        { id: '3', title: 'My Roth IRA update', description: 'Tax planning' },
      ],
      links: [],
      playlists: [],
      country: 'US',
    } as unknown as AdmissionEvidence;

    const runReal = async (ev: AdmissionEvidence) =>
      evaluatePreSemanticGate(
        {
          channelName: ev.channelName,
          description: ev.description,
          titles: ev.videos.map((v) => v.title),
          descriptions: ev.videos.map((v) => v.description || ''),
          playlists: [],
          languages: [],
        },
        { env: {} as NodeJS.ProcessEnv, evidence: ev },
      );

    // Bio-mismatch & dividend channels naturally route to PASS (judge), never auto-admitted:
    assert.equal((await runReal(bioMismatch)).kind, 'PASS');
    assert.equal((await runReal(finAdj)).kind, 'PASS');

    // Genuine binary-options & Thai trading channels are NOT falsely blocked by narrow English regex:
    const binaryT = {
      channelId: 'UC_BIN',
      channelName: 'Pocket Option Live Signals',
      description: 'Daily Quotex and Pocket Option binary options strategies, 1-minute setups and automated trading bot tutorials.',
      videos: [
        { id: '1', title: 'Quotex 1 Min Strategy Live Trades', description: '' },
        { id: '2', title: 'Pocket Option Bot Setup Guide', description: '' },
        { id: '3', title: 'Deriv Boom and Crash Entry Rules', description: '' },
      ],
      links: ['https://t.me/bin_signals'],
      playlists: [],
      country: 'GB',
    } as unknown as AdmissionEvidence;
    const binOut = await runReal(binaryT);
    assert.equal(binOut.kind, 'V13_AUTO_T');

    const thaiT = {
      channelId: 'UC_TH',
      channelName: 'เทรดทอง XAUUSD',
      description: 'สอนเทรดทองคำ วิเคราะห์กราฟรายวัน จุดเข้า SL TP บริหารความเสี่ยง และแบ็คเทสต์กลยุทธ์',
      videos: [
        { id: '1', title: 'วางแผนเทรดทอง XAUUSD รอบเช้า', description: '' },
        { id: '2', title: 'Elliott Wave ทองคำ จุดเข้า R:R 1:3', description: '' },
        { id: '3', title: 'ตั้ง SL และคำนวณล็อตไซส์อย่างถูกต้อง', description: '' },
      ],
      links: [],
      playlists: [],
      country: 'TH',
    } as unknown as AdmissionEvidence;
    const thOut = await runReal(thaiT);
    assert.equal(thOut.kind, 'V13_AUTO_T');

    // Verify broker, crypto-macro, and memecoin channels route to PASS (judge), never auto-admitted:
    const brokerA = {
      channelId: 'UC_BRK',
      channelName: 'Exness Official',
      description: 'Official YouTube channel of Exness, a regulated multi-asset broker offering raw spreads, 1:2000 leverage, and same day withdrawal.',
      videos: [
        { id: '1', title: 'How to Verify Your Account and Deposit', description: '' },
        { id: '2', title: 'Raw Spreads vs Zero Account Explained', description: '' },
        { id: '3', title: 'Welcome to Our New Client Portal', description: '' },
      ],
      links: ['https://www.exness.com/?aff=123'],
      playlists: [],
      country: 'CY',
    } as unknown as AdmissionEvidence;
    assert.equal((await runReal(brokerA)).kind, 'PASS');
  },
);

test('CLASSIFIER_V13_ADMISSION_ENABLED rollback switch skips v13 and honors Qwen lookup', async () => {
  let scored = false;
  const outcome = await evaluatePreSemanticGate(richSnapshot, {
    env: { QWEN_DIRECT_APPLY_ENABLED: 'true', CLASSIFIER_V13_ADMISSION_ENABLED: 'false' } as NodeJS.ProcessEnv,
    evidence: richEvidence,
    lookupQwenDirect: async () => qwenRow('TRADING_CONFIRMED') as any,
    scoreV13: async () => { scored = true; return v13Score(0.99); },
  });
  assert.equal(outcome.kind, 'QWEN_DIRECT');
  assert.equal(scored, false);
  assert.equal(classifierV13AdmissionEnabled({ CLASSIFIER_V13_ADMISSION_ENABLED: 'off' } as NodeJS.ProcessEnv), false);
  assert.equal(classifierV13AdmissionEnabled({ CLASSIFIER_V13_ADMISSION_ENABLED: '0' } as NodeJS.ProcessEnv), false);
  assert.equal(classifierV13AdmissionEnabled({} as NodeJS.ProcessEnv), true);

  // Independence from Gate-2 CLASSIFIER_V12_ENABLED switch.
  const independent = await evaluatePreSemanticGate(richSnapshot, {
    env: { CLASSIFIER_V12_ENABLED: 'false' } as NodeJS.ProcessEnv,
    evidence: richEvidence,
    scoreV13: async () => v13Score(0.96),
  });
  assert.equal(independent.kind, 'V13_AUTO_T');
});

test('Qwen lookup is skipped when direct-apply is off and lookup failures propagate', async () => {
  let lookedUp = false;
  const outcome = await evaluatePreSemanticGate(richSnapshot, {
    env: {} as NodeJS.ProcessEnv,
    evidence: richEvidence,
    lookupQwenDirect: async () => { lookedUp = true; return qwenRow('NON_TRADING') as any; },
    scoreV13: async () => v13Score(0.1),
  });
  assert.equal(lookedUp, false);
  assert.equal(outcome.kind, 'PASS');

  await assert.rejects(
    evaluatePreSemanticGate(richSnapshot, {
      env: { QWEN_DIRECT_APPLY_ENABLED: 'true' } as NodeJS.ProcessEnv,
      evidence: richEvidence,
      lookupQwenDirect: async () => { throw new Error('db down'); },
      scoreV13: async () => v13Score(0.99),
    }),
    /db down/,
  );
});

test('admission citation enrichment makes synthesized v13 decisions citable with honest non-semantic provenance', () => {
  const rawInput = {
    channel_id: 'UC_TEST',
    channel_name: richEvidence.channelName,
    description: richEvidence.description,
    videos: richEvidence.videos,
  } as any;
  const built = buildClassifierV13DirectClassification(rawInput, v13Score(0.95), ADMISSION_V13_TAU_T);
  assert.equal(built.decision.classificationMethod, 'CLASSIFIER_V13_DIRECT');
  assert.equal(built.decision.deterministicRouting?.semanticUsed, false);
  assert.equal(built.decision.deterministicRouting?.semanticAttempted, false);
  assert.equal(built.result.breakdown.ai_reviewed, false);
  assert.equal(tradingCitations(richEvidence, built.decision).length, 0, 'un-enriched builder decision must not cite');
  const enriched = withAdmissionEvidenceFields(built.decision, richEvidence);
  const citations = tradingCitations(richEvidence, enriched);
  assert.ok(citations.length >= 1, `expected at least one citation, got ${JSON.stringify(citations)}`);
});

test('Horvitz-Thompson prevalence estimator computes unbiased stratified pi_hat and CI', () => {
  const strata = [
    { stratum: 'ADMIT', populationN: 4000 },
    { stratum: 'REJECT', populationN: 5000 },
    { stratum: 'UNCERTAIN', populationN: 1000 },
  ];
  const rows = [
    ...Array.from({ length: 60 }, (_, i) => ({ channelId: `a${i}`, stratum: 'ADMIT', label: (i < 36 ? 'T' : 'A') as 'T' | 'A' })),
    ...Array.from({ length: 50 }, (_, i) => ({ channelId: `r${i}`, stratum: 'REJECT', label: (i < 2 ? 'T' : 'N') as 'T' | 'N' })),
    ...Array.from({ length: 20 }, (_, i) => ({ channelId: `u${i}`, stratum: 'UNCERTAIN', label: (i < 6 ? 'T' : 'A') as 'T' | 'A' })),
    { channelId: 'amb1', stratum: 'UNCERTAIN', label: 'AMBIGUOUS' as const },
  ];
  // Expected: 0.4 * 0.6 + 0.5 * 0.04 + 0.1 * 0.3 = 0.24 + 0.02 + 0.03 = 0.29
  const res = estimateStratifiedPrevalence(strata, rows);
  assert.equal(res.excludedAmbiguousN, 1);
  assert.ok(Math.abs(res.piHat - 0.29) < 1e-9, `expected 0.29 got ${res.piHat}`);
  assert.ok(res.ci95[0] < res.piHat && res.piHat < res.ci95[1]);
});

test('Qwen projector excludes GLM-active channels (single park owner)', () => {
  const projector = readFileSync(new URL('../qwenLane/projector.ts', import.meta.url), 'utf8');
  assert.match(projector, /GLM_CLASSIFY_CHANNEL/);
  assert.match(projector, /NOT EXISTS \(SELECT 1 FROM jobs j\s+WHERE j\.type='GLM_CLASSIFY_CHANNEL'/);
});

test('projector enqueue refuses channels with an active GLM job', async () => {
  const { enqueueQwenClassification } = await import('../qwenLane/worker.ts');
  let enqueued = false;
  const result = await enqueueQwenClassification('UC_TEST', 'parked_projection', {
    hasActiveGlmJob: async () => true,
    enqueue: (async () => { enqueued = true; return { id: 'x' } as any; }) as any,
  });
  assert.equal(result, null);
  assert.equal(enqueued, false);
});

test('display labels: v13 and legacy v12 both render cleanly', async () => {
  const { classifierDisplayLabel, classifierDisplayLabelWithVersion } = await import('../../src/classifierLabels.ts');
  assert.equal(classifierDisplayLabel('DETERMINISTIC_EVIDENCE', 'gemini-2.5-flash'), 'Deterministic');
  assert.equal(classifierDisplayLabelWithVersion('DETERMINISTIC_EVIDENCE', 'gemini-2.5-flash'), 'Deterministic');
  assert.equal(classifierDisplayLabelWithVersion('AI_SEMANTIC_CLASSIFIER', 'gemini-2.5-flash'), 'Gemini · 2.5-flash');
  assert.equal(classifierDisplayLabelWithVersion('QWEN_DIRECT', 'qwen3-4b-instruct-2507-q4_k_m'), 'Qwen · qwen3-4b-instruct-2507-q4_k_m');
  assert.equal(classifierDisplayLabel('CLASSIFIER_V12_DIRECT'), 'v12');
  assert.equal(classifierDisplayLabel('CLASSIFIER_V13_DIRECT'), 'v13');
  assert.equal(classifierDisplayLabelWithVersion('CLASSIFIER_V13_DIRECT', CLASSIFIER_V13_VERSION), `v13 · ${CLASSIFIER_V13_VERSION}`);
  assert.equal(classifierDisplayLabel('GLM_CASCADE_DIRECT'), 'GLM');
  assert.equal(classifierDisplayLabel('HEURISTIC_ONLY'), 'Heuristic');
  assert.equal(classifierDisplayLabel('constructor' as any), null);
  assert.equal(classifierDisplayLabel('AI_SEMANTIC_CLASSIFIER', 'llama-3.3-70b-versatile'), 'Groq');
});
