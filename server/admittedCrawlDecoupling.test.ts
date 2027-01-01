import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ALREADY_CONFIRMED_CHANNEL_SQL_GUARD,
  isNonAiClassificationJob,
  nonAiClassificationEligibilitySql,
} from './classificationDecoupling';
import { maybeRouteConfirmedChannelToGate3Crawl } from './queueManager';
import type { ChannelRecord } from '../src/types';

function makeChannel(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
  return {
    channel_id: 'UC_decouple_test',
    channel_name: 'FX Macro Desk',
    youtube_url: 'https://www.youtube.com/@fxmacrodesk',
    country: 'United States',
    country_status: 'CONFIRMED',
    confidence_score: 90,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'PENDING',
    scan_attempts: 0,
    discovery_source: 'automated_query',
    first_seen: '2027-01-01T00:00:00.000Z',
    last_checked: '2027-01-01T00:00:00.000Z',
    inspection_trail: [],
    trading_status: 'TRADING_CONFIRMED',
    admission_decision_id: 'dec-123',
    ...overrides,
  };
}

test('already TRADING_CONFIRMED channels bypass non-AI cooldown filters regardless of admitting provider', () => {
  const sql = nonAiClassificationEligibilitySql('$7', '$8');
  assert.ok(sql.includes(ALREADY_CONFIRMED_CHANNEL_SQL_GUARD));
  assert.match(sql, /c\.trading_status = 'TRADING_CONFIRMED'/);
  assert.match(sql, /payload->'candidate'->>'channelId'/);
  assert.match(sql, /payload->'raw'->>'channelId'/);
  assert.match(sql, /payload->>'channelId'/);

  // Untagged legacy / Qwen / Gemini / GLM payloads still pass when alreadyConfirmedTrading is true.
  for (const payload of [
    {},
    { candidate: { channelId: 'UC_1', admissionDecisionSource: 'SEMANTIC' } },
    { candidate: { channelId: 'UC_2', admissionDecisionSource: 'GEMINI_DECISION_2' } },
    { candidate: { channelId: 'UC_3', admissionDecisionSource: 'GLM' } },
    { candidate: { channelId: 'UC_4', admissionDecisionSource: 'DETERMINISTIC' } },
    { candidate: { channelId: 'UC_5', admissionDecisionSource: 'CLASSIFIER_V13' } },
    { candidate: { channelId: 'UC_6', admissionDecisionSource: 'QWEN' } },
    { candidate: { channelId: 'UC_7', admissionDecisionSource: 'HUMAN' } },
  ]) {
    assert.equal(
      isNonAiClassificationJob(payload, { admissionModeActive: false, glmOperational: false, alreadyConfirmedTrading: true }),
      true,
    );
  }

  // Unconfirmed untagged rows remain blocked during AI cooldown.
  assert.equal(
    isNonAiClassificationJob(
      { candidate: { channelId: 'UC_unconfirmed' } },
      { admissionModeActive: true, glmOperational: true, alreadyConfirmedTrading: false },
    ),
    false,
  );
});

test('maybeRouteConfirmedChannelToGate3Crawl routes admitted non-completed channels directly to RETRY_COMMUNITY_ACQUISITION during AI cooldown', async () => {
  const enqueued: any[] = [];
  const routed = await maybeRouteConfirmedChannelToGate3Crawl(
    {
      channelId: 'UC_decouple_test',
      candidate: undefined,
      source: 'automated_query',
      queryRunId: 'qr-1',
      pageNumber: 2,
      nonAiCooldown: true,
    },
    {
      getChannelById: async () => makeChannel({ scan_status: 'CLASSIFICATION_PENDING' }),
      enqueuePostAdmissionGate3Crawl: async args => {
        enqueued.push(args);
        return true;
      },
    },
  );

  assert.equal(routed, true);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].channelId, 'UC_decouple_test');
  assert.equal(enqueued[0].admissionDecisionId, 'dec-123');
  assert.equal(enqueued[0].candidate.youtubeUrl, 'https://www.youtube.com/@fxmacrodesk');
});

