import assert from 'node:assert/strict';
import test from 'node:test';
import { claimNextJob, getDb } from './dbCore';

const dedicatedDatabaseUrl = process.env.STAGE2_QUEUE_ELIGIBILITY_TEST_DATABASE_URL;
if (dedicatedDatabaseUrl) process.env.DATABASE_URL = dedicatedDatabaseUrl;
const enabled = Boolean(dedicatedDatabaseUrl);
const maybe = enabled ? test : test.skip;

const CDC = 'CLASSIFY_DISCOVERED_CHANNEL';
const VERIFY = 'VERIFY_CHANNEL_ADMISSION';

async function insertJob(
  db: any,
  ids: string[],
  type: string,
  priority: number,
  payload: Record<string, unknown>,
  ageSeconds: number,
  tag: string,
): Promise<string> {
  const res = await db.query(
    `INSERT INTO jobs(type, payload, priority, max_attempts, status, attempts, run_after, created_at, updated_at, idempotency_key)
     VALUES($1, $2::jsonb, $3, 4, 'PENDING', 0, now() - interval '1 minute', now() - ($4::int * interval '1 second'), now() - ($4::int * interval '1 second'), $5)
     RETURNING id`,
    [type, JSON.stringify(payload), priority, ageSeconds, `stage2-elig-${tag}-${Date.now()}-${Math.random().toString(16).slice(2)}`],
  );
  const id = String(res.rows[0].id);
  ids.push(id);
  return id;
}

async function cleanup(db: any, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.query(`DELETE FROM job_attempts WHERE job_id = ANY($1::uuid[])`, [ids]);
  await db.query(`DELETE FROM jobs WHERE id = ANY($1::uuid[])`, [ids]);
}

