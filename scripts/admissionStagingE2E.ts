/**
 * Destructive end-to-end admission lifecycle test for a disposable/staging
 * PostgreSQL database only.
 *
 * Required:
 *   ADMISSION_STAGING_DATABASE_URL=postgresql://...
 *   --confirm-staging
 *
 * The script refuses to run without both. It writes only to the database in
 * that URL; it never reads production settings or applies production changes.
 */
import assert from 'node:assert/strict';
import { createReadOnlyDbPool, getDb, getChannelById, insertChannelIfAbsent } from '../server/db';
import {
  enqueueAdmissionVerification,
  findAdmissionCandidate,
  getAdmissionMode,
  hasActiveAdmissionJob,
  upsertAdmissionCandidate,
} from '../server/channelAdmission/store';
import {
  resolveAdmissionReview,
  resumeAdmittedCandidate,
  verifyAdmissionCandidate,
} from '../server/channelAdmission';
import { nextAdmissionVerificationAttempt, processAdmissionVerificationJob } from '../server/channelAdmission/worker';
import { resolveJobQuotaOrigin } from '../server/quotaOrigin';
import type { AdmissionCandidateInput, AdmissionEvidence } from '../server/channelAdmission/types';
import type { ChannelRecord } from '../src/types';

const PREFIX = 'UCSTG_';

function fixtureEvidence(input: {
  channelId: string;
  channelName: string;
  description: string;
  videos: Array<{ title: string; description?: string }>;
}): AdmissionEvidence {
  return {
    channelId: input.channelId,
    channelName: input.channelName,
    youtubeUrl: `https://youtube.com/channel/${input.channelId}`,
    description: input.description,
    links: [],
    country: 'SE',
    declaredLanguage: 'en',
    videos: input.videos.map((video, index) => ({
      videoId: `v${index}`,
      title: video.title,
      description: video.description || '',
      publishedAt: '2026-11-01T00:00:00.000Z',
    })),
    source: 'automated_query',
    targetCountry: 'Sweden',
    evidenceCoverage: 'COMPLETE',
    fetchedAt: new Date().toISOString(),
  };
}

const tradingEvidence = fixtureEvidence({
  channelId: `${PREFIX}DET_ADMIT`,
  channelName: 'Nifty Hindi Trader',
  description: 'Nifty और Bank Nifty पर रोज़ाना ट्रेडिंग विश्लेषण, चार्ट सेटअप और रिस्क मैनेजमेंट.',
  videos: [
    { title: 'Nifty 50 आज का विश्लेषण', description: 'Technical analysis और price action.' },
    { title: 'Bank Nifty ट्रेड सेटअप', description: 'Market structure और risk management.' },
    { title: 'Weekly market outlook', description: 'Support and resistance levels.' },
  ],
});

const cookingEvidence = fixtureEvidence({
  channelId: `${PREFIX}DET_REJECT`,
  channelName: 'Kikifoodies',
  description: 'Cooking made SIMPLE',
  videos: [
    { title: 'The best Sliced Bread Recipe', description: 'Ingredients and baking instructions.' },
    { title: 'Mexican Red Rice Recipe', description: 'A rice recipe.' },
    { title: 'Easy Chicken StirFry', description: 'A cooking recipe.' },
    { title: 'How to Make Puff Puff', description: 'A pastry recipe.' },
  ],
});

const reviewEvidence = fixtureEvidence({
  channelId: `${PREFIX}REVIEW`,
  channelName: 'Sparse Review Candidate',
  // No meaningful creator content: the check must never depend on a live AI
  // provider or on arbitrary short text being judged as evidence.
  description: 'Share your videos with friends, family, and the world',
  videos: [],
});

const humanAdmitEvidence = fixtureEvidence({
  channelId: `${PREFIX}HUMAN_ADMIT`,
  channelName: 'Human Admit Candidate',
  description: 'Short bio',
  videos: [{ title: 'One video' }],
});

function candidateInput(evidence: AdmissionEvidence): AdmissionCandidateInput {
  return {
    candidate: {
      channelId: evidence.channelId,
      channelName: evidence.channelName,
      youtubeUrl: evidence.youtubeUrl,
      description: evidence.description,
      videoTitles: evidence.videos.map(video => video.title),
      videoDescriptions: evidence.videos.map(video => video.description),
    },
    targetCountry: 'Sweden',
    source: 'automated_query',
  };
}

