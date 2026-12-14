import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ADMISSION_V12_TAU_T,
  admissionV12EvidenceFloorMet,
  classifierV12AdmissionEnabled,
  evaluatePreSemanticGate,
  withAdmissionEvidenceFields,
} from './preSemanticGate.ts';
import { buildClassifierV12DirectClassification } from '../classifierV12/directClassification.ts';
import { tradingCitations } from './deterministic.ts';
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

test('Qwen validated NT row wins over a firing v12 score (authority preserved)', async () => {
  const outcome = await evaluatePreSemanticGate(richSnapshot, {
    env: { QWEN_DIRECT_APPLY_ENABLED: 'true' } as NodeJS.ProcessEnv,
    lookupQwenDirect: async () => qwenRow('NON_TRADING') as any,
    scoreV12: () => ({ pT: 0.99, pN: 0.005, pA: 0.005 }),
  });
  assert.equal(outcome.kind, 'QWEN_DIRECT');
  if (outcome.kind === 'QWEN_DIRECT') assert.equal(outcome.row.status, 'NON_TRADING');
});

test('v12 fires only at/above admission tau with evidence floor met', async () => {
  const below = await evaluatePreSemanticGate(richSnapshot, {
    env: {} as NodeJS.ProcessEnv,
    scoreV12: () => ({ pT: ADMISSION_V12_TAU_T - 0.01, pN: 0.1, pA: 0.2 }),
  });
  assert.equal(below.kind, 'PASS');
  const at = await evaluatePreSemanticGate(richSnapshot, {
    env: {} as NodeJS.ProcessEnv,
    scoreV12: () => ({ pT: ADMISSION_V12_TAU_T, pN: 0.05, pA: 0.1 }),
  });
  assert.equal(at.kind, 'V12_AUTO_T');
});

test('evidence floor blocks name-only sparse snapshots regardless of score', async () => {
  const sparse: QwenEvidenceSnapshot = { channelName: 'Trading Akademie', description: '', titles: [], descriptions: [] };
  assert.equal(admissionV12EvidenceFloorMet(sparse), false);
  const outcome = await evaluatePreSemanticGate(sparse, {
    scoreV12: () => ({ pT: 0.99, pN: 0.005, pA: 0.005 }),
  });
  assert.equal(outcome.kind, 'PASS');
  // A substantive bio alone (no titles) still passes the floor.
  const bioOnly: QwenEvidenceSnapshot = { ...sparse, description: 'd'.repeat(250) };
  assert.equal(admissionV12EvidenceFloorMet(bioOnly), true);
});

test('admission kill switch off: v12 never scored, Qwen lookup still honoured', async () => {
  let scored = false;
  const outcome = await evaluatePreSemanticGate(richSnapshot, {
    env: { QWEN_DIRECT_APPLY_ENABLED: 'true', CLASSIFIER_V12_ADMISSION_ENABLED: 'false' } as NodeJS.ProcessEnv,
    lookupQwenDirect: async () => qwenRow('TRADING_CONFIRMED') as any,
    scoreV12: () => { scored = true; return { pT: 0.99, pN: 0.005, pA: 0.005 }; },
  });
  assert.equal(outcome.kind, 'QWEN_DIRECT');
  assert.equal(scored, false);
  assert.equal(classifierV12AdmissionEnabled({ CLASSIFIER_V12_ADMISSION_ENABLED: 'off' } as NodeJS.ProcessEnv), false);
  assert.equal(classifierV12AdmissionEnabled({} as NodeJS.ProcessEnv), true);
});

test('Qwen lookup is skipped entirely when direct-apply is off', async () => {
  let lookedUp = false;
  const outcome = await evaluatePreSemanticGate(richSnapshot, {
    env: {} as NodeJS.ProcessEnv,
    lookupQwenDirect: async () => { lookedUp = true; return qwenRow('NON_TRADING') as any; },
    scoreV12: () => ({ pT: 0.1, pN: 0.1, pA: 0.8 }),
  });
  assert.equal(lookedUp, false);
  assert.equal(outcome.kind, 'PASS');
});