maybe('claimNextJob enforces per-job cooldown eligibility across all job classes on PostgreSQL', async () => {
  const db = await getDb();
  const ids: string[] = [];
  try {
    const rawNoneId = await insertJob(db, ids, CDC, 21, { channelId: 'UCraw', candidate: { channelId: 'UCraw', enrichmentStage: 0 } }, 900, 'raw-none');
    const untaggedQwenId = await insertJob(db, ids, CDC, 21, { channelId: 'UCqwenraw', queryScopeKey: 'qwen:UCqwenraw', discoveryJobId: 'qwen-handoff:UCqwenraw', candidate: { channelId: 'UCqwenraw' } }, 850, 'qwen-untagged');
    const unverifiedGlmAdmId = await insertJob(db, ids, CDC, 21, { channelId: 'UCglmu', candidate: { channelId: 'UCglmu', admissionConfirmedTrading: true, admissionDecisionId: 'd-gu', admissionDecisionSource: 'GLM', admissionClassified: true, admissionEvidenceHash: 'sha256:x' } }, 800, 'glm-unverified');
    const driftedGlmAdmId = await insertJob(db, ids, CDC, 21, { channelId: 'UCglmd', candidate: { channelId: 'UCglmd', admissionConfirmedTrading: true, admissionDecisionId: 'd-gd', admissionDecisionSource: 'GLM', admissionClassified: true, admissionEvidenceHash: 'sha256:x', admissionEvidenceHashVerified: false } }, 790, 'glm-drifted');
    const unverifiedGlmDirectId = await insertJob(db, ids, CDC, 23, { channelId: 'UCgd-u', candidate: { channelId: 'UCgd-u' }, glmCascadeDirect: true }, 780, 'glmdir-unverified');
    const semanticLegacyId = await insertJob(db, ids, CDC, 21, { channelId: 'UCsem', candidate: { channelId: 'UCsem', admissionConfirmedTrading: true, admissionDecisionId: 'd-sem', admissionDecisionSource: 'SEMANTIC', admissionClassified: true } }, 770, 'semantic-legacy');
    const semanticDriftedId = await insertJob(db, ids, CDC, 21, { channelId: 'UCsemd', candidate: { channelId: 'UCsemd', admissionConfirmedTrading: true, admissionDecisionId: 'd-semd', admissionDecisionSource: 'SEMANTIC', admissionClassified: true, admissionEvidenceHash: 'sha256:stale', admissionEvidenceHashVerified: false } }, 760, 'semantic-drifted');
    const d2UnverifiedId = await insertJob(db, ids, CDC, 21, { channelId: 'UCd2u', candidate: { channelId: 'UCd2u', admissionConfirmedTrading: true, admissionDecisionId: 'd-d2u', admissionDecisionSource: 'GEMINI_DECISION_2', admissionClassified: true, admissionEvidenceHash: 'sha256:x' } }, 750, 'd2-unverified');
    const glyphNoHashId = await insertJob(db, ids, CDC, 21, { channelId: 'UCglnh', candidate: { channelId: 'UCglnh', admissionConfirmedTrading: true, admissionDecisionId: 'd-glnh', admissionDecisionSource: 'GLYPH_CLUSTER', admissionClassified: true, admissionEvidenceHash: '', admissionEvidenceHashVerified: true } }, 740, 'glyph-nohash');

    const detId = await insertJob(db, ids, CDC, 23, { channelId: 'UCdet', candidate: { channelId: 'UCdet', admissionConfirmedTrading: true, admissionDecisionId: 'd-det', admissionDecisionSource: 'DETERMINISTIC' } }, 500, 'det');
    const v13Id = await insertJob(db, ids, CDC, 23, { channelId: 'UCv13', candidate: { channelId: 'UCv13', admissionConfirmedTrading: true, admissionDecisionId: 'd-v13', admissionDecisionSource: 'CLASSIFIER_V13' } }, 490, 'v13');
    const v12Id = await insertJob(db, ids, CDC, 23, { channelId: 'UCv12', candidate: { channelId: 'UCv12', admissionConfirmedTrading: true, admissionDecisionId: 'd-v12', admissionDecisionSource: 'CLASSIFIER_V12' } }, 480, 'v12');
    const qwenAdmId = await insertJob(db, ids, CDC, 23, { channelId: 'UCqwen', candidate: { channelId: 'UCqwen', admissionConfirmedTrading: true, admissionDecisionId: 'd-qwen', admissionDecisionSource: 'QWEN' } }, 470, 'qwen-adm');
    const humanAdmId = await insertJob(db, ids, CDC, 23, { channelId: 'UChuman', candidate: { channelId: 'UChuman', admissionConfirmedTrading: true, admissionDecisionId: 'd-hum', admissionDecisionSource: 'HUMAN' } }, 460, 'human');
    const glmVerifiedAdmId = await insertJob(db, ids, CDC, 23, { channelId: 'UCglmv', candidate: { channelId: 'UCglmv', admissionConfirmedTrading: true, admissionDecisionId: 'd-gv', admissionDecisionSource: 'GLM', admissionClassified: true, admissionEvidenceHash: 'sha256:ok', admissionEvidenceHashVerified: true } }, 450, 'glm-verified');
    const d2VerifiedAdmId = await insertJob(db, ids, CDC, 23, { channelId: 'UCd2v', candidate: { channelId: 'UCd2v', admissionConfirmedTrading: true, admissionDecisionId: 'd-d2v', admissionDecisionSource: 'GEMINI_DECISION_2', admissionClassified: true, admissionEvidenceHash: 'sha256:ok', admissionEvidenceHashVerified: true } }, 445, 'd2-verified');
    const glyphVerifiedAdmId = await insertJob(db, ids, CDC, 23, { channelId: 'UCglv', candidate: { channelId: 'UCglv', admissionConfirmedTrading: true, admissionDecisionId: 'd-glv', admissionDecisionSource: 'GLYPH_CLUSTER', admissionClassified: true, admissionEvidenceHash: 'sha256:ok', admissionEvidenceHashVerified: true } }, 442, 'glyph-verified');
    const semanticVerifiedAdmId = await insertJob(db, ids, CDC, 23, { channelId: 'UCsemv', candidate: { channelId: 'UCsemv', admissionConfirmedTrading: true, admissionDecisionId: 'd-semv', admissionDecisionSource: 'SEMANTIC', admissionClassified: true, admissionEvidenceHash: 'sha256:ok', admissionEvidenceHashVerified: true } }, 441, 'semantic-verified');
    const glmDirectVerifiedId = await insertJob(db, ids, CDC, 23, { channelId: 'UCgd-v', candidate: { channelId: 'UCgd-v' }, glmCascadeDirect: true, glmDirectVerified: true, glmDirectChecksum: 'abc123' }, 440, 'glmdir-verified');

    const claimedIds: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const job = await claimNextJob('pg-elig-worker', [CDC], undefined, undefined, [], false, {
        nonAiOnly: true,
        admissionModeActive: true,
        glmOperational: true,
      });
      if (!job) break;
      claimedIds.push(job.id);
    }

    assert.deepEqual(
      claimedIds,
      [detId, v13Id, v12Id, qwenAdmId, humanAdmId, glmVerifiedAdmId, d2VerifiedAdmId, glyphVerifiedAdmId, semanticVerifiedAdmId, glmDirectVerifiedId],
      'only verified Stage 1/direct handoffs should be claimed during cooldown, in priority/age order',
    );

    // Every blocked row (including raw NONE, untagged Qwen, unverified/drifted unified, and legacy hashless/drifted SEMANTIC) must stay PENDING.
    const pendingRes = await db.query(`SELECT id FROM jobs WHERE id = ANY($1::uuid[]) AND status = 'PENDING'`, [ids]);
    assert.deepEqual(
      pendingRes.rows.map((r: any) => String(r.id)).sort(),
      [rawNoneId, untaggedQwenId, unverifiedGlmAdmId, driftedGlmAdmId, unverifiedGlmDirectId, semanticLegacyId, semanticDriftedId, d2UnverifiedId, glyphNoHashId].sort(),
    );
  } finally {
    await cleanup(db, ids);
  }
});

