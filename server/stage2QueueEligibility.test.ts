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
  const emptyEnv = {} as NodeJS.ProcessEnv;
  for (const source of ['DETERMINISTIC', 'CLASSIFIER_V13', 'CLASSIFIER_V12', 'QWEN', 'HUMAN']) {
    const payload = admissionPayload({ admissionDecisionSource: source });
    assert.equal(isNonAiClassificationJob(payload, { admissionModeActive: true, glmOperational: false }), true, `${source} must be eligible when admission is ACTIVE`);
    assert.equal(isNonAiClassificationJob(payload, { admissionModeActive: false, glmOperational: true }), false, `${source} must NOT bypass cooldown when admission mode is OFF`);
    assert.equal(classificationHandoffPriority(payload, emptyEnv), 23, `${source} must enqueue at priority 23`);
  }

  // Missing decisionId or unconfirmed trading must never qualify as non-AI-ready.
  assert.equal(isNonAiClassificationJob(admissionPayload({ admissionDecisionId: '' }), { admissionModeActive: true }), false);
  assert.equal(isNonAiClassificationJob(admissionPayload({ admissionConfirmedTrading: false }), { admissionModeActive: true }), false);

  // Stage-1 GLM handoffs require admissionClassified=true, non-empty hash, AND admissionEvidenceHashVerified=true.
  const glmMatched = admissionPayload({
    admissionDecisionSource: 'GLM',
    admissionClassified: true,
    admissionEvidenceHash: 'sha256:abc123',
    admissionEvidenceHashVerified: true,
  });
  assert.equal(isNonAiClassificationJob(glmMatched, { admissionModeActive: true, glmOperational: false }), true);
  assert.equal(isNonAiClassificationJob(glmMatched, { admissionModeActive: false, glmOperational: true }), false);
  assert.equal(classificationHandoffPriority(glmMatched, emptyEnv), 23);

  const glmUnverified = admissionPayload({
    admissionDecisionSource: 'GLM',
    admissionClassified: true,
    admissionEvidenceHash: 'sha256:abc123',
  });
  assert.equal(isNonAiClassificationJob(glmUnverified, { admissionModeActive: true }), false);
  assert.equal(classificationHandoffPriority(glmUnverified, emptyEnv), 21);

  const glmDrifted = admissionPayload({
    admissionDecisionSource: 'GLM',
    admissionClassified: true,
    admissionEvidenceHash: 'sha256:abc123',
    admissionEvidenceHashVerified: false,
  });
  assert.equal(isNonAiClassificationJob(glmDrifted, { admissionModeActive: true }), false);
  assert.equal(classificationHandoffPriority(glmDrifted, emptyEnv), 21);

  const glmUnclassified = admissionPayload({
    admissionDecisionSource: 'GLM',
    admissionClassified: false,
    admissionEvidenceHash: 'sha256:abc123',
    admissionEvidenceHashVerified: true,
  });
  assert.equal(isNonAiClassificationJob(glmUnclassified, { admissionModeActive: true }), false);
  assert.equal(classificationHandoffPriority(glmUnclassified, emptyEnv), 21);

  const glmNoHash = admissionPayload({
    admissionDecisionSource: 'GLM',
    admissionClassified: true,
    admissionEvidenceHash: '',
    admissionEvidenceHashVerified: true,
  });
  assert.equal(isNonAiClassificationJob(glmNoHash, { admissionModeActive: true }), false);
  assert.equal(classificationHandoffPriority(glmNoHash, emptyEnv), 21);

  // glmCascadeDirect requires glmDirectVerified=true, non-empty glmDirectChecksum, AND glmOperational=true.
  const glmDirectVerified = {
    channelId: 'UCtest',
    candidate: { channelId: 'UCtest' },
    glmCascadeDirect: true,
    glmDirectVerified: true,
    glmDirectChecksum: 'abc123def456',
  };
  assert.equal(isNonAiClassificationJob(glmDirectVerified, { admissionModeActive: false, glmOperational: true }), true);
  assert.equal(isNonAiClassificationJob(glmDirectVerified, { admissionModeActive: true, glmOperational: false }), false);
  assert.equal(classificationHandoffPriority(glmDirectVerified, emptyEnv), 23);

  const glmDirectUnverified = { channelId: 'UCtest', candidate: { channelId: 'UCtest' }, glmCascadeDirect: true };
  assert.equal(isNonAiClassificationJob(glmDirectUnverified, { admissionModeActive: true, glmOperational: true }), false);
  assert.equal(classificationHandoffPriority(glmDirectUnverified, emptyEnv), 21);

  // Raw NONE, untagged qwenLane fallthrough, and semantic sources stay blocked during cooldown at priority 21.
  const rawNone = { channelId: 'UCtest', candidate: { channelId: 'UCtest', enrichmentStage: 0 } };
  const untaggedQwen = { channelId: 'UCtest', queryScopeKey: 'qwen:UCtest', discoveryJobId: 'qwen-handoff:UCtest', candidate: { channelId: 'UCtest' } };
  const glmFallthrough = { channelId: 'UCtest', candidate: { channelId: 'UCtest' }, glmCascadeDirect: false };
  for (const payload of [
    rawNone,
    untaggedQwen,
    glmFallthrough,
    admissionPayload({ admissionDecisionSource: 'SEMANTIC' }),
    admissionPayload({ admissionDecisionSource: 'GEMINI_DECISION_2', admissionEvidenceHash: 'sha256:abc', admissionEvidenceHashVerified: true }),
    admissionPayload({ admissionDecisionSource: 'GLYPH_CLUSTER', admissionEvidenceHash: 'sha256:abc', admissionEvidenceHashVerified: true }),
  ]) {
    assert.equal(isNonAiClassificationJob(payload, { admissionModeActive: true, glmOperational: true }), false);
    assert.equal(classificationHandoffPriority(payload, emptyEnv), 21);
  }
});