async function prepareNeedsReviewCandidate(db: any, evidence: AdmissionEvidence): Promise<{ input: AdmissionCandidateInput; row: any }> {
  const input = candidateInput(evidence);
  const row = await upsertAdmissionCandidate(input);
  await db.query(
    `UPDATE semantic_admission_candidates
        SET status='NEEDS_REVIEW', decision='NEEDS_REVIEW', evidence_snapshot=$2, attempts=0, next_check_at=NULL, expires_at=NULL
      WHERE id=$1`,
    [row.id, JSON.stringify(evidence)],
  );
  return { input, row: await findAdmissionCandidate(evidence.channelId) };
}

async function cleanup(db: any): Promise<void> {
  // LEFT(..., length($1)) treats the underscore in UCSTG_ literally; LIKE
  // would interpret it as a single-character wildcard.
  await db.query(`DELETE FROM semantic_admission_sightings WHERE candidate_id IN (SELECT id FROM semantic_admission_candidates WHERE LEFT(channel_id, length($1)) = $1)`, [PREFIX]);
  await db.query(`DELETE FROM semantic_admission_decisions WHERE LEFT(channel_id, length($1)) = $1`, [PREFIX]);
  await db.query(`DELETE FROM semantic_admission_candidates WHERE LEFT(channel_id, length($1)) = $1`, [PREFIX]);
  await db.query(`DELETE FROM jobs WHERE LEFT(payload->>'channelId', length($1)) = $1`, [PREFIX]);
  await db.query(`DELETE FROM channel_reviews WHERE LEFT(channel_id, length($1)) = $1`, [PREFIX]);
  await db.query(`DELETE FROM channels WHERE LEFT(channel_id, length($1)) = $1`, [PREFIX]);
}

async function insertDeferredChannel(channelId: string): Promise<void> {
  const now = new Date().toISOString();
  const channel: ChannelRecord = {
    channel_id: channelId,
    channel_name: 'Deferred Review Channel',
    youtube_url: `https://youtube.com/channel/${channelId}`,
    country: 'SE',
    country_status: 'UNCERTAIN',
    confidence_score: 0,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'INTAKE_DEFERRED',
    scan_attempts: 0,
    discovery_source: 'automated_query',
    first_seen: now,
    last_checked: now,
    trading_status: 'UNCERTAIN',
    trading_confidence_score: 0,
    trading_category: 'General Trading',
  };
  await insertChannelIfAbsent(channel);
}

function assertIsolatedStagingUrl(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('STAGING_URL_INVALID');
  }
  for (const key of ['host', 'hostaddr', 'port', 'dbname', 'user', 'password']) {
    if (url.searchParams.has(key)) throw new Error('STAGING_URL_ROUTING_OVERRIDE_REJECTED');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, '')).toLowerCase();
  const local = ['localhost', '127.0.0.1', '::1'].includes(host);
  const named = /(^|[-_.])(staging|stage|test|disposable|e2e)([-_.]|$)/i.test(database)
    || /(^|[-_.])(staging|stage|test|disposable|e2e)([-_.]|$)/i.test(host);
  if (/prod/i.test(host) || /prod/i.test(database)) throw new Error('REFUSING_PRODUCTION_LIKE_URL');
  if (!local && !named) throw new Error('STAGING_URL_REQUIRES_LOCAL_OR_STAGING_MARKER');
}

