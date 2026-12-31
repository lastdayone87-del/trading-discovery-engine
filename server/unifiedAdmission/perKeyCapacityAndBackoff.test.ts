import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailyCap, unifiedDailyBudgetExhausted } from './evaluator';
import { callDecision2, resetDecision2Cooldowns } from './decision2';
import { callGlyph, resetGlyphCooldown } from './glyph';
import { formatPgErrorDiagnostics, glmDeferAttemptCount, isTransientGlmFailureReason } from '../channelAdmission/index';
import { safeJsonStringify, safeSliceText, sanitizeLoneSurrogates } from '../channelAdmission/store';

test('dailyCap returns null when no override env var is set (no hardcoded 5000 cap)', async () => {
  assert.equal(dailyCap({}), null);
  assert.equal(dailyCap({ UNIFIED_ADMISSION_DAILY_CALL_CAP: '   ' }), null);
  assert.equal(dailyCap({ UNIFIED_ADMISSION_DAILY_CALL_CAP: '0' }), null);
  assert.equal(dailyCap({ UNIFIED_ADMISSION_DAILY_CALL_CAP: '12000' }), 12000);
  assert.equal(dailyCap({ ADMISSION_SEMANTIC_DAILY_CALL_CAP: '8000' }), 8000);

  let countCalled = false;
  const exhausted = await unifiedDailyBudgetExhausted({}, async () => {
    countCalled = true;
    return 999_999;
  });
  assert.equal(exhausted, false);
  assert.equal(countCalled, false);

  const overrideExhausted = await unifiedDailyBudgetExhausted(
    { UNIFIED_ADMISSION_DAILY_CALL_CAP: '100' },
    async () => 100,
  );
  assert.equal(overrideExhausted, true);
});

test('callGlyph reserves with budgetCharged: false so failed calls never charge any budget', async () => {
  resetGlyphCooldown();
  const reserved: Array<Record<string, unknown>> = [];
  const completed: Array<Record<string, unknown>> = [];
  const outcome = await callGlyph({
    text: 'sample channel',
    channelId: 'UCtest1',
    checksum: 'chk1',
    env: { FREEAI_API_KEY: 'test-key' },
    logger: {
      reserve: async (input) => {
        reserved.push(input.requestMetadata);
        return 'call-1';
      },
      complete: async (input) => {
        completed.push(input as unknown as Record<string, unknown>);
      },
    },
    fetchImpl: async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }),
  });
  assert.equal('errorCode' in outcome && outcome.errorCode, 'GLYPH_HTTP_403');
  assert.equal(reserved.length, 1);
  assert.equal(reserved[0].budgetCharged, false);
  assert.equal(completed[0].outcome, 'ERROR');
});

test('callDecision2 rotates evenly across all configured keys (1..N) instead of always starting at slot 1', async () => {
  resetDecision2Cooldowns();
  const env: NodeJS.ProcessEnv = {};
  for (let i = 1; i <= 20; i += 1) {
    env[i === 1 ? 'GEMINI_API_KEY' : `GEMINI_API_KEY_${i}`] = `key-${i}`;
  }
  const firstRoutes = new Set<string>();
  for (let n = 0; n < 80; n += 1) {
    let seenRoute = '';
    const res = await callDecision2({
      text: 'trading channel',
      channelId: `UCchannel_${n}`,
      checksum: `chk_${n}`,
      env,
      logger: {
        reserve: async (input) => {
          seenRoute = String(input.requestMetadata.route || '');
          return `id-${n}`;
        },
        complete: async () => undefined,
      },
      fetchImpl: async () => new Response(JSON.stringify({
        answers: {
          is_trading_activity: { noul: 0.9 },
          has_substantive_trading_evidence: { noul: 0.85 },
        },
      }), { status: 200 }),
    });
    assert.equal(res.ok, true);
    firstRoutes.add(seenRoute);
  }
  assert.ok(firstRoutes.size >= 15, `expected rotation across >=15 of 20 keys, got ${firstRoutes.size}`);
  assert.ok([...firstRoutes].some(r => Number(r.replace('gemini-', '')) > 15), 'must rotate beyond slot 15');
});

test('isTransientGlmFailureReason and glmDeferAttemptCount distinguish transient errors from genuine N/U fallthrough', () => {
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_429_1305'), true);
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_429_1302'), true);
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_500_500'), true);
  assert.equal(isTransientGlmFailureReason('This operation was aborted'), true);
  assert.equal(isTransientGlmFailureReason('fetch failed'), true);
  assert.equal(isTransientGlmFailureReason('GLM_INCOMPLETE_BATCH_1/2'), true);
  assert.equal(isTransientGlmFailureReason('GLM_VERDICT_MISSING'), true);
  assert.equal(isTransientGlmFailureReason('GLM_N_ROUTED_TO_NEXT_STAGE'), false);
  assert.equal(isTransientGlmFailureReason('GLM_U_ROUTED_TO_NEXT_STAGE'), false);

  assert.equal(glmDeferAttemptCount(['GLM_FALLTHROUGH']), 0);
  assert.equal(glmDeferAttemptCount(['GLM_FALLTHROUGH', 'GLM_DEFER_ATTEMPT_2']), 2);
});

test('surrogate-safe helpers prevent unpaired UTF-16 surrogates from reaching Postgres JSONB', () => {
  const high = '\uD83D';
  const emoji = '\uD83D\uDE80';
  assert.equal(sanitizeLoneSurrogates(`ok-${high}-end`), 'ok-\uFFFD-end');
  assert.equal(safeSliceText(`a${emoji}b`, 2), 'a');
  assert.equal(safeSliceText(`a${emoji}b`, 3), `a${emoji}`);
  const encoded = safeJsonStringify({ nested: [`x${high}y`] });
  assert.equal(encoded.includes('\\ud83d'), false);
  assert.equal(encoded.includes('\uFFFD'), true);
});

test('formatPgErrorDiagnostics extracts Postgres code, detail, where, column, position, and bounded stack', () => {
  const err = Object.assign(new Error('invalid input syntax for type json'), {
    code: '22P02',
    detail: 'Token "bad" is invalid.',
    where: 'JSON data, line 1: bad',
    schema: 'public',
    table: 'semantic_admission_candidates',
    column: 'evidence_snapshot',
    position: '42',
  });
  const diag = formatPgErrorDiagnostics(err);
  assert.equal(diag.code, '22P02');
  assert.equal(diag.detail, 'Token "bad" is invalid.');
  assert.equal(diag.where, 'JSON data, line 1: bad');
  assert.equal(diag.table, 'semantic_admission_candidates');
  assert.equal(diag.column, 'evidence_snapshot');
  assert.equal(diag.position, '42');
  assert.equal(typeof diag.stack, 'string');
});