test('handoff priority 23 sits strictly above raw NONE (21) and below manual (25) and VERIFY (30)', () => {
  assert.equal(CLASSIFICATION_JOB_PRIORITY_DEFAULT, 21);
  assert.equal(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT, 23);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT > CLASSIFICATION_JOB_PRIORITY_DEFAULT);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT < 25);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT < 30);
});

test('deterministic, v13, and human admissions satisfy admissionShortcutEligible without semantic provider state', () => {
  for (const source of ['DETERMINISTIC', 'CLASSIFIER_V13', 'HUMAN'] as const) {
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
  const sql = nonAiClassificationEligibilitySql('$7', '$8');
  assert.match(sql, /\$7::boolean/);
  assert.match(sql, /\$8::boolean/);
  assert.match(sql, /admissionConfirmedTrading',''\) = 'true'/);
  assert.match(sql, /admissionDecisionId/);
  for (const source of ['DETERMINISTIC', 'CLASSIFIER_V13', 'CLASSIFIER_V12', 'QWEN', 'HUMAN']) {
    assert.ok(sql.includes(`'${source}'`), `SQL predicate must include ${source}`);
  }
  assert.match(sql, /'GLM'[\s\S]*admissionClassified[\s\S]*admissionEvidenceHashVerified[\s\S]*admissionEvidenceHash/);
  assert.match(sql, /\$8::boolean[\s\S]*glmCascadeDirect',''\) = 'true'[\s\S]*glmDirectVerified',''\) = 'true'[\s\S]*glmDirectChecksum/);
  assert.ok(!sql.includes("'SEMANTIC'"));
  assert.ok(!sql.includes("'GEMINI_DECISION_2'"));
  assert.ok(!sql.includes("'GLYPH_CLUSTER'"));
  assert.ok(!sql.includes('qwen:'));
});

test('queueManager uses per-job cooldown filtering, leaves PROCESS untouched, removes VERIFY from semanticGateNeeded, and releases non-AI probe leases including errors', () => {
  const gateBlock = queueSource.slice(
    queueSource.indexOf('const semanticGateNeeded ='),
    queueSource.indexOf('const geminiFreeSelectedForGate ='),
  );
  assert.ok(!gateBlock.includes('ADMISSION_VERIFICATION_JOB_TYPE'), 'VERIFY is no longer semantically gated at claim time');
  assert.ok(gateBlock.includes('CLASSIFICATION_JOB_TYPE'));

  assert.ok(!queueSource.includes('glmDirectHandoffPending'), 'blanket glmDirectHandoffPending unlock must be removed');
  assert.match(queueSource, /const classificationSemanticHealthy = !\(await semanticRoutesCooling\(\)\) && await semanticCapacity\(\);/);
  assert.match(queueSource, /classificationCooldownNonAiOnly = !classificationSemanticHealthy;/);
  assert.match(queueSource, /classificationCooldownNonAiOnly \? \{ nonAiOnly: true, admissionModeActive, glmOperational \} : undefined/);

  assert.match(queueSource, /const isNonAiClassification = jobType === CLASSIFICATION_JOB_TYPE\s+&& isNonAiClassificationJob\(options\?\.jobPayload, \{/);
  assert.match(queueSource, /if \(jobType && semanticJobTypes\.has\(jobType\) && !isNonAiClassification\) return;/);
  assert.match(queueSource, /try \{\s*job = await claimNextJob\(/);
  assert.match(queueSource, /catch \(error\) \{\s*await releaseUnusedCapacityProbe\(\);\s*throw error;\s*\}/);
  assert.match(queueSource, /await releaseUnusedCapacityProbe\(job\.type, \{ jobPayload: job\.payload, admissionModeActive, glmOperational \}\);/);

  assert.match(queueSource, /Country, deterministic, Qwen-row and v13/);
  assert.ok(!queueSource.includes('Qwen-row and v12'));
  assert.match(queueSource, /claimableOverride\?\.includes\('PROCESS_DISCOVERED_CHANNEL'\) && !\(await semanticRoutesCooling\(\)\) && await semanticCapacity\(\)/);

  const claimFn = dbCoreSource.slice(
    dbCoreSource.indexOf('export async function claimNextJob('),
    dbCoreSource.indexOf('export async function completeJob('),
  );
  const filterMatches = claimFn.match(/\(NOT \$6::boolean OR type <> '\$\{CLASSIFICATION_JOB_TYPE\}' OR \$\{nonAiSql\}\)/g) || [];
  assert.equal(filterMatches.length, 2, 'both candidate-scan and FOR UPDATE SKIP LOCKED queries must enforce the per-job cooldown predicate');

  assert.match(admissionSource, /admissionEvidenceHashVerified = computedChecksum === candidate\.admissionEvidenceHash/);
  assert.match(admissionSource, /priority:\s*classificationHandoffPriority\(payload\)/);
  assert.match(glmWorkerSource, /glmDirectVerified: true/);
  assert.match(glmWorkerSource, /glmDirectChecksum: snapshotChecksum/);
  assert.match(glmWorkerSource, /const handoffPriority = classificationHandoffPriority\(payload\);/);
  assert.equal((glmWorkerSource.match(/priority:\s*handoffPriority/g) || []).length, 2, 'initial and FAILED-retry GLM handoff enqueues must share handoffPriority');
});
