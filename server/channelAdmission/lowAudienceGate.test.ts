import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateAdmissionLowAudienceSkip } from './index';
import { admissionRediscoveryDisposition, isRejectedAdmissionStatus, isTerminalAdmissionStatus } from './types';

test('evaluateAdmissionLowAudienceSkip skips only explicit reliable numeric counts below 30', () => {
  for (const [raw, expectedNum] of [
    ['0', 0],
    ['1', 1],
    ['12', 12],
    ['29', 29],
    ['29 subscribers', 29],
    [' 18\u00a0subscribers ', 18],
  ] as const) {
    const decision = evaluateAdmissionLowAudienceSkip({ subscriberCount: raw }, null);
    assert.equal(decision.skip, true, `expected skip for ${JSON.stringify(raw)}`);
    if (!decision.skip) continue;
    assert.equal(decision.subscriberCountNumber, expectedNum);
    assert.equal(decision.preservedConfirmed, false);
    assert.equal(decision.shouldUpdateExistingChannel, false);
    assert.deepEqual(decision.reasonCodes, ['LOW_AUDIENCE_SKIP', `SUBSCRIBER_COUNT_${expectedNum}`]);
  }
});

test('evaluateAdmissionLowAudienceSkip fails open for 30+, K/M, missing, null, empty, hidden, and handle-shaped values', () => {
  const cases: Array<string | null | undefined> = [
    '30',
    '30 subscribers',
    '1,200',
    '1.2K subscribers',
    '2M',
    undefined,
    null,
    '',
    '   ',
    'hidden',
    'HIDDEN',
    'unavailable',
    'unknown',
    'N/A',
    '@tradinghandle12',
    'no count available',
  ];
  for (const raw of cases) {
    const decision = evaluateAdmissionLowAudienceSkip({ subscriberCount: raw }, null);
    assert.equal(decision.skip, false, `must NOT skip for ${JSON.stringify(raw)}`);
  }
});

test('evaluateAdmissionLowAudienceSkip preserves existing TRADING_CONFIRMED and terminal rejected channel rows', () => {
  const confirmed = evaluateAdmissionLowAudienceSkip(
    { subscriberCount: '10' },
    { country_status: 'CONFIRMED', trading_status: 'TRADING_CONFIRMED', scan_status: 'COMPLETED' },
  );
  assert.equal(confirmed.skip, true);
  if (confirmed.skip) {
    assert.equal(confirmed.preservedConfirmed, true);
    assert.equal(confirmed.shouldUpdateExistingChannel, false);
    assert.ok(confirmed.reasonCodes.includes('PRESERVED_TRADING_CONFIRMED'));
  }

  for (const existing of [
    { country_status: 'REJECTED' as const, trading_status: 'UNCERTAIN' as const, scan_status: 'PENDING' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'NON_TRADING' as const, scan_status: 'COMPLETED' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'HUMAN_REJECTED' as const, scan_status: 'COMPLETED' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'UNCERTAIN' as const, scan_status: 'SKIPPED_EXCLUDED' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'UNCERTAIN' as const, scan_status: 'SKIPPED_NON_TRADING' as const },
    { country_status: 'CONFIRMED' as const, trading_status: 'UNCERTAIN' as const, scan_status: 'FAILED_PERMANENT' as const },
  ]) {
    const terminal = evaluateAdmissionLowAudienceSkip({ subscriberCount: '10' }, existing);
    assert.equal(terminal.skip, true);
    if (terminal.skip) {
      assert.equal(terminal.preservedConfirmed, false);
      assert.equal(terminal.shouldUpdateExistingChannel, false, `must preserve terminal row ${JSON.stringify(existing)}`);
    }
  }

  const pending = evaluateAdmissionLowAudienceSkip(
    { subscriberCount: '15' },
    { country_status: 'CONFIRMED', trading_status: 'UNCERTAIN', scan_status: 'CLASSIFICATION_PENDING' },
  );
  assert.equal(pending.skip, true);
  if (pending.skip) {
    assert.equal(pending.preservedConfirmed, false);
    assert.equal(pending.shouldUpdateExistingChannel, true);
  }
});

