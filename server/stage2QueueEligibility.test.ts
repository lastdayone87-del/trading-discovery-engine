import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  CLASSIFICATION_JOB_PRIORITY_DEFAULT,
  CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT,
  UNIFIED_VERIFIED_ADMISSION_SOURCES,
  classificationHandoffPriority,
  isNonAiClassificationJob,
  nonAiClassificationEligibilitySql,
} from './classificationDecoupling.ts';
import { admissionShortcutEligible } from './ingestionPipeline.ts';
import { hasExplicitSemanticProvenance, resumeAdmissionDecisionSource } from './channelAdmission/index.ts';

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

test('isNonAiClassificationJob classifies every verified Stage 1 handoff accurately and excludes unverified or legacy rows', () => {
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

  // Unified verified handoffs (GLM, GEMINI_DECISION_2, GLYPH_CLUSTER) AND
  // verified SEMANTIC handoffs all require admissionClassified=true, non-empty
  // hash, AND admissionEvidenceHashVerified=true.
  assert.deepEqual([...UNIFIED_VERIFIED_ADMISSION_SOURCES], ['GLM', 'GEMINI_DECISION_2', 'GLYPH_CLUSTER']);
  for (const source of ['GLM', 'GEMINI_DECISION_2', 'GLYPH_CLUSTER', 'SEMANTIC']) {
    const matched = admissionPayload({
      admissionDecisionSource: source,
      admissionClassified: true,
      admissionEvidenceHash: 'sha256:abc123',
      admissionEvidenceHashVerified: true,
    });
    assert.equal(isNonAiClassificationJob(matched, { admissionModeActive: true, glmOperational: false }), true, `${source} verified must be eligible`);
    assert.equal(isNonAiClassificationJob(matched, { admissionModeActive: false, glmOperational: true }), false, `${source} must stay blocked when admission mode is OFF`);
    assert.equal(classificationHandoffPriority(matched, emptyEnv), 23, `${source} verified must enqueue at priority 23`);

    for (const [label, overrides] of [
      ['unverified', { admissionEvidenceHashVerified: undefined }],
      ['drifted', { admissionEvidenceHashVerified: false }],
      ['unclassified', { admissionClassified: false, admissionEvidenceHashVerified: true }],
      ['empty hash', { admissionEvidenceHash: '', admissionEvidenceHashVerified: true }],
      ['whitespace hash', { admissionEvidenceHash: '   ', admissionEvidenceHashVerified: true }],
      ['missing decisionId', { admissionDecisionId: '', admissionEvidenceHashVerified: true }],
      ['unconfirmed', { admissionConfirmedTrading: false, admissionEvidenceHashVerified: true }],
    ] as const) {
      const invalid = admissionPayload({
        admissionDecisionSource: source,
        admissionClassified: true,
        admissionEvidenceHash: 'sha256:abc123',
        ...overrides,
      });
      assert.equal(isNonAiClassificationJob(invalid, { admissionModeActive: true, glmOperational: true }), false, `${source} (${label}) must stay blocked`);
      assert.equal(classificationHandoffPriority(invalid, emptyEnv), 21, `${source} (${label}) must stay at priority 21`);
    }
  }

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

  // Raw NONE, untagged qwenLane fallthrough, GLM fallthrough, and legacy hashless SEMANTIC stay blocked at priority 21.
  const rawNone = { channelId: 'UCtest', candidate: { channelId: 'UCtest', enrichmentStage: 0 } };
  const untaggedQwen = { channelId: 'UCtest', queryScopeKey: 'qwen:UCtest', discoveryJobId: 'qwen-handoff:UCtest', candidate: { channelId: 'UCtest' } };
  const glmFallthrough = { channelId: 'UCtest', candidate: { channelId: 'UCtest' }, glmCascadeDirect: false };
  const legacyHashlessSemantic = admissionPayload({ admissionDecisionSource: 'SEMANTIC', admissionClassified: true });
  for (const payload of [rawNone, untaggedQwen, glmFallthrough, legacyHashlessSemantic]) {
    assert.equal(isNonAiClassificationJob(payload, { admissionModeActive: true, glmOperational: true }), false);
    assert.equal(classificationHandoffPriority(payload, emptyEnv), 21);
  }
});

test('hasExplicitSemanticProvenance rejects defaulted SEMANTIC labels from resumeAdmissionDecisionSource', () => {
  // resumeAdmissionDecisionSource still defaults missing metadata to 'SEMANTIC'.
  assert.equal(resumeAdmissionDecisionSource({ decisionKey: null, semanticOutput: null }), 'SEMANTIC');
  assert.equal(resumeAdmissionDecisionSource({ decisionKey: 'cand:ADMIT:h', semanticOutput: {} }), 'SEMANTIC');

  // Defaulted / provenance-less rows must NOT be treated as explicit semantic decisions.
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC' }), false);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', provider: '', model: '', rawSource: '' }), false);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', model: 'unknown' }), false);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'GLM', provider: 'gemini_semantic' }), false);

  // Explicit semantic provider, rawSource, or model names qualify.
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', provider: 'gemini_semantic' }), true);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', provider: 'groq_semantic' }), true);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', provider: 'gemini_free_semantic' }), true);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', provider: 'qwen_semantic' }), true);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', rawSource: 'SEMANTIC' }), true);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', model: 'gemini-2.5-flash' }), true);
  assert.equal(hasExplicitSemanticProvenance({ decisionSource: 'SEMANTIC', model: 'evidence-engine' }), true);
});

