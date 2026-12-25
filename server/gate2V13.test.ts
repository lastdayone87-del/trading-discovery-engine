import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RawChannelInput } from './evidenceEngine/types.ts';
import {
  evaluateGate2V13Direct,
  gate2ScoringInput,
  shouldFetchCascadeRss,
} from './ingestionPipeline.ts';
import { CLASSIFIER_V13_DIRECT_METHOD } from './classifierV13/directClassification.ts';
import { ADMISSION_V13_TAU_T, scoreClassifierV13Snapshot } from './classifierV13/scorer.ts';

function baseInput(overrides: Partial<RawChannelInput> = {}): RawChannelInput {
  return {
    channel_id: 'UCtest000000000000000001',
    channel_name: 'Test Trading Channel',
    description: 'Price action trading setups and risk management.',
    country: 'FR',
    videos: [{ title: 'EURUSD Breakout Strategy & Risk Management Setup' }],
    video_titles: ['EURUSD Breakout Strategy & Risk Management Setup'],
    video_descriptions: ['Walkthrough of entry, stop-loss, and take-profit levels.'],
    external_links: ['https://example.com/chart'],
    enrichment_stage: 1,
    ...overrides,
  };
}

test('Projet Dividendes real sparse evidence is blocked by v13 evidence floor before scoring', async () => {
  const input = baseInput({
    channel_id: 'UCCPqJGig4M-De2zrNXohz1A',
    channel_name: 'Projet Dividendes',
    description: 'Chaîne qui analyse les sociétés boursière versant un dividende 📈',
    videos: [{ title: 'search snippet trading forex' }],
    video_titles: ['search snippet trading forex'],
    video_descriptions: ['search snippet'],
    external_links: [],
    enrichment_stage: 0,
    videoDescriptionsAuthoritative: false,
    search_match_context: { type: 'VIDEO', title: 'matched via query' },
  });

  const { scoringInput, retrievalOnlyScoring } = gate2ScoringInput(input);
  assert.equal(retrievalOnlyScoring, true);
  assert.deepEqual(scoringInput.videos, []);
  assert.deepEqual(scoringInput.video_titles, []);
  assert.deepEqual(scoringInput.video_descriptions, []);

  let scored = false;
  const result = await evaluateGate2V13Direct(scoringInput, {
    channelId: input.channel_id,
    channelName: input.channel_name,
    env: {},
    scoreSnapshot: async () => {
      scored = true;
      return { pT: 0.99, pN: 0.01, pA: 0, version: 'classifier-v13-me5-int8-1', modelSha256: 'abc123' };
    },
  });

  assert.equal(scored, false, '65-char bio with no authoritative videos must fail evidence floor before scoring');
  assert.equal(result, null);
});

test('Projet Dividendes with dividend-investing videos stays below v13 auto-T threshold (when local model exists)', async (t) => {
  const modelPath = join(process.cwd(), 'server', 'classifierV13', 'model.int8.onnx');
  if (!existsSync(modelPath)) {
    t.skip('server/classifierV13/model.int8.onnx not present');
    return;
  }

  const input = baseInput({
    channel_id: 'UCCPqJGig4M-De2zrNXohz1A',
    channel_name: 'Projet Dividendes',
    description: 'Chaîne qui analyse les sociétés boursière versant un dividende 📈',
    videos: [
      { title: 'Analyse Air Liquide : dividende et valorisation boursière' },
      { title: 'Top 5 actions à dividendes mensuels pour rente passive' },
      { title: 'Pourquoi j’achète LVMH et TotalEnergies pour le long terme' },
    ],
    video_titles: [
      'Analyse Air Liquide : dividende et valorisation boursière',
      'Top 5 actions à dividendes mensuels pour rente passive',
      'Pourquoi j’achète LVMH et TotalEnergies pour le long terme',
    ],
    video_descriptions: [],
    external_links: [],
    enrichment_stage: 1,
    videoDescriptionsAuthoritative: true,
  });

  let capturedScore: Awaited<ReturnType<typeof scoreClassifierV13Snapshot>> | null = null;
  const direct = await evaluateGate2V13Direct(input, {
    channelId: input.channel_id,
    channelName: input.channel_name,
    env: {},
    scoreSnapshot: async (snapshot, links) => {
      capturedScore = await scoreClassifierV13Snapshot(snapshot, links);
      return capturedScore;
    },
  });
  assert.ok(capturedScore, 'local v13 scorer must run and return scores instead of failing silently');
  assert.ok(Number.isFinite(capturedScore.pT), `expected finite pT, got ${capturedScore.pT}`);
  assert.ok(
    capturedScore.pT < ADMISSION_V13_TAU_T,
    `expected dividend-investing channel pT < ${ADMISSION_V13_TAU_T}, got ${capturedScore.pT}`,
  );
  assert.equal(direct, null, 'dividend-investing channel must not be auto-admitted by v13');
});