test('maybeRouteConfirmedChannelToGate3Crawl skips UNCERTAIN, COMPLETED, LOCKED, terminal, or non-cooldown channels', async () => {
  let enqueueCalls = 0;
  const enqueue = async () => { enqueueCalls++; return true; };

  // Cooldown inactive -> normal pipeline handles it.
  assert.equal(await maybeRouteConfirmedChannelToGate3Crawl(
    { channelId: 'UC_1', candidate: undefined, source: 'automated_query', nonAiCooldown: false },
    { getChannelById: async () => makeChannel(), enqueuePostAdmissionGate3Crawl: enqueue },
  ), false);

  // UNCERTAIN channel must NOT bypass AI classification.
  assert.equal(await maybeRouteConfirmedChannelToGate3Crawl(
    { channelId: 'UC_2', candidate: undefined, source: 'automated_query', nonAiCooldown: true },
    { getChannelById: async () => makeChannel({ trading_status: 'UNCERTAIN' }), enqueuePostAdmissionGate3Crawl: enqueue },
  ), false);

  // Unconfirmed or rejected country status must NOT bypass Gate-1 country revalidation.
  for (const country_status of ['UNCERTAIN', 'REJECTED'] as const) {
    assert.equal(await maybeRouteConfirmedChannelToGate3Crawl(
      { channelId: 'UC_country', candidate: undefined, source: 'automated_query', nonAiCooldown: true },
      { getChannelById: async () => makeChannel({ country_status }), enqueuePostAdmissionGate3Crawl: enqueue },
    ), false);
  }

  // Confirmed channel below the low-audience threshold must NOT bypass the low-audience budget gate.
  assert.equal(await maybeRouteConfirmedChannelToGate3Crawl(
    { channelId: 'UC_lowaud', candidate: undefined, source: 'automated_query', nonAiCooldown: true },
    { getChannelById: async () => makeChannel({ subscriber_count: '10' }), enqueuePostAdmissionGate3Crawl: enqueue },
  ), false);

  // COMPLETED, LOCKED, and SKIPPED_* channels must not duplicate crawl ownership.
  for (const scan_status of ['COMPLETED', 'LOCKED', 'SKIPPED_NON_TRADING', 'SKIPPED_LOW_AUDIENCE', 'FAILED_PERMANENT'] as const) {
    assert.equal(await maybeRouteConfirmedChannelToGate3Crawl(
      { channelId: 'UC_3', candidate: undefined, source: 'automated_query', nonAiCooldown: true },
      { getChannelById: async () => makeChannel({ scan_status }), enqueuePostAdmissionGate3Crawl: enqueue },
    ), false, `expected skip for scan_status=${scan_status}`);
  }

  // Enqueue returning false (e.g. reopen_blocked) must throw retryable error instead of falling through.
  await assert.rejects(
    () => maybeRouteConfirmedChannelToGate3Crawl(
      { channelId: 'UC_4', candidate: undefined, source: 'automated_query', nonAiCooldown: true },
      { getChannelById: async () => makeChannel({ scan_status: 'PENDING' }), enqueuePostAdmissionGate3Crawl: async () => false },
    ),
    /Failed to enqueue Gate 3 crawl for confirmed channel/,
  );

  assert.equal(enqueueCalls, 0);
});

test('HUMAN approval path, Gate 3 vocab extraction, and queue SQL preserve AI independence', () => {
  const admissionSrc = readFileSync(new URL('./channelAdmission/index.ts', import.meta.url), 'utf8');
  const humanStart = admissionSrc.indexOf("candidate.admissionDecisionSource = 'HUMAN';");
  assert.ok(humanStart > 0);
  const humanBefore = admissionSrc.slice(Math.max(0, humanStart - 2500), humanStart);
  assert.match(humanBefore, /assertCountryAllowed\(targetCountry,/);
  assert.match(humanBefore, /deferSightingReconciliation:\s*true/);
  const humanAfter = admissionSrc.slice(humanStart, humanStart + 5000);
  assert.match(humanAfter, /reconcileClassificationSighting\(/);
  assert.match(humanAfter, /evaluateLowAudienceGate\(/);
  assert.match(humanAfter, /validateChannelCountry\(/);
  assert.match(humanAfter, /channelForDirectConfirm\.scan_status !== 'COMPLETED'/);
  assert.match(humanAfter, /channelForDirectConfirm\.country_status !== 'CONFIRMED'/);
  assert.match(humanAfter, /persisted:\s*!skippedForRejectedCountry/);
  assert.match(humanAfter, /upsertChannelWithResult\(reopened,/);
  assert.match(humanAfter, /requireStatusSnapshot:/);
  assert.match(humanAfter, /existingWasRejectedOrSkipped/);
  assert.match(humanAfter, /confirmAdmittedChannelDirectly\(/);
  assert.match(humanAfter, /reconcileDeferredAdmissionSightings\(/);

  const vocabSrc = readFileSync(new URL('./queryIntelligence.ts', import.meta.url), 'utf8');
  assert.match(vocabSrc, /All Gemini routes cooling\/blocked for channel/);
  assert.match(vocabSrc, /if \(!hasCallableGeminiRoute\)/);

  const queueSrc = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  const processStart = queueSrc.indexOf("if(job.type==='PROCESS_DISCOVERED_CHANNEL'){");
  assert.ok(processStart > 0);
  const processSlice = queueSrc.slice(processStart, processStart + 1100);
  assert.match(processSlice, /assertCountryAllowed\(/);
  assert.match(processSlice, /maybeRouteConfirmedChannelToGate3Crawl\(/);
  assert.match(processSlice, /reconcileClassificationResult\(/);

  const classifyStart = queueSrc.indexOf('export async function processClassificationJob(');
  assert.ok(classifyStart > 0);
  const classifySlice = queueSrc.slice(classifyStart, classifyStart + 1100);
  assert.match(classifySlice, /maybeRouteConfirmedChannelToGate3Crawl\(/);
  assert.match(classifySlice, /reconcileClassificationResult\(/);

  const dbCoreSrc = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  assert.match(dbCoreSrc, /type NOT IN \('\$\{CLASSIFICATION_JOB_TYPE\}','PROCESS_DISCOVERED_CHANNEL'\)/);
});