test('low-audience gate runs inside COMPLETE after country check and before deterministic, Decision 2, Glyph, GLM, and v13', () => {
  const index = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const start = index.indexOf('export async function verifyAdmissionCandidate(');
  assert.ok(start > -1);
  const body = index.slice(start);
  const completeIdx = body.indexOf("if (evidence.evidenceCoverage === 'COMPLETE')");
  const countryIdx = body.indexOf('validateChannelCountry(');
  const lowAudienceIdx = body.indexOf('evaluateAdmissionLowAudienceSkip(');
  const partialIdx = body.indexOf("if (evidence.evidenceCoverage !== 'COMPLETE')");
  const detIdx = body.indexOf('evaluateDeterministicAdmission(');
  const preSemanticIdx = body.indexOf('evaluatePreSemanticGate(');
  const unifiedIdx = body.indexOf('evaluateUnifiedAdmission(');
  assert.ok(completeIdx > -1 && countryIdx > completeIdx && lowAudienceIdx > countryIdx, 'must run inside COMPLETE after country rejection check');
  assert.ok(partialIdx > lowAudienceIdx, 'must run before incomplete-evidence branch');
  assert.ok(detIdx > lowAudienceIdx, 'must run before deterministic evaluation');
  assert.ok(preSemanticIdx > lowAudienceIdx, 'must run before pre-semantic / v13 / Qwen gate');
  assert.ok(unifiedIdx > lowAudienceIdx, 'must run before Decision 2 / Glyph / GLM evaluation');
  assert.match(body, /decision:\s*'SKIP_LOW_AUDIENCE'/);
  assert.match(body, /status:\s*'SKIPPED_LOW_AUDIENCE'/);
  assert.match(body, /upsertChannelWithResult\(existing, \{[\s\S]*?preserveDiscordOnUpdate:\s*true,[\s\S]*?requireStatusSnapshot:\s*snapshot/);
  assert.match(body, /options\.evidenceAttemptsPreserved === true \|\| Boolean\(reusedEvidence\)/);
  assert.match(body, /Skipping low-audience candidate/);
});

test('SKIPPED_LOW_AUDIENCE stays separated from genuine rejections in outcome metrics and legacy gate stays intact', () => {
  assert.equal(isTerminalAdmissionStatus('SKIPPED_LOW_AUDIENCE'), true);
  assert.equal(isRejectedAdmissionStatus('SKIPPED_LOW_AUDIENCE'), true);
  assert.equal(admissionRediscoveryDisposition('SKIPPED_LOW_AUDIENCE', false), 'TERMINAL');
  const store = readFileSync(new URL('./store.ts', import.meta.url), 'utf8');
  assert.equal((store.match(/status IN \('REJECTED_UNRELATED','REJECTED_COUNTRY'\)\)::int rejected/g) || []).length, 2);
  assert.equal((store.match(/status='SKIPPED_LOW_AUDIENCE'\)::int skipped_low_audience/g) || []).length, 2);
  assert.equal((store.match(/status IN \('ADMITTED','ADMITTED_AMBIGUOUS','REJECTED_UNRELATED','REJECTED_COUNTRY','WAITING_EVIDENCE','EXPIRED_MISSING_EVIDENCE','PROVIDER_DEFERRED','NEEDS_REVIEW'\)\)::int total/g) || []).length, 2);
  const ingestion = readFileSync(new URL('../ingestionPipeline.ts', import.meta.url), 'utf8');
  assert.match(ingestion, /evaluateLowAudienceGate/);
  assert.match(ingestion, /lowAudienceChannel\.scan_status = 'SKIPPED_LOW_AUDIENCE'/);
});