test('evaluateGate2V13Direct returns non-semantic CLASSIFIER_V13_DIRECT when pT >= 0.93', async () => {
  const input = baseInput({
    external_links: ['https://tradingview.com/u/demo', ''],
  });
  let seenLinks: string[] = [];

  const direct = await evaluateGate2V13Direct(input, {
    channelId: input.channel_id,
    channelName: input.channel_name,
    env: {},
    scoreSnapshot: async (_snapshot, links) => {
      seenLinks = links || [];
      return {
        pT: 0.96,
        pN: 0.02,
        pA: 0.02,
        version: 'classifier-v13-me5-int8-1',
        modelSha256: 'f5c0888fe75d7bd39d468b23417c8831247b70078ecc19e72041df3d86676842',
      };
    },
  });

  assert.deepEqual(seenLinks, ['https://tradingview.com/u/demo']);
  assert.ok(direct);
  assert.equal(direct.result.status, 'TRADING_CONFIRMED');
  assert.equal(direct.result.breakdown.ai_reviewed, false);
  assert.equal(direct.result.breakdown.classification_method, CLASSIFIER_V13_DIRECT_METHOD);
  assert.equal(direct.decision.status, 'TRADING_CONFIRMED');
  assert.equal(direct.decision.classificationMethod, CLASSIFIER_V13_DIRECT_METHOD);
  assert.equal(direct.decision.positiveEvidence[0]?.provenance.provider, 'classifier_v13');
  assert.equal(direct.decision.deterministicRouting?.semanticUsed, false);
  assert.equal(direct.decision.deterministicRouting?.semanticAttempted, false);
  assert.deepEqual(direct.decision.deterministicRouting?.reasonCodes, ['CLASSIFIER_V13_AUTO_T']);
});

test('evaluateGate2V13Direct returns null on uncertain or non-finite scores and honors CLASSIFIER_V13_TAU_T', async () => {
  assert.equal(ADMISSION_V13_TAU_T, 0.93);
  const input = baseInput();

  for (const pT of [0.85, 0.9299, Number.NaN, Number.POSITIVE_INFINITY]) {
    const out = await evaluateGate2V13Direct(input, {
      env: {},
      scoreSnapshot: async () => ({
        pT,
        pN: 0.05,
        pA: 0.05,
        version: 'classifier-v13-me5-int8-1',
        modelSha256: 'abc',
      }),
    });
    assert.equal(out, null, `expected null for pT=${pT}`);
  }

  const belowDefault = await evaluateGate2V13Direct(input, {
    env: {},
    scoreSnapshot: async () => ({ pT: 0.90, pN: 0.05, pA: 0.05, version: 'classifier-v13-me5-int8-1', modelSha256: 'abc' }),
  });
  assert.equal(belowDefault, null);

  const aboveOverride = await evaluateGate2V13Direct(input, {
    env: { CLASSIFIER_V13_TAU_T: '0.88' },
    scoreSnapshot: async () => ({ pT: 0.90, pN: 0.05, pA: 0.05, version: 'classifier-v13-me5-int8-1', modelSha256: 'abc' }),
  });
  assert.ok(aboveOverride);
  assert.equal(aboveOverride.decision.classificationMethod, CLASSIFIER_V13_DIRECT_METHOD);
});

