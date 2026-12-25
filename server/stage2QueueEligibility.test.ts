import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  CLASSIFICATION_JOB_PRIORITY_DEFAULT,
  CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT,
  classificationHandoffPriority,
  isNonAiClassificationJob,
  nonAiClassificationEligibilitySql,
} from './classificationDecoupling.ts';
import { admissionShortcutEligible } from './ingestionPipeline.ts';

const queueSource = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
const dbCoreSource = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
const admissionSource = readFileSync(new URL('./channelAdmission/index.ts', import.meta.url), 'utf8');
const glmWorkerSource = readFileSync(new URL('./glmLane/worker.ts', import.meta.url), 'utf8');

function admissionPayload(overrides: Record<string, unknown> = {}, topOverrides: Record<string, unknown> = {}) {
  return {
    channelId: 'UCtest000000000000000001',
    candidate: {
      channelId: 'UCtest000000000000000001',
      admissionConfirmedTrading: true,
      admissionDecisionId: 'dec-123',
      admissionDecisionSource: 'DETERMINISTIC',
      admissionClassified: true,
      ...overrides,
    },
    ...topOverrides,
  };
}

test('isNonAiClassificationJob classifies every verified non-AI handoff accurately and excludes AI-dependent rows', () => {
  for (const source of ['DETERMINISTIC', 'CLASSIFIER_V13', 'CLASSIFIER_V12', 'QWEN']) {
    const payload = admissionPayload({ admissionDecisionSource: source });
    assert.equal(isNonAiClassificationJob(payload, { admissionModeActive: true }), true, `${source} must be eligible when admission is ACTIVE`);
    assert.equal(isNonAiClassificationJob(payload, { admissionModeActive: false }), false, `${source} must NOT bypass cooldown when admission mode is OFF`);
    assert.equal(classificationHandoffPriority(payload), 23, `${source} must enqueue at priority 23`);
  }

  // Missing decisionId or unconfirmed trading must never qualify as non-AI-ready.
  assert.equal(isNonAiClassificationJob(admissionPayload({ admissionDecisionId: '' }), { admissionModeActive: true }), false);
  assert.equal(isNonAiClassificationJob(admissionPayload({ admissionConfirmedTrading: false }), { admissionModeActive: true }), false);

  // Stage-1 GLM handoffs require admissionClassified=true AND a non-empty admissionEvidenceHash.
  const glmMatched = admissionPayload({
    admissionDecisionSource: 'GLM',
    admissionClassified: true,
    admissionEvidenceHash: 'sha256:abc123',
  });
  assert.equal(isNonAiClassificationJob(glmMatched, { admissionModeActive: true }), true);
  assert.equal(isNonAiClassificationJob(glmMatched, { admissionModeActive: false }), false);
  assert.equal(classificationHandoffPriority(glmMatched), 23);

  const glmNoHash = admissionPayload({
    admissionDecisionSource: 'GLM',
    admissionClassified: true,
    admissionEvidenceHash: '',
  });
  assert.equal(isNonAiClassificationJob(glmNoHash, { admissionModeActive: true }), false);
  assert.equal(classificationHandoffPriority(glmNoHash), 21);

  const glmUnclassified = admissionPayload({
    admissionDecisionSource: 'GLM',
    admissionClassified: false,
    admissionEvidenceHash: 'sha256:abc123',
  });
  assert.equal(isNonAiClassificationJob(glmUnclassified, { admissionModeActive: true }), false);
  assert.equal(classificationHandoffPriority(glmUnclassified), 21);

  // glmCascadeDirect replays a recorded GLM DIRECT_TRADING row independently of admissionMode.
  const glmDirect = { channelId: 'UCtest', candidate: { channelId: 'UCtest' }, glmCascadeDirect: true };
  assert.equal(isNonAiClassificationJob(glmDirect, { admissionModeActive: true }), true);
  assert.equal(isNonAiClassificationJob(glmDirect, { admissionModeActive: false }), true);
  assert.equal(classificationHandoffPriority(glmDirect), 23);

  // Raw NONE, untagged qwenLane fallthrough, and semantic sources must stay blocked during cooldown at priority 21.
  const rawNone = { channelId: 'UCtest', candidate: { channelId: 'UCtest', enrichmentStage: 0 } };
  const untaggedQwen = { channelId: 'UCtest', queryScopeKey: 'qwen:UCtest', discoveryJobId: 'qwen-handoff:UCtest', candidate: { channelId: 'UCtest' } };
  const glmFallthrough = { channelId: 'UCtest', candidate: { channelId: 'UCtest' }, glmCascadeDirect: false };
  for (const payload of [
    rawNone,
    untaggedQwen,
    glmFallthrough,
    admissionPayload({ admissionDecisionSource: 'SEMANTIC' }),
    admissionPayload({ admissionDecisionSource: 'GEMINI_DECISION_2', admissionEvidenceHash: 'sha256:abc' }),
    admissionPayload({ admissionDecisionSource: 'GLYPH_CLUSTER', admissionEvidenceHash: 'sha256:abc' }),
  ]) {
    assert.equal(isNonAiClassificationJob(payload, { admissionModeActive: true }), false);
    assert.equal(classificationHandoffPriority(payload), 21);
  }
});