test('admission citation enrichment makes synthesized decisions citable', () => {
  const evidence = {
    channelId: 'UC_TEST',
    channelName: 'Live Futures Trader',
    description: 'Daily NQ futures sessions with order flow breakdowns.',
    videos: [
      { id: 'v1', title: 'NQ live trade recap', description: 'Order flow session review' },
      { id: 'v2', title: 'ES execution breakdown', description: '' },
    ],
    links: [],
    playlists: [],
    country: 'US',
  } as unknown as AdmissionEvidence;
  const rawInput = {
    channel_id: 'UC_TEST',
    channel_name: evidence.channelName,
    description: evidence.description,
    videos: evidence.videos,
  } as any;
  const built = buildClassifierV12DirectClassification(rawInput, { pT: 0.9, pN: 0.05, pA: 0.05 });
  assert.equal(tradingCitations(evidence, built.decision).length, 0, 'un-enriched builder decision must not cite (proves the gap)');
  const enriched = withAdmissionEvidenceFields(built.decision, evidence);
  const citations = tradingCitations(evidence, enriched);
  assert.ok(citations.length >= 1, `expected at least one citation (admission gate requirement), got ${JSON.stringify(citations)}`);
});

test('Qwen projector excludes GLM-active channels (single park owner)', () => {
  const projector = readFileSync(new URL('../qwenLane/projector.ts', import.meta.url), 'utf8');
  assert.match(projector, /GLM_CLASSIFY_CHANNEL/);
  assert.match(projector, /NOT EXISTS \(SELECT 1 FROM jobs j\s+WHERE j\.type='GLM_CLASSIFY_CHANNEL'/);
});

test('Qwen lookup failures propagate (never indistinguishable from no row)', async () => {
  await assert.rejects(
    evaluatePreSemanticGate(richSnapshot, {
      env: { QWEN_DIRECT_APPLY_ENABLED: 'true' } as NodeJS.ProcessEnv,
      lookupQwenDirect: async () => { throw new Error('db down'); },
      scoreV12: () => ({ pT: 0.99, pN: 0.005, pA: 0.005 }),
    }),
    /db down/,
  );
});

test('admission v12 gate is independent of the Gate-2 v12 kill switch', async () => {
  const outcome = await evaluatePreSemanticGate(richSnapshot, {
    env: { CLASSIFIER_V12_ENABLED: 'false' } as NodeJS.ProcessEnv,
    scoreV12: () => ({ pT: 0.95, pN: 0.02, pA: 0.03 }),
  });
  assert.equal(outcome.kind, 'V12_AUTO_T');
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

test('display labels: model-backed versioning, own-property guard, heuristic', async () => {
  const { classifierDisplayLabel, classifierDisplayLabelWithVersion } = await import('../../src/classifierLabels.ts');
  assert.equal(classifierDisplayLabel('DETERMINISTIC_EVIDENCE', 'gemini-2.5-flash'), 'Deterministic');
  assert.equal(classifierDisplayLabelWithVersion('DETERMINISTIC_EVIDENCE', 'gemini-2.5-flash'), 'Deterministic', 'no spurious model suffix on deterministic rows');
  assert.equal(classifierDisplayLabelWithVersion('AI_SEMANTIC_CLASSIFIER', 'gemini-2.5-flash'), 'Gemini · 2.5-flash');
  assert.equal(classifierDisplayLabelWithVersion('QWEN_DIRECT', 'qwen3-4b-instruct-2507-q4_k_m'), 'Qwen · qwen3-4b-instruct-2507-q4_k_m');
  assert.equal(classifierDisplayLabel('CLASSIFIER_V12_DIRECT'), 'v12');
  assert.equal(classifierDisplayLabel('GLM_CASCADE_DIRECT'), 'GLM');
  assert.equal(classifierDisplayLabel('HEURISTIC_ONLY'), 'Heuristic');
  assert.equal(classifierDisplayLabel('constructor' as any), null);
  assert.equal(classifierDisplayLabel('AI_SEMANTIC_CLASSIFIER', 'llama-3.3-70b-versatile'), 'Groq');
});