test('evaluateGate2V13Direct honors CLASSIFIER_V13_ADMISSION_ENABLED kill switch', async () => {
  const input = baseInput();
  for (const value of ['false', '0', 'off', 'no', 'disabled']) {
    let called = false;
    const out = await evaluateGate2V13Direct(input, {
      env: { CLASSIFIER_V13_ADMISSION_ENABLED: value },
      scoreSnapshot: async () => {
        called = true;
        return { pT: 0.99, pN: 0.01, pA: 0, version: 'classifier-v13-me5-int8-1', modelSha256: 'abc' };
      },
    });
    assert.equal(called, false, `kill switch value '${value}' must skip scoring`);
    assert.equal(out, null);
  }
});

test('evaluateGate2V13Direct falls through cleanly when model is missing or scorer throws', async () => {
  const input = baseInput();
  const out = await evaluateGate2V13Direct(input, {
    env: {},
    channelId: input.channel_id,
    channelName: input.channel_name,
    scoreSnapshot: async () => {
      throw new Error('CLASSIFIER_V13_MODEL_MISSING');
    },
  });
  assert.equal(out, null);
});

test('gate2ScoringInput strips retrieval-only stage-0 snippets before v13 scoring', async () => {
  const stage0Snippet = baseInput({
    description: 'A'.repeat(220),
    enrichment_stage: 0,
    videoDescriptionsAuthoritative: false,
    search_match_context: { type: 'VIDEO', title: 'youtube search hit' },
    videos: [{ title: 'SNIPPET_ONLY_TITLE' }],
    video_titles: ['SNIPPET_ONLY_TITLE'],
    video_descriptions: ['SNIPPET_ONLY_DESC'],
  });
  const stripped = gate2ScoringInput(stage0Snippet);
  assert.equal(stripped.retrievalOnlyScoring, true);
  assert.deepEqual(stripped.scoringInput.videos, []);
  assert.deepEqual(stripped.scoringInput.video_titles, []);
  assert.deepEqual(stripped.scoringInput.video_descriptions, []);

  let capturedTitles: string[] = ['uninitialized'];
  await evaluateGate2V13Direct(stripped.scoringInput, {
    env: {},
    scoreSnapshot: async (snapshot) => {
      capturedTitles = snapshot.titles;
      return { pT: 0.5, pN: 0.3, pA: 0.2, version: 'classifier-v13-me5-int8-1', modelSha256: 'abc' };
    },
  });
  assert.deepEqual(capturedTitles, []);

  const enriched = gate2ScoringInput(baseInput({
    enrichment_stage: 1,
    search_match_context: { type: 'VIDEO', title: 'youtube search hit' },
  }));
  assert.equal(enriched.retrievalOnlyScoring, false);
  assert.equal(enriched.scoringInput.video_titles?.length, 1);

  const authoritative = gate2ScoringInput(baseInput({
    enrichment_stage: 0,
    videoDescriptionsAuthoritative: true,
    search_match_context: { type: 'VIDEO', title: 'youtube search hit' },
  }));
  assert.equal(authoritative.retrievalOnlyScoring, false);
  assert.equal(authoritative.scoringInput.video_titles?.length, 1);

  const noSearchContext = gate2ScoringInput(baseInput({
    enrichment_stage: 0,
    videoDescriptionsAuthoritative: false,
    search_match_context: undefined,
  }));
  assert.equal(noSearchContext.retrievalOnlyScoring, false);
  assert.equal(noSearchContext.scoringInput.video_titles?.length, 1);
});

test('shouldFetchCascadeRss preserves quota-free RSS fetch whenever v13 or GLM is enabled', () => {
  assert.equal(shouldFetchCascadeRss({ v13Enabled: true, glmEnabled: false }), true);
  assert.equal(shouldFetchCascadeRss({ v13Enabled: false, glmEnabled: true }), true);
  assert.equal(shouldFetchCascadeRss({ v13Enabled: true, glmEnabled: true }), true);
  assert.equal(shouldFetchCascadeRss({ v13Enabled: false, glmEnabled: false }), false);
});