test('handoff priority 23 sits strictly above raw NONE (21) and below manual (25) and VERIFY (30)', () => {
  assert.equal(CLASSIFICATION_JOB_PRIORITY_DEFAULT, 21);
  assert.equal(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT, 23);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT > CLASSIFICATION_JOB_PRIORITY_DEFAULT);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT < 25);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT < 30);
});

test('deterministic and v13 admissions satisfy admissionShortcutEligible without semantic provider state', () => {
  for (const source of ['DETERMINISTIC', 'CLASSIFIER_V13'] as const) {
    assert.equal(
      admissionShortcutEligible({
        admissionConfirmedTrading: true,
        admissionDecisionId: 'dec-shortcut',
        admissionDecisionSource: source,
        admissionClassified: true,
      }, 'ACTIVE'),
      true,
      `${source} must shortcut past semantic judges when admission mode is ACTIVE`,
    );
  }
});

test('nonAiClassificationEligibilitySql enforces per-job predicates and matches helper contract', () => {
  const sql = nonAiClassificationEligibilitySql('$7');
  assert.match(sql, /\$7::boolean/);
  assert.match(sql, /admissionConfirmedTrading',''\) = 'true'/);
  assert.match(sql, /admissionDecisionId/);
  for (const source of ['DETERMINISTIC', 'CLASSIFIER_V13', 'CLASSIFIER_V12', 'QWEN']) {
    assert.ok(sql.includes(`'${source}'`), `SQL predicate must include ${source}`);
  }
  assert.match(sql, /'GLM'[\s\S]*admissionClassified[\s\S]*admissionEvidenceHash/);
  assert.match(sql, /glmCascadeDirect',''\) = 'true'/);
  assert.ok(!sql.includes("'SEMANTIC'"));
  assert.ok(!sql.includes("'GEMINI_DECISION_2'"));
  assert.ok(!sql.includes("'GLYPH_CLUSTER'"));
  assert.ok(!sql.includes('qwen:'));
});

test('queueManager uses per-job cooldown filtering, leaves PROCESS untouched, removes VERIFY from semanticGateNeeded, and releases non-AI probe leases', () => {
  // 1. VERIFY removed from semanticGateNeeded.
  const gateBlock = queueSource.slice(
    queueSource.indexOf('const semanticGateNeeded ='),
    queueSource.indexOf('const geminiFreeSelectedForGate ='),
  );
  assert.ok(!gateBlock.includes('ADMISSION_VERIFICATION_JOB_TYPE'), 'VERIFY is no longer semantically gated at claim time');
  assert.ok(gateBlock.includes('CLASSIFICATION_JOB_TYPE'));

  // 2. Blanket glmDirectHandoffPending unlock removed; replaced by per-job SQL filter.
  assert.ok(!queueSource.includes('glmDirectHandoffPending'), 'blanket glmDirectHandoffPending unlock must be removed');
  assert.match(queueSource, /const classificationSemanticHealthy = !\(await semanticRoutesCooling\(\)\) && await semanticCapacity\(\);/);
  assert.match(queueSource, /classificationCooldownNonAiOnly = !classificationSemanticHealthy;/);
  assert.match(queueSource, /classificationCooldownNonAiOnly \? \{ nonAiOnly: true, admissionModeActive \} : undefined/);

  // 3. Probe lease released for non-AI classification handoffs.
  assert.match(queueSource, /const isNonAiClassification = jobType === CLASSIFICATION_JOB_TYPE\s+&& isNonAiClassificationJob\(options\?\.jobPayload, \{ admissionModeActive: options\?\.admissionModeActive === true \}\);/);
  assert.match(queueSource, /if \(jobType && semanticJobTypes\.has\(jobType\) && !isNonAiClassification\) return;/);
  assert.match(queueSource, /await releaseUnusedCapacityProbe\(job\.type, \{ jobPayload: job\.payload, admissionModeActive \}\);/);

  // 4. Stale v12 comment updated to v13.
  assert.match(queueSource, /Country, deterministic, Qwen-row and v13/);
  assert.ok(!queueSource.includes('Qwen-row and v12'));

  // 5. PROCESS_DISCOVERED_CHANNEL stays untouched.
  assert.match(queueSource, /claimableOverride\?\.includes\('PROCESS_DISCOVERED_CHANNEL'\) && !\(await semanticRoutesCooling\(\)\) && await semanticCapacity\(\)/);

  // 6. Both claimNextJob queries apply nonAiSql when $6 is true.
  const claimFn = dbCoreSource.slice(
    dbCoreSource.indexOf('export async function claimNextJob('),
    dbCoreSource.indexOf('export async function completeJob('),
  );
  const filterMatches = claimFn.match(/\(NOT \$6::boolean OR type <> '\$\{CLASSIFICATION_JOB_TYPE\}' OR \$\{nonAiSql\}\)/g) || [];
  assert.equal(filterMatches.length, 2, 'both candidate-scan and FOR UPDATE SKIP LOCKED queries must enforce the per-job cooldown predicate');

  // 7. Enqueue and retry paths use classificationHandoffPriority(payload).
  assert.match(admissionSource, /priority:\s*classificationHandoffPriority\(payload\)/);
  assert.match(glmWorkerSource, /const handoffPriority = classificationHandoffPriority\(payload\);/);
  assert.equal((glmWorkerSource.match(/priority:\s*handoffPriority/g) || []).length, 2, 'initial and FAILED-retry GLM handoff enqueues must share handoffPriority');
});