maybe('claimNextJob honors admissionModeActive=false and glmOperational=false during cooldown', async () => {
  const db = await getDb();
  const ids: string[] = [];
  try {
    const detId = await insertJob(db, ids, CDC, 23, { channelId: 'UCdet2', candidate: { channelId: 'UCdet2', admissionConfirmedTrading: true, admissionDecisionId: 'd-det2', admissionDecisionSource: 'DETERMINISTIC' } }, 200, 'det2');
    const glmDirectId = await insertJob(db, ids, CDC, 23, { channelId: 'UCgd2', candidate: { channelId: 'UCgd2' }, glmCascadeDirect: true, glmDirectVerified: true, glmDirectChecksum: 'chk2' }, 100, 'gd2');

    // Admission OFF + GLM OFF: neither may be claimed.
    const none = await claimNextJob('pg-elig-off', [CDC], undefined, undefined, [], false, {
      nonAiOnly: true,
      admissionModeActive: false,
      glmOperational: false,
    });
    assert.equal(none, null);
    assert.ok(detId);

    // Admission OFF + GLM ON: only verified glmCascadeDirect claims.
    const onlyGlm = await claimNextJob('pg-elig-glm', [CDC], undefined, undefined, [], false, {
      nonAiOnly: true,
      admissionModeActive: false,
      glmOperational: true,
    });
    assert.equal(onlyGlm?.id, glmDirectId);

    const stillBlocked = await claimNextJob('pg-elig-glm2', [CDC], undefined, undefined, [], false, {
      nonAiOnly: true,
      admissionModeActive: false,
      glmOperational: true,
    });
    assert.equal(stillBlocked, null);
  } finally {
    await cleanup(db, ids);
  }
});

maybe('claimNextJob preserves priority ordering: VERIFY (30) > manual (25) > handoff (23) > raw NONE (21)', async () => {
  const db = await getDb();
  const ids: string[] = [];
  try {
    const rawNoneId = await insertJob(db, ids, CDC, 21, { channelId: 'UCp21', candidate: { channelId: 'UCp21' } }, 400, 'p21');
    const handoffId = await insertJob(db, ids, CDC, 23, { channelId: 'UCp23', candidate: { channelId: 'UCp23', admissionConfirmedTrading: true, admissionDecisionId: 'd-p23', admissionDecisionSource: 'CLASSIFIER_V13' } }, 300, 'p23');
    const manualId = await insertJob(db, ids, CDC, 25, { channelId: 'UCp25', candidate: { channelId: 'UCp25' } }, 200, 'p25');
    const verifyId = await insertJob(db, ids, VERIFY, 30, { channelId: 'UCp30' }, 100, 'p30');

    const order: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const job = await claimNextJob('pg-prio-worker', [CDC, VERIFY]);
      if (!job) break;
      order.push(job.id);
    }
    assert.deepEqual(order, [verifyId, manualId, handoffId, rawNoneId]);
  } finally {
    await cleanup(db, ids);
  }
});