async function main(): Promise<void> {
  if (!process.argv.includes('--confirm-staging')) {
    throw new Error('REFUSING_TO_RUN: pass --confirm-staging');
  }
  const stagingUrl = String(process.env.ADMISSION_STAGING_DATABASE_URL || '').trim();
  if (!stagingUrl) throw new Error('ADMISSION_STAGING_DATABASE_URL_REQUIRED');
  assertIsolatedStagingUrl(stagingUrl);
  process.env.DATABASE_URL = stagingUrl;

  // Probe with a non-migrating read-only pool before getDb(), which applies
  // pending migrations and seeds defaults. The destructive E2E must verify the
  // connected database identity before any schema or data write.
  const probe = createReadOnlyDbPool('admission-staging-identity');
  let actualDatabase = '';
  try {
    actualDatabase = String((await probe.query('SELECT current_database() AS name')).rows[0]?.name || '').toLowerCase();
  } finally {
    await probe.end().catch(() => undefined);
  }
  if (!/(^|[-_.])(staging|stage|test|disposable|e2e)([-_.]|$)/i.test(actualDatabase)) {
    throw new Error('CONNECTED_DATABASE_IS_NOT_STAGING');
  }
  const db = await getDb();
  const previousMode = await db.query(`SELECT setting_value FROM app_settings WHERE setting_key='channel_admission_mode' LIMIT 1`);
  const checks: Array<{ name: string; ok: boolean; details?: unknown }> = [];
  const check = async (name: string, work: () => Promise<unknown>) => {
    try {
      const details = await work();
      checks.push({ name, ok: true, details });
      console.log(JSON.stringify({ event: 'staging_check', name, ok: true, details }));
    } catch (error) {
      checks.push({ name, ok: false, details: error instanceof Error ? error.message : String(error) });
      console.log(JSON.stringify({ event: 'staging_check', name, ok: false, error: error instanceof Error ? error.message : String(error) }));
      // Keep executing the remaining lifecycle checks so one failure still
      // produces the full summary; the batch exits non-zero at the end.
      return undefined;
    }
  };

  try {
  await cleanup(db);
  await db.query(`INSERT INTO app_settings(setting_key,setting_value) VALUES('channel_admission_mode','ACTIVE') ON CONFLICT (setting_key) DO UPDATE SET setting_value='ACTIVE'`);
  assert.equal(await getAdmissionMode(), 'ACTIVE');
  checks.push({ name: 'admission mode ACTIVE in staging', ok: true });

  const schema = await db.query(`SELECT to_regclass('public.semantic_admission_candidates') AS candidates, to_regclass('public.semantic_admission_decisions') AS decisions`);
  assert.ok(schema.rows[0]?.candidates && schema.rows[0]?.decisions, 'migration 182 tables missing');
  checks.push({ name: 'migration 182 tables present', ok: true });

  await check('pre-channel admission provenance is sticky and resolved before dispatch', async () => {
    const evidence = fixtureEvidence({
      channelId: `${PREFIX}PROBE_STICKY`,
      channelName: 'Probe Sticky Trader',
      description: 'Nifty trading analysis and risk management.',
      videos: [
        { title: 'Nifty analysis', description: 'Technical analysis and price action.' },
        { title: 'Bank Nifty setup', description: 'Market structure and risk management.' },
      ],
    });
    const probeInput = candidateInput(evidence);
    probeInput.candidate.quotaOrigin = 'PROBE';
    const probeRow = await upsertAdmissionCandidate(probeInput);
    assert.equal(probeRow.raw_observation.quotaOrigin, 'PROBE');

    const normalInput = candidateInput(evidence);
    normalInput.candidate.quotaOrigin = 'NORMAL';
    const normalRow = await upsertAdmissionCandidate(normalInput);
    assert.equal(normalRow.raw_observation.quotaOrigin, 'PROBE');

    const job = await enqueueAdmissionVerification({ candidate: normalInput });
    assert.ok(job);
    const resolved = await resolveJobQuotaOrigin({
      type: 'VERIFY_CHANNEL_ADMISSION',
      payload: job!.payload,
    });
    assert.equal(resolved, 'PROBE');
    return { persisted: normalRow.raw_observation.quotaOrigin, resolved, jobOrigin: (job!.payload as any).quotaOrigin };
  });

  await check('deterministic ADMIT persists ledger, candidate, channel and Gate 3 job once without CLASSIFY', async () => {
    const input = candidateInput(tradingEvidence);
    const row = await upsertAdmissionCandidate(input);
    const result = await verifyAdmissionCandidate(input, { row, evidenceOverride: tradingEvidence });
    assert.equal(result.status, 'ADMITTED');
    assert.equal(result.decisionSource, 'DETERMINISTIC');
    const candidate = await findAdmissionCandidate(tradingEvidence.channelId);
    assert.equal(candidate?.status, 'ADMITTED');
    const ledger = await db.query(`SELECT decision,evidence_hash,semantic_output FROM semantic_admission_decisions WHERE channel_id=$1 ORDER BY created_at DESC LIMIT 1`, [tradingEvidence.channelId]);
    assert.equal(ledger.rows[0]?.decision, 'ADMIT');
    assert.ok(ledger.rows[0]?.evidence_hash);
    const channel = await getChannelById(tradingEvidence.channelId);
    assert.equal(channel?.admission_status, 'ADMITTED');
    assert.equal(channel?.trading_status, 'TRADING_CONFIRMED');
    assert.ok(channel?.admission_decision_id);
    const classifyJobs = await db.query(`SELECT id FROM jobs WHERE payload->>'channelId'=$1 AND type='CLASSIFY_DISCOVERED_CHANNEL'`, [tradingEvidence.channelId]);
    assert.equal(classifyJobs.rowCount, 0);
    const gate3Jobs = await db.query(`SELECT id,status,priority,payload FROM jobs WHERE payload->>'channelId'=$1 AND type='RETRY_COMMUNITY_ACQUISITION'`, [tradingEvidence.channelId]);
    assert.equal(gate3Jobs.rowCount, 1);
    assert.equal(Number(gate3Jobs.rows[0]?.priority), 20);
    assert.equal(gate3Jobs.rows[0]?.payload?.postAdmissionSettle, true);
    await resumeAdmittedCandidate(input, candidate!);
    await resumeAdmittedCandidate(input, candidate!);
    const gate3Again = await db.query(`SELECT id FROM jobs WHERE payload->>'channelId'=$1 AND type='RETRY_COMMUNITY_ACQUISITION'`, [tradingEvidence.channelId]);
    assert.equal(gate3Again.rowCount, 1);
    return { candidateStatus: candidate?.status, channelAdmissionStatus: channel?.admission_status, gate3Jobs: gate3Again.rowCount };
  });

  await check('deterministic REJECT is terminal, cited and never creates a channel or classification job', async () => {
    const input = candidateInput(cookingEvidence);
    const row = await upsertAdmissionCandidate(input);
    const result = await verifyAdmissionCandidate(input, { row, evidenceOverride: cookingEvidence });
    assert.equal(result.status, 'REJECTED_UNRELATED');
    assert.equal(result.decisionSource, 'DETERMINISTIC');
    assert.ok((result.judgment?.citations || []).length >= 2);
    const candidate = await findAdmissionCandidate(cookingEvidence.channelId);
    assert.equal(candidate?.status, 'REJECTED_UNRELATED');
    const ledger = await db.query(`SELECT decision FROM semantic_admission_decisions WHERE channel_id=$1 LIMIT 1`, [cookingEvidence.channelId]);
    assert.equal(ledger.rows[0]?.decision, 'REJECT_UNRELATED');
    const channel = await getChannelById(cookingEvidence.channelId);
    assert.equal(channel, null);
    const jobs = await db.query(`SELECT id FROM jobs WHERE payload->>'channelId'=$1`, [cookingEvidence.channelId]);
    assert.equal(jobs.rowCount, 0);
    return { citations: result.judgment?.citations.length || 0, channel: null };
  });

  await check('resume rebuilds a missing admitted channel from the durable decision and queues Gate 3', async () => {
    const evidence = { ...tradingEvidence, channelId: `${PREFIX}RESUME`, channelName: 'Resume Trader', youtubeUrl: `https://youtube.com/channel/${PREFIX}RESUME` };
    const input = candidateInput(evidence);
    const row = await upsertAdmissionCandidate(input);
    const result = await verifyAdmissionCandidate(input, { row, evidenceOverride: evidence });
    assert.equal(result.status, 'ADMITTED');
    await db.query(`DELETE FROM jobs WHERE payload->>'channelId'=$1 AND type IN ('CLASSIFY_DISCOVERED_CHANNEL','RETRY_COMMUNITY_ACQUISITION')`, [evidence.channelId]);
    await db.query(`DELETE FROM channels WHERE channel_id=$1`, [evidence.channelId]);
    await db.query(
      `UPDATE semantic_admission_candidates
          SET semantic_output=jsonb_set(COALESCE(semantic_output,'{}'::jsonb),'{tradingFocus}','0'::jsonb)
        WHERE channel_id=$1`,
      [evidence.channelId],
    );
    await db.query(
      `UPDATE semantic_admission_decisions
          SET semantic_output=jsonb_set(COALESCE(semantic_output,'{}'::jsonb),'{tradingFocus}','77'::jsonb)
        WHERE channel_id=$1`,
      [evidence.channelId],
    );
    assert.equal(await getChannelById(evidence.channelId), null);
    const candidate = await findAdmissionCandidate(evidence.channelId);
    const resumed = await resumeAdmittedCandidate(input, candidate!);
    assert.equal(resumed, true);
    const channel = await getChannelById(evidence.channelId);
    assert.equal(channel?.admission_status, 'ADMITTED');
    assert.equal(channel?.trading_status, 'TRADING_CONFIRMED');
    assert.equal(channel?.trading_confidence_score, 77);
    const classifyJobs = await db.query(`SELECT id FROM jobs WHERE payload->>'channelId'=$1 AND type='CLASSIFY_DISCOVERED_CHANNEL'`, [evidence.channelId]);
    assert.equal(classifyJobs.rowCount, 0);
    const gate3Jobs = await db.query(`SELECT priority,payload FROM jobs WHERE payload->>'channelId'=$1 AND type='RETRY_COMMUNITY_ACQUISITION'`, [evidence.channelId]);
    assert.equal(gate3Jobs.rowCount, 1);
    assert.equal(Number(gate3Jobs.rows[0].priority), 20);
    assert.equal(gate3Jobs.rows[0].payload?.postAdmissionSettle, true);
    assert.equal(gate3Jobs.rows[0].payload?.quotaOrigin, 'NORMAL');
    return { channel: channel?.admission_status, gate3Jobs: gate3Jobs.rowCount };
  });

  await check('deterministic ambiguity stays in the ledger without a catalog row or enrichment judgment', async () => {
    const input = candidateInput(reviewEvidence);
    const row = await upsertAdmissionCandidate(input);
    const result = await verifyAdmissionCandidate(input, { row, evidenceOverride: reviewEvidence });
    assert.equal(result.status, 'WAITING_EVIDENCE');
    const candidate = await findAdmissionCandidate(reviewEvidence.channelId);
    assert.equal(candidate?.status, 'WAITING_EVIDENCE');
    assert.equal(candidate?.semantic_output, null, 'an unresolved candidate must not persist a semantic admission judgment');
    assert.ok((candidate?.reason_codes || []).includes('EVIDENCE_ACQUISITION_REQUIRED'));
    const ledger = await db.query(`SELECT decision,semantic_output FROM semantic_admission_decisions WHERE channel_id=$1 LIMIT 1`, [reviewEvidence.channelId]);
    assert.equal(ledger.rowCount, 0, 'unresolved evidence must not write a terminal decision');
    const channel = await getChannelById(reviewEvidence.channelId);
    assert.equal(channel, null, 'unresolved evidence must never create a catalog row');
    const jobs = await db.query(`SELECT type FROM jobs WHERE payload->>'channelId'=$1`, [reviewEvidence.channelId]);
    assert.equal(jobs.rowCount, 0, 'the pre-catalog judge runs before any enrichment handoff');
    return { candidateStatus: candidate?.status, reasonCodes: candidate?.reason_codes };
  });

  await check('human review ADMIT creates a channel and one durable classification', async () => {
    await prepareNeedsReviewCandidate(db, humanAdmitEvidence);
    const resolved = await resolveAdmissionReview({
      channelId: humanAdmitEvidence.channelId,
      action: 'ADMIT',
      reviewer: 'staging-e2e',
      reason: 'fixture confirms trading evidence',
    });
    assert.equal(resolved.status, 'ADMITTED');
    const candidate = await findAdmissionCandidate(humanAdmitEvidence.channelId);
    assert.equal(candidate?.status, 'ADMITTED');
    const channel = await getChannelById(humanAdmitEvidence.channelId);
    assert.equal(channel?.admission_status, 'ADMITTED');
    const classifyJobs = await db.query(`SELECT id FROM jobs WHERE payload->>'channelId'=$1 AND type='CLASSIFY_DISCOVERED_CHANNEL'`, [humanAdmitEvidence.channelId]);
    assert.equal(classifyJobs.rowCount, 0);
    const gate3Jobs = await db.query(`SELECT id FROM jobs WHERE payload->>'channelId'=$1 AND type='RETRY_COMMUNITY_ACQUISITION'`, [humanAdmitEvidence.channelId]);
    assert.equal(gate3Jobs.rowCount, 1);
    const ledger = await db.query(`SELECT decision FROM semantic_admission_decisions WHERE channel_id=$1 ORDER BY created_at DESC LIMIT 1`, [humanAdmitEvidence.channelId]);
    assert.equal(ledger.rows[0]?.decision, 'ADMIT');
    return { status: resolved.status, classificationJobs: classifyJobs.rowCount, gate3Jobs: gate3Jobs.rowCount };
  });

  await check('human review REJECT projects an existing deferred channel', async () => {
    const evidence = fixtureEvidence({
      channelId: `${PREFIX}REVIEW_REJECT`,
      channelName: 'Human Reject Candidate',
      description: 'Short bio',
      videos: [{ title: 'One video' }],
    });
    await insertDeferredChannel(evidence.channelId);
    await prepareNeedsReviewCandidate(db, evidence);
    const resolved = await resolveAdmissionReview({
      channelId: evidence.channelId,
      action: 'REJECT',
      reviewer: 'staging-e2e',
      reason: 'fixture is not a trading creator',
    });
    assert.equal(resolved.status, 'REJECTED_UNRELATED');
    const channel = await getChannelById(evidence.channelId);
    assert.equal(channel?.scan_status, 'SKIPPED_NON_TRADING');
    assert.equal(channel?.trading_status, 'NON_TRADING');
    return { status: resolved.status, channelScanStatus: channel?.scan_status };
  });

  await check('human review REQUEUE creates exactly one fresh PENDING admission job', async () => {
    const evidence = fixtureEvidence({
      channelId: `${PREFIX}REQUEUE`,
      channelName: 'Requeue Candidate',
      description: 'Short bio',
      videos: [{ title: 'One video' }],
    });
    await prepareNeedsReviewCandidate(db, evidence);
    await db.query(`UPDATE semantic_admission_candidates SET attempts=3 WHERE channel_id=$1`, [evidence.channelId]);
    const resolved = await resolveAdmissionReview({
      channelId: evidence.channelId,
      action: 'REQUEUE',
      reviewer: 'staging-e2e',
      reason: 'retry with fresh evidence',
    });
    assert.equal(resolved.status, 'PENDING');
    const jobs = await db.query(`SELECT status,idempotency_key FROM jobs WHERE payload->>'channelId'=$1 AND type='VERIFY_CHANNEL_ADMISSION'`, [evidence.channelId]);
    assert.equal(jobs.rowCount, 1);
    assert.equal(jobs.rows[0].status, 'PENDING');
    assert.match(jobs.rows[0].idempotency_key, /:review:/);
    assert.equal(await hasActiveAdmissionJob(evidence.channelId), true);
    const requeued = await findAdmissionCandidate(evidence.channelId);
    assert.equal(Number(requeued?.attempts), 0);
    return { jobs: jobs.rowCount, key: jobs.rows[0].idempotency_key, attempts: requeued?.attempts };
  });

  await check('provider failure retains attempts/expiry and schedules provider-retry:2 then provider-retry:3', async () => {
    const evidence = fixtureEvidence({
      channelId: `${PREFIX}DEFERRED`,
      channelName: 'Provider Deferred Candidate',
      description: 'Short bio',
      videos: [{ title: 'One video' }],
    });
    const providerEvidence: AdmissionEvidence = {
      ...evidence,
      evidenceCoverage: 'PARTIAL',
      failureReason: 'PROVIDER_RATE_LIMIT',
    };
    const input = candidateInput(evidence);
    const row = await upsertAdmissionCandidate(input);
    const result = await verifyAdmissionCandidate(input, { row, evidenceOverride: providerEvidence });
    assert.equal(result.status, 'PROVIDER_DEFERRED');
    const candidate = await findAdmissionCandidate(evidence.channelId);
    assert.equal(candidate?.status, 'PROVIDER_DEFERRED');
    assert.equal(Number(candidate?.attempts), 0);
    assert.equal(candidate?.expires_at, null);
    assert.ok(candidate?.next_check_at);
    const ledger = await db.query(`SELECT id FROM semantic_admission_decisions WHERE channel_id=$1`, [evidence.channelId]);
    assert.equal(ledger.rowCount, 0);
    const attempt2 = nextAdmissionVerificationAttempt({ status: 'PROVIDER_DEFERRED', jobAttempt: 1, candidateAttempts: 0 });
    await enqueueAdmissionVerification({ candidate: input, attempt: attempt2, runAfter: candidate!.next_check_at!, retryKind: 'provider' });
    const attempt3 = nextAdmissionVerificationAttempt({ status: 'PROVIDER_DEFERRED', jobAttempt: 2, candidateAttempts: 0 });
    await enqueueAdmissionVerification({ candidate: input, attempt: attempt3, runAfter: candidate!.next_check_at!, retryKind: 'provider' });
    const keys = await db.query(`SELECT idempotency_key,status FROM jobs WHERE payload->>'channelId'=$1 AND type='VERIFY_CHANNEL_ADMISSION' ORDER BY idempotency_key`, [evidence.channelId]);
    assert.equal(keys.rowCount, 2);
    assert.ok(keys.rows.some((job: any) => job.idempotency_key.endsWith(':provider-retry:2')));
    assert.ok(keys.rows.some((job: any) => job.idempotency_key.endsWith(':provider-retry:3')));
    return { attempts: candidate?.attempts, expiresAt: candidate?.expires_at, retryKeys: keys.rows.map((job: any) => job.idempotency_key) };
  });

  await check('worker schedules the next provider-deferred successor from the real job payload', async () => {
    const evidence = fixtureEvidence({
      channelId: `${PREFIX}WORKER_DEFER`,
      channelName: 'Worker Deferred Candidate',
      description: 'Short bio',
      videos: [{ title: 'One video' }],
    });
    const providerEvidence: AdmissionEvidence = {
      ...evidence,
      evidenceCoverage: 'PARTIAL',
      failureReason: 'PROVIDER_TIMEOUT',
    };
    const input = candidateInput(evidence);
    await upsertAdmissionCandidate(input);
    const job = await enqueueAdmissionVerification({ candidate: input, attempt: 2, retryKind: 'provider' });
    await processAdmissionVerificationJob(
      { ...job, payload: { ...job.payload, attempt: 2 } } as any,
      { evidenceOverride: providerEvidence },
    );
    const candidate = await findAdmissionCandidate(evidence.channelId);
    assert.equal(candidate?.status, 'PROVIDER_DEFERRED');
    assert.equal(Number(candidate?.attempts), 0);
    assert.equal(candidate?.expires_at, null);
    const keys = await db.query(`SELECT idempotency_key FROM jobs WHERE payload->>'channelId'=$1 AND type='VERIFY_CHANNEL_ADMISSION' ORDER BY idempotency_key`, [evidence.channelId]);
    assert.ok(keys.rows.some((item: any) => item.idempotency_key.endsWith(':provider-retry:2')));
    assert.ok(keys.rows.some((item: any) => item.idempotency_key.endsWith(':provider-retry:3')));
    return { attempts: candidate?.attempts, retryKeys: keys.rows.map((item: any) => item.idempotency_key) };
  });

  await check('duplicate admission enqueue is idempotent and active-job detection works', async () => {
    const evidence = fixtureEvidence({
      channelId: `${PREFIX}DEDUPE`,
      channelName: 'Dedupe Candidate',
      description: 'Short bio',
      videos: [{ title: 'One video' }],
    });
    const input = candidateInput(evidence);
    const first = await upsertAdmissionCandidate(input);
    const second = await upsertAdmissionCandidate(input);
    assert.equal(first.id, second.id);
    await enqueueAdmissionVerification({ candidate: input });
    await enqueueAdmissionVerification({ candidate: input });
    const jobs = await db.query(`SELECT id FROM jobs WHERE payload->>'channelId'=$1 AND type='VERIFY_CHANNEL_ADMISSION'`, [evidence.channelId]);
    assert.equal(jobs.rowCount, 1);
    assert.equal(await hasActiveAdmissionJob(evidence.channelId), true);
    return { candidateRows: 1, admissionJobs: jobs.rowCount };
  });

  const failed = checks.filter(item => !item.ok);
  console.log(JSON.stringify({
    event: 'staging_e2e_complete',
    checks: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    results: checks,
    timestamp: new Date().toISOString(),
  }));
  if (failed.length) process.exitCode = 1;
  } finally {
    // Never leave the disposable/staging database with the gate ACTIVE or a
    // setting it did not have before this destructive test.
    if (previousMode.rows.length) {
      await db.query(`UPDATE app_settings SET setting_value=$1 WHERE setting_key='channel_admission_mode'`, [String(previousMode.rows[0].setting_value)]);
    } else {
      await db.query(`DELETE FROM app_settings WHERE setting_key='channel_admission_mode'`);
    }
  }
}

main().catch(error => {
  console.error('Staging admission E2E failed:', error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