test('handoff priority 23 sits strictly above raw NONE (21) and below manual (25) and VERIFY (30)', () => {
  assert.equal(CLASSIFICATION_JOB_PRIORITY_DEFAULT, 21);
  assert.equal(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT, 23);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT > CLASSIFICATION_JOB_PRIORITY_DEFAULT);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT < 25);
  assert.ok(CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT < 30);
});

test('all verified Stage 1 admission sources satisfy admissionShortcutEligible without extra cloud AI calls', () => {
  for (const source of ['DETERMINISTIC', 'CLASSIFIER_V13', 'CLASSIFIER_V12', 'QWEN', 'HUMAN', 'GLM', 'GEMINI_DECISION_2', 'GLYPH_CLUSTER', 'SEMANTIC'] as const) {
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
  for (const source of ['GLM', 'GEMINI_DECISION_2', 'GLYPH_CLUSTER', 'SEMANTIC'] as const) {
    assert.equal(
      admissionShortcutEligible({
        admissionConfirmedTrading: true,
        admissionDecisionId: 'dec-shortcut',
        admissionDecisionSource: source,
        admissionClassified: false,
      }, 'ACTIVE'),
      false,
      `${source} must not shortcut without admissionClassified=true`,
    );
  }
});

test('nonAiClassificationEligibilitySql enforces per-job predicates including unified sources and separate SEMANTIC branch', () => {
  const sql = nonAiClassificationEligibilitySql('$7', '$8');
  assert.match(sql, /\$7::boolean/);
  assert.match(sql, /\$8::boolean/);
  assert.match(sql, /admissionConfirmedTrading',''\) = 'true'/);
  assert.match(sql, /admissionDecisionId/);
  for (const source of ['DETERMINISTIC', 'CLASSIFIER_V13', 'CLASSIFIER_V12', 'QWEN', 'HUMAN']) {
    assert.ok(sql.includes(`'${source}'`), `SQL predicate must include ${source}`);
  }
  assert.match(
    sql,
    /IN \('GLM','GEMINI_DECISION_2','GLYPH_CLUSTER'\)[\s\S]*?admissionClassified[\s\S]*?admissionEvidenceHashVerified[\s\S]*?NULLIF\(btrim\(COALESCE\(payload->'candidate'->>'admissionEvidenceHash',''\)\),''\) IS NOT NULL/,
  );
  assert.match(
    sql,
    /COALESCE\(payload->'candidate'->>'admissionDecisionSource',''\) = 'SEMANTIC'[\s\S]*?admissionClassified[\s\S]*?admissionEvidenceHashVerified[\s\S]*?NULLIF\(btrim\(COALESCE\(payload->'candidate'->>'admissionEvidenceHash',''\)\),''\) IS NOT NULL/,
  );
  assert.match(sql, /\$8::boolean[\s\S]*glmCascadeDirect',''\) = 'true'[\s\S]*glmDirectVerified',''\) = 'true'[\s\S]*glmDirectChecksum/);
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
    dbCoreSource.indexOf('export function buildClaimJobSelectSql('),
    dbCoreSource.indexOf('export async function completeJob('),
  );
  const claimBody = dbCoreSource.slice(
    dbCoreSource.indexOf('export async function claimNextJob('),
    dbCoreSource.indexOf('export async function completeJob('),
  );
  const filterMatches = claimFn.match(/\(NOT \$6::boolean OR type <> '\$\{CLASSIFICATION_JOB_TYPE\}' OR \$\{nonAiSql\}\)/g) || [];
  assert.equal(filterMatches.length, 1, 'the single unified FOR UPDATE SKIP LOCKED query must enforce the per-job cooldown predicate');
  const lockMatches = claimFn.match(/FOR UPDATE SKIP LOCKED/g) || [];
  assert.equal(lockMatches.length, 1, 'claimNextJob must execute a single FOR UPDATE SKIP LOCKED SELECT per loop iteration without a duplicate re-select');
  assert.match(claimBody, /buildClaimJobSelectSql\(/, 'claimNextJob must delegate its claim SELECT to buildClaimJobSelectSql');
  assert.equal(/FOR UPDATE SKIP LOCKED/.test(claimBody), false, 'claimNextJob must not bypass buildClaimJobSelectSql with an inline lock query');
  assert.equal(/SELECT \* FROM jobs/.test(claimBody), false, 'claimNextJob must not run a separate SELECT * FROM jobs query');

  assert.match(admissionSource, /UNIFIED_VERIFIED_ADMISSION_SOURCES/);
  assert.match(admissionSource, /hasExplicitSemanticProvenance/);
  assert.match(admissionSource, /evidenceHashAuthoritative:\s*Boolean\(authoritativeDecisionHash\)/);
  assert.match(admissionSource, /semanticProvenanceExplicit:\s*hasExplicitSemanticProvenance\(/);
  assert.match(admissionSource, /admissionEvidenceHashVerified = computedChecksum === candidate\.admissionEvidenceHash/);
  assert.match(admissionSource, /priority:\s*classificationHandoffPriority\(payload\)/);
  assert.match(glmWorkerSource, /glmDirectVerified: true/);
  assert.match(glmWorkerSource, /glmDirectChecksum: snapshotChecksum/);
  assert.match(glmWorkerSource, /const handoffPriority = classificationHandoffPriority\(payload\);/);
  assert.equal((glmWorkerSource.match(/priority:\s*handoffPriority/g) || []).length, 2, 'initial and FAILED-retry GLM handoff enqueues must share handoffPriority');
});
