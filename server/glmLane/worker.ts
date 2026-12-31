import { randomUUID } from 'node:crypto';
import { getDb } from '../db';
import {
  claimNextJob,
  completeJob,
  enqueueClassificationJobAtomic,
  failJob,
  enqueueJob,
  getJobByIdempotencyKey,
  heartbeatJob,
  rescheduleJob,
  type DurableJob,
} from '../dbCore';
import { buildClassificationJobPayload, classificationHandoffPriority } from '../classificationDecoupling';
import type { DiscoverySource } from '../../src/types';
import type { DiscoveredChannelRaw } from '../youtube';
import {
  assessQwenSufficiency,
  languageGroupOf,
  snapshotFromRawInput,
  type QwenEvidenceSnapshot,
} from '../qwenLane/policy';
import {
  loadQwenEvidence,
  type DirectLookupCandidate,
} from '../qwenLane/worker';
import { callGlmBatch, type GlmBatchCallResult } from './client';
import {
  GLM_BATCH_PENDING_REASON,
  GLM_CLASSIFY_JOB_TYPE,
  GLM_CLASSIFY_PRIORITY,
  GLM_MODEL_VERSION_DEFAULT,
  GLM_PROMPT_VERSION,
  glmApiKey,
  glmBatchSize,
  glmEnabled,
  glmEvidenceChecksum,
  glmFlushMaxWaitMs,
  glmSweepIntervalMs,
  routeGlmVerdict,
  sanitizeGlmField,
  type GlmVerdict,
} from './policy';

export { GLM_BATCH_PENDING_REASON };

export interface GlmResultRecord {
  channelId: string;
  jobId?: string;
  evidenceChecksum: string;
  modelVersion: string;
  promptVersion: string;
  status: string;
  routeAction: 'DIRECT_TRADING' | 'FALLTHROUGH';
  failureReason?: string | null;
  sufficiencyTier: string;
  languageGroup: string;
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  attempts?: number;
}

export interface LatestGlmResultRow {
  status: string;
  route_action: string;
  evidence_checksum: string;
  model_version: string;
  prompt_version: string;
  failure_reason: string | null;
  created_at: string;
}

export async function recordGlmResult(record: GlmResultRecord, client?: any): Promise<string | null> {
  const db = client || (await getDb());
  const inserted = await db.query(
    `INSERT INTO glm_classification_results
       (channel_id, job_id, evidence_checksum, model_version, prompt_version, status,
        route_action, failure_reason, sufficiency_tier, language_group,
        latency_ms, prompt_tokens, completion_tokens, attempts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (job_id, evidence_checksum) WHERE job_id IS NOT NULL DO NOTHING RETURNING id`,
    [
      record.channelId, record.jobId || null, record.evidenceChecksum, record.modelVersion,
      record.promptVersion, record.status, record.routeAction, record.failureReason || null,
      record.sufficiencyTier, record.languageGroup, record.latencyMs ?? null,
      record.promptTokens ?? null, record.completionTokens ?? null, record.attempts ?? null,
    ],
  );
  return inserted.rows[0]?.id || null;
}

export async function getLatestGlmResultRow(channelId: string, client?: any): Promise<LatestGlmResultRow | null> {
  const db = client || (await getDb());
  const res = await db.query(
    `SELECT status, route_action, evidence_checksum, model_version, prompt_version, failure_reason, created_at
     FROM glm_classification_results WHERE channel_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [channelId],
  );
  return res.rows?.[0] || null;
}

export function glmModelVersion(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.GLM_MODEL || GLM_MODEL_VERSION_DEFAULT);
}

/**
 * Latest GLM row revalidated against the caller's live per-tier evidence
 * checksums (shared with the Qwen seam). Any mismatch returns null so a
 * stale verdict can never be applied to changed evidence.
 */
export function matchGlmResultRow(
  row: LatestGlmResultRow | null,
  candidates: DirectLookupCandidate[],
  env: NodeJS.ProcessEnv = process.env,
): LatestGlmResultRow | null {
  if (!row) return null;
  if (row.route_action !== 'DIRECT_TRADING' && row.route_action !== 'FALLTHROUGH') return null;
  if (row.prompt_version !== GLM_PROMPT_VERSION) return null;
  if (row.model_version !== glmModelVersion(env)) return null;
  if (!candidates.some((candidate) => candidate.evidenceChecksum === row.evidence_checksum)) return null;
  return row;
}

export async function findGlmDecisionForSnapshot(
  channelId: string,
  liveSnapshot: QwenEvidenceSnapshot,
): Promise<LatestGlmResultRow | null> {
  const row = await getLatestGlmResultRow(channelId).catch(() => null);
  // GLM rows are keyed by the checksum of the EXACT ordered/truncated fields
  // sent to GLM (see glmEvidenceChecksum) — not Qwen's sorted full-evidence
  // checksum, whose subsets/orderings do not match the GLM prompt.
  return matchGlmResultRow(row, [{
    evidenceChecksum: glmEvidenceChecksum(liveSnapshot),
    promptVersion: GLM_PROMPT_VERSION,
    matrix: {},
  }]);
}

/** Admission-parked GLM jobs carry this payload marker (set at enqueue from
 * the admission tier). The batch worker routes their handoff to VERIFY. */
export const GLM_ADMISSION_HANDOFF_MARKER = 'glmAdmissionHandoff';

/**
 * Durably mark the channel's active GLM job(s) for an admission handoff.
 * Used when admission parks on an EXISTING (possibly cascade-enqueued,
 * unmarked) GLM job: the batch worker checks this marker at handoff time,
 * so marking after enqueue still routes the wake-up to VERIFY — while the
 * classification handoff is preserved (both wake-ups are enqueued).
 */
export async function markGlmAdmissionHandoff(channelId: string): Promise<number> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [`glm-inval:${channelId}`]);
    const res = await client.query(
      `UPDATE jobs
         SET payload = COALESCE(payload,'{}'::jsonb) || '{"glmAdmissionHandoff":true}'::jsonb, updated_at=now()
       WHERE type=$1 AND status IN ('PENDING','PROCESSING') AND payload->>'channelId'=$2`,
      [GLM_CLASSIFY_JOB_TYPE, channelId],
    );
    return res.rowCount || 0;
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [`glm-inval:${channelId}`]).catch(() => undefined);
    client.release();
  }
}

/**
 * Batch-level GLM token ledger: one row per provider call (never copied onto
 * per-channel result rows, which would inflate usage by the batch size).
 * Idempotent on (batch_key) across handoff retries of the same flush.
 */
export async function recordGlmBatchUsage(input: {
  batchKey: string;
  modelVersion: string;
  channelCount: number;
  promptTokens?: number;
  completionTokens?: number;
  latencyMs?: number;
  attempts?: number;
  outcome: string;
}, client?: any): Promise<void> {
  const db = client || (await getDb());
  // Failures propagate: silently dropping a consumed batch's usage record
  // would permanently erase its quota evidence. Callers that must not fail
  // the batch on ledger errors catch and log explicitly.
  await db.query(
    `INSERT INTO glm_batch_calls
       (batch_key, model_version, channel_count, prompt_tokens, completion_tokens, latency_ms, attempts, outcome)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (batch_key) DO NOTHING`,
    [input.batchKey, input.modelVersion, input.channelCount,
     input.promptTokens ?? null, input.completionTokens ?? null,
     input.latencyMs ?? null, input.attempts ?? null, input.outcome],
  );
}

/** Any active (pending/processing) GLM job for the channel, across days. */
export async function glmPendingJobExists(channelId: string): Promise<boolean> {
  const db = await getDb();
  const res = await db.query(
    `SELECT 1 FROM jobs WHERE type=$1 AND status IN ('PENDING','PROCESSING')
       AND payload->>'channelId'=$2 LIMIT 1`,
    [GLM_CLASSIFY_JOB_TYPE, channelId],
  );
  return res.rowCount > 0;
}

export interface GlmEnqueueContext {
  targetCountry?: string;
  source?: string;
  enrichmentStage?: number;
  quotaOrigin?: string;
  /** Bounded evidence snapshot committed with the job (worker preference). */
  snapshot?: QwenEvidenceSnapshot | null;
  /** Bounded original pipeline candidate for handoff reconstruction. */
  candidate?: Record<string, unknown> | null;
  /** Admission-parked job: batch handoff targets VERIFY, not CLASSIFY. */
  admissionHandoff?: boolean;
  /** Optional bounded retry suffix for transient GLM failures after a terminal same-day job. */
  retryAttempt?: number;
}

export function glmMaxPending(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GLM_MAX_PENDING);
  if (!Number.isFinite(parsed) || parsed <= 0) return 500;
  return Math.min(5000, Math.max(50, Math.floor(parsed)));
}

/**
 * Bound a snapshot for durable job-payload storage. Normalize whitespace
 * BEFORE truncating so the stored projection survives formatGlmChannelLine
 * unchanged (raw truncation first would let a whitespace run manufacture a
 * different prompt line — and a different checksum — at lookup time).
 */
export function boundGlmSnapshot(snapshot: QwenEvidenceSnapshot): QwenEvidenceSnapshot {
  return {
    channelName: sanitizeGlmField(String(snapshot.channelName || '')).slice(0, 200),
    description: sanitizeGlmField(String(snapshot.description || '')).slice(0, 1000),
    titles: (snapshot.titles || []).slice(0, 12).map((title) => sanitizeGlmField(String(title)).slice(0, 200)),
    descriptions: (snapshot.descriptions || []).slice(0, 6).map((text) => sanitizeGlmField(String(text)).slice(0, 500)),
    playlists: [],
    languages: snapshot.languages || [],
  };
}

/** Bound the original pipeline candidate for durable handoff reconstruction. */
export function boundGlmCandidate(candidate: Record<string, unknown>): Record<string, unknown> {
  const strArray = (value: unknown, max: number, charMax: number): string[] =>
    (Array.isArray(value) ? value.slice(0, max).map((item) => String(item ?? '').slice(0, charMax)) : []);
  const videos = (Array.isArray(candidate.videos) ? candidate.videos : []).slice(0, 12).map((video: any) => ({
    id: video?.id ? String(video.id) : undefined,
    title: String(video?.title || '').slice(0, 200),
    description: String(video?.description || '').slice(0, 1000),
    published_at: video?.published_at ? String(video.published_at) : undefined,
  }));
  return {
    channelId: String(candidate.channelId || ''),
    channelName: String(candidate.channelName || '').slice(0, 200),
    youtubeUrl: String(candidate.youtubeUrl || '').slice(0, 500),
    description: String(candidate.description || '').slice(0, 2000),
    videoTitles: strArray(candidate.videoTitles, 15, 200),
    videoDescriptions: strArray(candidate.videoDescriptions, 6, 1000),
    // Empty array is truthy and would suppress the pipeline's videoTitles
    // fallback (zero structured videos): preserve undefined for empty.
    videos: videos.length ? videos : undefined,
    channelLinks: strArray(candidate.channelLinks, 20, 500),
    subscriberCount: candidate.subscriberCount ?? undefined,
    channelThumbnailUrl: candidate.channelThumbnailUrl ? String(candidate.channelThumbnailUrl).slice(0, 500) : undefined,
    enrichmentStage: Number(candidate.enrichmentStage || 0),
    locationTag: candidate.locationTag ? String(candidate.locationTag).slice(0, 100) : undefined,
  };
}

/**
 * Durable GLM lane enqueue (idempotent per channel/day, never reopens).
 * Returns an id ONLY for genuinely queued PENDING/PROCESSING work, so the
 * seam never parks a channel on a completed/failed row that created no work.
 * Carries target country/source/stage and a bounded evidence snapshot in the
 * payload: the worker scores exactly what was committed at park time.
 */
export async function enqueueGlmClassification(
  channelId: string,
  reason = 'cascade_abstained',
  context: GlmEnqueueContext = {},
): Promise<string | null> {
  if (!channelId) return null;
  if (await glmPendingJobExists(channelId).catch(() => false)) return null;
  const db = await getDb();
  // Atomic cap: serialize count+enqueue under a session advisory lock so
  // concurrent admissions cannot collectively overshoot GLM_MAX_PENDING.
  const lockClient = await db.connect().catch(() => null);
  try {
    if (lockClient) {
      await lockClient.query(`SELECT pg_advisory_lock(hashtext('glm_classify_pending_cap'))`).catch(() => undefined);
    }
    // All locked-section queries run on the lock client itself: checking out
    // additional pool connections while holding the advisory lock can stall
    // (or deadlock at pool size 1) behind concurrent enqueues.
    const lockedDb = lockClient || db;
    const active = await lockedDb.query(
      `SELECT count(*)::int AS n FROM jobs WHERE type=$1 AND status IN ('PENDING','PROCESSING')`,
      [GLM_CLASSIFY_JOB_TYPE],
    ).catch(() => null);
    if (active && Number(active.rows[0]?.n || 0) >= glmMaxPending()) {
      console.warn(`[GlmLane] pending cap reached; channel ${channelId} falls through to engine`);
      return null;
    }
    const day = new Date().toISOString().slice(0, 10);
    const retrySuffix = context.retryAttempt && Number.isFinite(context.retryAttempt) && context.retryAttempt > 0
      ? `:retry:${Math.min(10, Math.floor(context.retryAttempt))}`
      : '';
    const idempotencyKey = `glm-classify:${channelId}:${day}${retrySuffix}`;
    const existingRes = await lockedDb.query(
      `SELECT id, status FROM jobs WHERE idempotency_key=$1 LIMIT 1`,
      [idempotencyKey],
    ).catch(() => null);
    const existing = existingRes?.rows?.[0] || null;
    if (existing && (existing.status === 'PENDING' || existing.status === 'PROCESSING')) return existing.id;
    if (existing) return null; // terminal row today created no new work: fail open
    const job = await enqueueJob(GLM_CLASSIFY_JOB_TYPE, {
      channelId,
      reason,
      targetCountry: context.targetCountry || '',
      source: context.source || '',
      enrichmentStage: context.enrichmentStage ?? 0,
      quotaOrigin: context.quotaOrigin || '',
      snapshot: context.snapshot ? boundGlmSnapshot(context.snapshot) : null,
      candidate: context.candidate ? boundGlmCandidate(context.candidate) : null,
      ...(context.admissionHandoff ? { glmAdmissionHandoff: true } : {}),
    }, {
      priority: GLM_CLASSIFY_PRIORITY,
      maxAttempts: 2,
      idempotencyKey,
      preventReopen: true,
      clientOverride: lockClient || undefined,
    });
    return job && (job.status === 'PENDING' || job.status === 'PROCESSING') ? job.id : null;
  } finally {
    if (lockClient) {
      await lockClient.query(`SELECT pg_advisory_unlock(hashtext('glm_classify_pending_cap'))`).catch(() => undefined);
      lockClient.release();
    }
  }
}

/**
 * Mark active GLM jobs for a channel invalidated (superseding manual scan).
 * Takes the same per-channel advisory lock the batch worker holds across
 * recheck->record->handoff, making invalidation mutually exclusive with
 * result application.
 */
export async function invalidatePendingGlmJobs(channelId: string): Promise<number> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [`glm-inval:${channelId}`]);
    const res = await client.query(
      `UPDATE jobs
         SET payload = COALESCE(payload,'{}'::jsonb) || '{"glmInvalidated":true}'::jsonb, updated_at=now()
       WHERE type=$1 AND status IN ('PENDING','PROCESSING') AND payload->>'channelId'=$2`,
      [GLM_CLASSIFY_JOB_TYPE, channelId],
    );
    return res.rowCount || 0;
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [`glm-inval:${channelId}`]).catch(() => undefined);
    client.release();
  }
}

export interface GlmHandoffDeps {
  /** Run handoff-internal queries on this client (held advisory-lock client). */
  client?: any;
  loadChannelRow?: (channelId: string) => Promise<any | null>;
  loadTargetCountry?: (channelId: string) => Promise<string>;
  loadSnapshot?: (channelId: string) => Promise<QwenEvidenceSnapshot | null>;
  enqueueAtomic?: typeof enqueueClassificationJobAtomic;
}

/**
 * Forced-classification handoff after a GLM batch verdict (mirrors the Qwen
 * handoff): the reclassification job's seam applies a DIRECT_TRADING GLM row
 * or proceeds to the existing Gemini/Groq engine. Enqueued BEFORE the GLM
 * job completes so a channel is never stranded between lanes.
 */
export interface GlmHandoffOptions extends GlmEnqueueContext {
  /** True when this handoff carries a DIRECT_TRADING GLM verdict (claim-gate bypass marker). */
  directTrading?: boolean;
  /** Admission-parked GLM job: handoff target is a fresh VERIFY job whose
   * resume pass applies DIRECT_TRADING (or falls through to Decision 2),
   * instead of a classification job. Set from the job payload marker. */
  admissionHandoff?: boolean;
  /** GLM job creation time: only COMPLETED successors newer than it count. */
  glmCreatedAtMs?: number;
}

/**
 * Admission-parked GLM handoff: enqueue a fresh VERIFY_CHANNEL_ADMISSION
 * successor (reopen-safe deterministic key) whose resume pass applies a
 * checksum-valid DIRECT_TRADING row or falls through to Decision 2/hold.
 * Never targets classification. Idempotent per GLM job + channel.
 */
async function enqueueGlmAdmissionHandoff(
  channelId: string,
  glmJobId: string | undefined,
  db: any,
  options: GlmHandoffOptions,
): Promise<string> {
  const { enqueueAdmissionVerification, findAdmissionCandidate } = await import('../channelAdmission/store');
  const { candidateFromAdmissionRow } = await import('../channelAdmission/index');
  // Held-lock client threads through every touch (no fresh pool checkout
  // while the per-channel advisory lock is held).
  const row = await findAdmissionCandidate(channelId, db).catch(() => null);
  if (!row) throw new Error(`GLM_HANDOFF_UNAVAILABLE: admission candidate ${channelId} not found`);
  // Rebuild from the DURABLE admission evidence (full snapshot) merged with
  // the retained candidate envelope — never a partial payload that would
  // suppress the worker's row fallback and lose creator evidence fields.
  const durable = candidateFromAdmissionRow(row) as any;
  const retained = options.candidate && typeof options.candidate === 'object' ? options.candidate : null;
  const candidate = {
    ...durable,
    ...(retained?.channelName ? { channelName: retained.channelName } : {}),
    ...(retained?.youtubeUrl ? { youtubeUrl: retained.youtubeUrl } : {}),
    ...(Array.isArray(retained?.videos) && retained.videos.length ? { videos: retained.videos } : {}),
    ...(Array.isArray(retained?.channelLinks) && retained.channelLinks.length ? { channelLinks: retained.channelLinks } : {}),
    enrichmentStage: Math.max(
      Number(options.enrichmentStage ?? 1) || 1,
      Number((row as any)?.evidence_snapshot?.evidenceStage ?? 1) || 1,
      Number((retained as any)?.enrichmentStage ?? 0) || 0,
    ),
  } as unknown as DiscoveredChannelRaw;
  const attempt = Math.max(2, Number((row as any).attempts || 0) + 1);
  const queued: any = await enqueueAdmissionVerification({
    candidate: {
      candidate,
      targetCountry: String(options.targetCountry || (row as any).target_country || ''),
      source: (options.source || (row as any).source || 'automated_query') as DiscoverySource,
      queryRunId: (row as any).query_run_id || undefined,
      queryId: (row as any).query_id || undefined,
      discoveryJobId: (row as any).job_id || undefined,
      pageNumber: (row as any).page_number || undefined,
      resultRank: (row as any).result_rank || undefined,
    },
    attempt,
    retryKind: 'provider',
    // Stable per-GLM-job key (no date): retries of THIS handoff converge on
    // one successor; a completed successor is treated as already-queued
    // below instead of reopening (preventCompletedReopen semantics).
    idempotencyKey: `admission:${channelId}:glm-handoff:${glmJobId || 'manual'}`,
    // Completed-reopen protection for this stable key (attempt is always
    // >=2, so the attempt-1 default in the store does not apply): a stale
    // GLM retry after the successor COMPLETED must not resurrect it to
    // PENDING. FAILED successors remain retryable via the same key.
    preventCompletedReopen: true,
    clientOverride: db,
  }).catch((error: any) => { throw new Error(`GLM_HANDOFF_UNAVAILABLE: admission successor enqueue failed: ${error instanceof Error ? error.message : String(error)}`); });
  if (!queued || (queued.status !== 'PENDING' && queued.status !== 'PROCESSING' && queued.status !== 'COMPLETED')) {
    throw new Error('GLM_HANDOFF_UNAVAILABLE: admission successor not durable');
  }
  return String(queued.id);
}

export async function enqueueGlmHandoff(
  channelId: string,
  glmJobId?: string,
  deps: GlmHandoffDeps = {},
  options: GlmHandoffOptions = {},
): Promise<string | null> {
  if (!channelId) return null;
  const db = deps.client || (await getDb());
  if (options.admissionHandoff) {
    return enqueueGlmAdmissionHandoff(channelId, glmJobId, db, options);
  }
  const loadChannelRow = deps.loadChannelRow ?? (async (id: string) => {
    const res = await db.query(
      `SELECT channel_id, channel_name, youtube_url, country, country_status,
              discovery_source, quota_origin, subscriber_count, channel_thumbnail_url
       FROM channels WHERE channel_id=$1`,
      [id],
    );
    return res.rowCount ? res.rows[0] : null;
  });
  const loadTargetCountry = deps.loadTargetCountry ?? (async (id: string) => {
    const sighting = await db.query(
      `SELECT metadata->>'targetCountry' AS target_country
       FROM channel_sightings
       WHERE channel_id=$1 AND metadata->>'targetCountry' IS NOT NULL
       ORDER BY observed_at DESC LIMIT 1`,
      [id],
    );
    return String(sighting.rows[0]?.target_country || '').trim();
  });
  const loadSnapshot = deps.loadSnapshot ?? loadQwenEvidence;
  const enqueueAtomic = deps.enqueueAtomic ?? enqueueClassificationJobAtomic;
  const row = await loadChannelRow(channelId);
  if (!row) throw new Error(`GLM_HANDOFF_UNAVAILABLE: channel ${channelId} not found`);
  // Payload-carried provenance first (probe channels may have no sighting);
  // sighting lookup remains the fallback for legacy payloads.
  const targetCountry = String(options.targetCountry || await loadTargetCountry(channelId) || '').trim();
  if (!targetCountry) throw new Error(`GLM_HANDOFF_UNAVAILABLE: no recorded target country for ${channelId}`);
  const snapshot = options.snapshot ?? await loadSnapshot(channelId).catch((error) => {
    throw new Error(`GLM_HANDOFF_UNAVAILABLE: evidence snapshot load failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  // Prefer the original candidate committed with the GLM job (links,
  // playlists context, video identities, provenance) over reconstructing a
  // reduced candidate from the evidence store.
  const retained = options.candidate && typeof options.candidate === 'object' ? options.candidate : null;
  const candidate = {
    channelId: String(row.channel_id),
    channelName: String(row.channel_name || retained?.channelName || ''),
    youtubeUrl: String(row.youtube_url || retained?.youtubeUrl || ''),
    description: String(retained?.description ?? snapshot?.description ?? ''),
    videoTitles: (Array.isArray(retained?.videoTitles) && retained.videoTitles.length ? retained.videoTitles : snapshot?.titles || []) as string[],
    videoDescriptions: (Array.isArray(retained?.videoDescriptions) && retained.videoDescriptions.length ? retained.videoDescriptions : snapshot?.descriptions || []) as string[],
    videos: Array.isArray(retained?.videos) && retained.videos.length ? retained.videos : undefined,
    channelLinks: Array.isArray(retained?.channelLinks) ? retained.channelLinks as string[] : [],
    subscriberCount: (retained?.subscriberCount as number | undefined) ?? row.subscriber_count ?? undefined,
    channelThumbnailUrl: (retained?.channelThumbnailUrl as string | undefined) || row.channel_thumbnail_url || undefined,
    enrichmentStage: options.enrichmentStage ?? 1,
  } as unknown as DiscoveredChannelRaw;
  const builtPayload = buildClassificationJobPayload({
    candidate,
    targetCountry,
    source: (options.source || row.discovery_source || 'glm-lane') as DiscoverySource,
    queryScopeKey: `glm:${channelId}`,
    discoveryJobId: `glm-handoff:${channelId}`,
    quotaOrigin: (options.quotaOrigin || row.quota_origin) === 'PROBE' ? 'PROBE' : 'NORMAL',
    forceExtraction: false,
    forceClassification: true,
  });
  const snapshotChecksum = snapshot ? glmEvidenceChecksum(snapshot) : '';
  const candidateSnapshot = snapshotFromRawInput({
    channel_name: candidate.channelName,
    description: candidate.description || '',
    videos: candidate.videos || candidate.videoTitles.map((title, index) => ({
      title,
      description: candidate.videoDescriptions?.[index],
    })),
    video_titles: candidate.videoTitles,
    video_descriptions: candidate.videoDescriptions || [],
    external_links: candidate.channelLinks || [],
  });
  const candidateChecksum = glmEvidenceChecksum(candidateSnapshot);
  const directVerified = Boolean(
    options.directTrading === true
    && snapshot
    && snapshotChecksum
    && candidateChecksum === snapshotChecksum,
  );
  const payload = directVerified
    ? {
      ...builtPayload,
      glmCascadeDirect: true,
      glmDirectVerified: true,
      glmDirectChecksum: snapshotChecksum,
    }
    : builtPayload;
  const day = new Date().toISOString().slice(0, 10);
  const baseKey = `glm-handoff-classify:${channelId}:${day}:${glmJobId || 'manual'}`;
  const handoffPriority = classificationHandoffPriority(payload);
  let queued = await enqueueAtomic(channelId, payload, {
    priority: handoffPriority,
    maxAttempts: 4,
    idempotencyKey: baseKey,
    preventReopen: true,
  });
  if (!queued) {
    // Atomic admission returned null: a classification job already exists.
    // Durable only if PENDING (or a COMPLETED handoff created by THIS GLM
    // job's earlier attempt). A still-PROCESSING predecessor will complete
    // without consuming the verdict -> short retry. An older COMPLETED job
    // from an unrelated earlier run proves nothing -> unavailable.
    const active = await db.query(
      `SELECT status FROM jobs
         WHERE type IN ('CLASSIFY_DISCOVERED_CHANNEL','PROCESS_DISCOVERED_CHANNEL')
           AND payload->>'channelId'=$1 AND status IN ('PENDING','PROCESSING')
         ORDER BY created_at DESC LIMIT 1`,
      [channelId],
    ).catch(() => null);
    const activeStatus = String(active?.rows?.[0]?.status || '').toUpperCase();
    if (activeStatus === 'PROCESSING') {
      throw new Error('GLM_HANDOFF_PREDECESSOR_PROCESSING: classification predecessor still running');
    }
    if (activeStatus === 'PENDING') return 'already-queued';
    const completed = await db.query(
      `SELECT created_at FROM jobs
         WHERE type IN ('CLASSIFY_DISCOVERED_CHANNEL','PROCESS_DISCOVERED_CHANNEL')
           AND payload->>'channelId'=$1 AND status='COMPLETED'
         ORDER BY created_at DESC LIMIT 1`,
      [channelId],
    ).catch(() => null);
    const completedAt = completed?.rows?.[0]?.created_at ? Date.parse(completed.rows[0].created_at) : NaN;
    if (Number.isFinite(completedAt) && options.glmCreatedAtMs != null && completedAt >= options.glmCreatedAtMs) {
      return 'already-queued';
    }
    throw new Error('GLM_HANDOFF_UNAVAILABLE: no durable classification successor');
  }
  if (queued.status === 'FAILED') {
    queued = await enqueueAtomic(channelId, payload, {
      priority: handoffPriority,
      maxAttempts: 4,
      idempotencyKey: `${baseKey}:retry-${Date.now()}`,
      preventReopen: true,
    });
    if (!queued) return 'already-queued';
  }
  if (queued.status === 'COMPLETED') return 'already-queued';
  return queued.id;
}

export interface GlmBatchDeps {
  claimJobs?: (workerId: string, limit: number) => Promise<DurableJob[]>;
  loadEvidence?: typeof loadQwenEvidence;
  callGlm?: typeof callGlmBatch;
  record?: (record: GlmResultRecord, client?: any) => Promise<unknown>;
  getLatestRow?: (channelId: string, client?: any) => Promise<LatestGlmResultRow | null>;
  freshInvalidatedIds?: (jobIds: string[], client?: any) => Promise<Set<string>>;
  /** Advisory-lock acquisition for the invalidation critical section; null = proceed unlocked (test injection). */
  acquireChannelLock?: (channelId: string) => Promise<null | { client: any; release: () => Promise<void> }>;
  handoff?: (channelId: string, glmJobId?: string, options?: GlmHandoffOptions, lockClient?: any) => Promise<string | null>;
  /** Admission-successor enqueue seam (defaults to the durable store-backed enqueue). */
  enqueueAdmissionHandoff?: (channelId: string, glmJobId: string | undefined, db: any, options: GlmHandoffOptions) => Promise<string>;
  /** Active VERIFY job check seam (defaults to store.hasActiveAdmissionJob). */
  hasActiveAdmissionJob?: (channelId: string, client?: any) => Promise<boolean>;
  heartbeat?: (jobId: string, workerId: string) => Promise<void>;
  complete?: (jobId: string) => Promise<void>;
  reschedule?: (jobId: string, whenIso: string, reason: string, payload?: any) => Promise<unknown>;
  fail?: (jobId: string, error: unknown) => Promise<unknown>;
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
}

export interface GlmBatchSummary {
  claimed: number;
  directTrading: number;
  fallthrough: number;
  failedAttempts: number;
  oldestWaitMs: number;
  wallMs: number;
  glmLatencyMs: number;
}

async function defaultClaimGlmJobs(workerId: string, limit: number): Promise<DurableJob[]> {
  const jobs: DurableJob[] = [];
  for (let i = 0; i < limit; i += 1) {
    const job = await claimNextJob(workerId, [GLM_CLASSIFY_JOB_TYPE]);
    if (!job) break;
    jobs.push(job);
  }
  return jobs;
}

/**
 * Process one claimed GLM batch. Every channel ends with a recorded row and
 * a handoff enqueue before its GLM job completes: T verdicts apply at the
 * seam, everything else (N/U/missing/exhausted retries/no key) fails open
 * to the existing Gemini/Groq engine in the handoff job.
 */
export async function processGlmBatchJobs(deps: GlmBatchDeps = {}): Promise<GlmBatchSummary> {
  const env = deps.env || process.env;
  const nowMs = deps.nowMs || Date.now;
  const startedAt = nowMs();
  const workerId = `glm-lane-${process.pid}`;
  const claimJobs = deps.claimJobs || defaultClaimGlmJobs;
  const loadEvidence = deps.loadEvidence || loadQwenEvidence;
  const callGlm = deps.callGlm || callGlmBatch;
  const record = deps.record || recordGlmResult;
  const getLatestRow = deps.getLatestRow || getLatestGlmResultRow;
  const acquireChannelLock = deps.acquireChannelLock || (deps.record
    ? async () => null
    : async (channelId: string) => {
        const db = await getDb();
        const client = await db.connect();
        try {
          await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [`glm-inval:${channelId}`]);
        } catch (error) {
          client.release();
          throw error;
        }
        let released = false;
        return {
          client,
          release: async () => {
            if (released) return;
            released = true;
            await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [`glm-inval:${channelId}`]).catch(() => undefined);
            client.release();
          },
        };
      });
  const freshInvalidatedIds = deps.freshInvalidatedIds || (deps.record
    ? async (): Promise<Set<string>> => new Set()
    : async (jobIds: string[], client?: any): Promise<Set<string>> => {
    if (!jobIds.length) return new Set();
    const db = client || (await getDb());
    const res = await db.query(
      `SELECT id, payload FROM jobs WHERE id = ANY($1::uuid[])`,
      [jobIds],
    );
    return new Set(res.rows
      .filter((row: any) => row.payload?.glmInvalidated === true)
      .map((row: any) => String(row.id)));
      });
  const handoff = deps.handoff || (async (channelId: string, glmJobId?: string, options?: GlmHandoffOptions, lockClient?: any) => {
    if (!lockClient) return enqueueGlmHandoff(channelId, glmJobId, {}, options);
    // Inside the invalidation critical section: every DB touch runs on the
    // lock client (session advisory lock; the atomic enqueue's own
    // transaction commits independently and leaves the session lock held).
    return enqueueGlmHandoff(channelId, glmJobId, {
      client: lockClient,
      // No pool checkout for snapshot reload while holding the lock: NO_EVIDENCE
      // jobs hand off with row-only candidate fields (engine fall-through).
      loadSnapshot: async () => null,
      loadChannelRow: async (id: string) => {
        const res = await lockClient.query(
          `SELECT channel_id, channel_name, youtube_url, country, country_status, discovery_source, quota_origin, subscriber_count, channel_thumbnail_url FROM channels WHERE channel_id=$1`,
          [id],
        );
        return res.rowCount ? res.rows[0] : null;
      },
      loadTargetCountry: async (id: string) => {
        const res = await lockClient.query(
          `SELECT metadata->>'targetCountry' AS target_country FROM channel_sightings WHERE channel_id=$1 AND metadata->>'targetCountry' IS NOT NULL ORDER BY observed_at DESC LIMIT 1`,
          [id],
        );
        return String(res.rows[0]?.target_country || '').trim();
      },
      enqueueAtomic: (cid: string, payload: any, opts: any) =>
        enqueueClassificationJobAtomic(cid, payload, opts, { client: lockClient }),
    }, options);
  });
  const complete = deps.complete || completeJob;
  const reschedule = deps.reschedule || ((jobId: string, whenIso: string, reason: string, payload?: any) =>
    rescheduleJob(jobId, whenIso, reason, { workerId }, payload));
  /**
   * Merge retry counters into the DURABLE payload row and return the
   * payload argument for reschedule (undefined = leave payload untouched;
   * null would REPLACE it with JSONB null — rescheduleJob only treats
   * undefined as "keep"). rescheduleJob with a payload REPLACES the row
   * payload, so spreading the claimed snapshot would erase a
   * glmAdmissionHandoff marker merged after claim; merging via UPDATE
   * preserves it on every failure path. The injected-seam path (tests,
   * no lock client) keeps the spread.
   */
  const durableRetryPayload = async (job: DurableJob, patch: Record<string, number>, client: any): Promise<any> => {
    const mergeClient = client?.query ? client : (deps.reschedule ? null : await getDb().catch(() => null));
    if (mergeClient?.query) {
      await mergeClient.query(
        `UPDATE jobs SET payload = COALESCE(payload,'{}'::jsonb) || $2::jsonb, updated_at=now() WHERE id=$1`,
        [job.id, JSON.stringify(patch)],
      ).catch(() => undefined);
      return undefined;
    }
    return { ...((job.payload as any) || {}), ...patch };
  };

  const jobs = await claimJobs(workerId, glmBatchSize(env));
  if (!jobs.length) {
    return { claimed: 0, directTrading: 0, fallthrough: 0, failedAttempts: 0, oldestWaitMs: 0, wallMs: nowMs() - startedAt, glmLatencyMs: 0 };
  }
  const oldestWaitMs = Math.max(
    0,
    ...jobs.map((job) => startedAt - Date.parse(job.created_at)).filter((value) => Number.isFinite(value)),
  );

  // Renew claimed-job leases for the whole batch (provider retries + writes
  // can exceed the stale-lock window); cleared in the finally below so a
  // slow batch is never reclaimed and run twice.
  const heartbeat = deps.heartbeat || heartbeatJob;
  const heartbeatTimer = setInterval(() => {
    for (const job of jobs) void heartbeat(job.id, workerId).catch(() => undefined);
  }, 60_000);
  heartbeatTimer.unref?.();

  try {
  const snapshots: Array<QwenEvidenceSnapshot | null> = [];
  for (const job of jobs) {
    const channelId = String((job.payload as any)?.channelId || '');
    if (!channelId) {
      snapshots.push(null);
      continue;
    }
    // Prefer the snapshot committed with the durable job at park time; the
    // evidence store is the fallback for legacy payloads.
    const committed = (job.payload as any)?.snapshot;
    if (committed && typeof committed === 'object' && Array.isArray(committed.titles)) {
      snapshots.push(committed as QwenEvidenceSnapshot);
      continue;
    }
    snapshots.push(await loadEvidence(channelId).catch(() => null));
  }

  const invalidated = jobs.map((job) => Boolean((job.payload as any)?.glmInvalidated));
  const present = snapshots
    .map((snapshot, index) => ({ snapshot, index }))
    .filter((entry) => entry.snapshot && !invalidated[entry.index]);
  // Disabling the cascade flag stops NEW GLM calls even if a key remains:
  // queued jobs drain fail-open to the engine without spending provider calls.
  const missingKey = !glmApiKey(env);
  const cascadeDisabled = !glmEnabled(env);
  let verdicts = new Map<number, GlmVerdict>();
  let callLatencyMs = 0;
  let failedAttempts = 0;
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let callError: string | null = null;
  let callAttempts = 0;
  if (!missingKey && !cascadeDisabled && present.length) {
    const result = await callGlm(present.map((entry) => entry.snapshot as QwenEvidenceSnapshot), { env })
      .catch((error): GlmBatchCallResult => ({
        ok: false,
        verdicts: new Map<number, GlmVerdict>(),
        attempts: 0,
        failures: [],
        latencyMs: 0,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      }));
    callLatencyMs = result.latencyMs;
    callAttempts = result.attempts;
    failedAttempts = result.failures.length;
    promptTokens = result.promptTokens;
    completionTokens = result.completionTokens;
    if (result.ok) {
      for (const [localIndex, verdict] of result.verdicts) {
        const global = present[localIndex];
        if (global) verdicts.set(global.index, verdict);
      }
    } else {
      callError = result.error || 'GLM_CALL_FAILED';
    }
  } else if (cascadeDisabled) {
    callError = 'GLM_CASCADE_DISABLED';
  } else if (missingKey) {
    callError = 'GLM_API_KEY_MISSING';
  }

  let directTrading = 0;
  let fallthrough = 0;
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    const channelId = String((job.payload as any)?.channelId || '');
    if (!channelId || invalidated[i]) {
      // Invalidated by a superseding manual scan (or malformed): the fresher
      // operator verdict already exists — complete silently, no GLM record,
      // no handoff that could re-apply older evidence.
      await complete(job.id).catch(() => undefined);
      continue;
    }
    // Mutual exclusion with manual-scan invalidation: hold the per-channel
    // advisory lock across recheck -> record -> handoff. Invalidation takes
    // the same lock before writing glmInvalidated, so a rescan either lands
    // before the recheck (job skipped) or after the handoff (its pipeline
    // run is simply the newer classification). Recheck failures fail CLOSED:
    // no record/handoff is written on an unverified invalidation state.
    let releaseLock: (() => Promise<void>) | null = null;
    let lockClient: any = null;
    try {
      const acquired = await acquireChannelLock(channelId);
      releaseLock = acquired?.release || null;
      lockClient = acquired?.client || null;
      const freshInvalidated = await freshInvalidatedIds([job.id], lockClient || undefined);
      if (freshInvalidated.has(job.id)) {
        await complete(job.id).catch(() => undefined);
        continue;
      }
    const snapshot = snapshots[i];
    const route = routeGlmVerdict(verdicts.get(i));
    const failureReason = snapshot ? callError : 'NO_EVIDENCE';
    try {
      await record({
        channelId,
        jobId: job.id,
        evidenceChecksum: snapshot ? glmEvidenceChecksum(snapshot) : 'none',
        modelVersion: glmModelVersion(env),
        promptVersion: GLM_PROMPT_VERSION,
        status: route.status,
        routeAction: route.routeAction,
        failureReason: route.routeAction === 'FALLTHROUGH' ? (failureReason || route.reasons[0]) : null,
        sufficiencyTier: snapshot ? assessQwenSufficiency(snapshot).tier : 'sparse',
        languageGroup: snapshot ? languageGroupOf(snapshot.languages) : 'unknown',
        latencyMs: callLatencyMs || undefined,
        // Request-wide token totals are logged once per batch (flush line),
        // never copied onto every channel row (would multiply usage by 50).
        promptTokens: undefined,
        completionTokens: undefined,
        attempts: callAttempts || undefined,
      }, lockClient || undefined);
    } catch (error) {
      console.warn(`[GlmLane] record failed for ${channelId}:`, error instanceof Error ? error.message : String(error));
      await reschedule(job.id, new Date(nowMs() + 300_000).toISOString(), 'GLM_RECORD_FAILED').catch(() => undefined);
      continue;
    }
    // Marker/counts follow the PERSISTED row: on a handoff-failure retry the
    // original DIRECT row survives ON CONFLICT DO NOTHING even if this
    // attempt re-derives a different verdict for the same checksum.
    // Fail closed like the marker re-read when running under the held
    // lock (production): a swallowed read failure could hand off a
    // persisted DIRECT_TRADING checksum as fallthrough on retry. Without
    // a lock client (injected test seams) keep the legacy tolerant read.
    let persisted: LatestGlmResultRow | null = null;
    try {
      persisted = lockClient
        ? await getLatestRow(channelId, lockClient)
        : await getLatestRow(channelId, undefined).catch(() => null);
    } catch (readError) {
      // Bounded fail-closed: a persistent read failure must not loop the
      // provider batch every 300s forever. Count recheck reschedules in
      // the payload; after the cap, fail terminally.
      const recheckRetries = Math.floor(Number((job.payload as any)?.glmRecheckRetries || 0)) || 0;
      const MAX_RECHECK_RESCHEDULES = 6;
      if (recheckRetries >= MAX_RECHECK_RESCHEDULES) {
        console.warn(`[GlmLane] persisted-row recheck budget exhausted for ${channelId}; failing terminally`);
        await (deps.fail || failJob)(job.id, `GLM_PERSISTED_READ_FAILED: retry budget exhausted (${readError instanceof Error ? readError.message.slice(0, 200) : String(readError)})`).catch(() => undefined);
      } else {
        console.warn(`[GlmLane] persisted-row recheck failed for ${channelId}; rescheduling (${recheckRetries + 1}/${MAX_RECHECK_RESCHEDULES}):`, readError instanceof Error ? readError.message : String(readError));
        await reschedule(job.id, new Date(nowMs() + 300_000).toISOString(), 'GLM_INVALIDATION_RECHECK_FAILED',
          await durableRetryPayload(job, { glmRecheckRetries: recheckRetries + 1 }, lockClient)).catch(() => undefined);
      }
      continue;
    }
    const currentChecksum = snapshot ? glmEvidenceChecksum(snapshot) : 'none';
    const persistedDirect = persisted?.route_action === 'DIRECT_TRADING'
      && persisted.evidence_checksum === currentChecksum;
    const effectiveDirect = route.routeAction === 'DIRECT_TRADING' || persistedDirect;
    // Re-read the durable marker under the lock: markGlmAdmissionHandoff may
    // have set it after this job was claimed (stale in-memory payload).
    let admissionParked = (job.payload as any)?.glmAdmissionHandoff === true;
    if (!admissionParked && lockClient) {
      // Fail closed into the existing reschedule path (outer catch): a
      // failed re-read must never silently drop the VERIFY wake-up.
      const fresh = await lockClient.query(
        `SELECT COALESCE(payload->>'glmAdmissionHandoff','false')='true' AS marked FROM jobs WHERE id=$1 LIMIT 1`,
        [job.id],
      );
      admissionParked = fresh.rows?.[0]?.marked === true;
    }
    try {
      // Primary handoff is ALWAYS the classification wake-up (admissionHandoff
      // false): admission-parked jobs get their VERIFY successor from the
      // explicit second call below — dual wake-up, classification preserved.
      try {
        await handoff(channelId, job.id, {
          targetCountry: String((job.payload as any)?.targetCountry || ''),
          source: String((job.payload as any)?.source || ''),
          enrichmentStage: Number((job.payload as any)?.enrichmentStage ?? 1),
          quotaOrigin: String((job.payload as any)?.quotaOrigin || ''),
          snapshot: snapshot || undefined,
          candidate: (job.payload as any)?.candidate || undefined,
          directTrading: effectiveDirect,
          admissionHandoff: false,
          glmCreatedAtMs: Date.parse(job.created_at),
        }, lockClient || undefined);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Admission-parked NEW discoveries are not inserted into `channels`
        // until admission succeeds, so the classification handoff's channel
        // lookup legitimately finds no row. That must never gate the VERIFY
        // successor below (rebuilt from the durable admission candidate):
        // skip classification for this pass — a DIRECT admission inserts the
        // channel and normal downstream classification follows. Every other
        // classification-handoff error still fails into the reschedule path.
        if (!(admissionParked && /GLM_HANDOFF_UNAVAILABLE: channel .* not found/.test(message))) throw error;
        console.warn(`[GlmLane] classification handoff skipped for admission-parked ${channelId} (channel row not created yet); VERIFY successor still enqueued`);
      }
      // Dual wake-up for admission-parked jobs: the classification handoff
      // above preserves existing downstream behavior, and this VERIFY
      // successor applies the verdict at admission. Both are idempotent;
      // the admission resume-check is checksum-bound, so a stale or
      // duplicate wake-up cannot misapply evidence.
      if (admissionParked) {
        const handoffDb = lockClient || (deps.enqueueAdmissionHandoff ? undefined : await getDb());
        let skipDuplicateFallthrough = false;
        if (!effectiveDirect && (deps.hasActiveAdmissionJob || handoffDb)) {
          try {
            const checkActive = deps.hasActiveAdmissionJob
              ?? (async (id: string, client?: any) => (await import('../channelAdmission/store')).hasActiveAdmissionJob(id, client));
            skipDuplicateFallthrough = await checkActive(channelId, handoffDb);
          } catch (checkError) {
            // Fail safe: never drop a VERIFY wake-up if checking for an existing active job fails.
            console.warn(`[GlmLane] active VERIFY check failed for ${channelId}; proceeding with wake-up:`, checkError instanceof Error ? checkError.message : String(checkError));
          }
        }
        if (skipDuplicateFallthrough) {
          console.log(`[GlmLane] skipping redundant FALLTHROUGH VERIFY wake-up for ${channelId}; active VERIFY job already scheduled`);
        } else {
          // No swallow: a failed VERIFY successor must reach the reschedule
          // path below, never fall through to complete() and lose the wake-up.
          await (deps.enqueueAdmissionHandoff || enqueueGlmAdmissionHandoff)(channelId, job.id, handoffDb, {
            targetCountry: String((job.payload as any)?.targetCountry || ''),
            source: String((job.payload as any)?.source || ''),
            enrichmentStage: Number((job.payload as any)?.enrichmentStage ?? 1),
            quotaOrigin: String((job.payload as any)?.quotaOrigin || ''),
            snapshot: snapshot || undefined,
            candidate: (job.payload as any)?.candidate || undefined,
            directTrading: effectiveDirect,
            admissionHandoff: true,
            glmCreatedAtMs: Date.parse(job.created_at),
          });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[GlmLane] handoff unavailable for ${channelId}:`, message);
      // Bounded reschedule budget: rescheduleJob refunds the claim attempt,
      // so without a durable counter a permanent handoff error (missing
      // admission candidate, non-durable successor) would re-claim and
      // re-call the provider hourly forever. Count reschedules in the job
      // payload; after the cap, fail the job terminally (bounded retry
      // machinery owns the corpse; the admission candidate's own
      // provider-deferred successor still wakes it independently).
      // Predecessor-still-processing waits are transient coordination, not
      // failures: they retry soon WITHOUT consuming the failure budget.
      const predecessorWaiting = message.includes('GLM_HANDOFF_PREDECESSOR_PROCESSING');
      const handoffRetries = Math.floor(Number((job.payload as any)?.glmHandoffRetries || 0)) || 0;
      const MAX_HANDOFF_RESCHEDULES = 6;
      if (!predecessorWaiting && handoffRetries >= MAX_HANDOFF_RESCHEDULES) {
        console.warn(`[GlmLane] handoff retry budget exhausted for ${channelId} after ${handoffRetries} reschedules; failing terminally`);
        await (deps.fail || failJob)(job.id, `GLM_HANDOFF_UNAVAILABLE: retry budget exhausted (${message.slice(0, 200)})`).catch(() => undefined);
        continue;
      }
      const delayMs = predecessorWaiting ? 120_000 : 3_600_000;
      // Merge (never replace) the payload patch onto the DURABLE row's
      // current payload: spreading the stale claimed snapshot would erase
      // a glmAdmissionHandoff marker set after claim.
      const patch = predecessorWaiting
        ? {}
        : { glmHandoffRetries: handoffRetries + 1 };
      await reschedule(job.id, new Date(nowMs() + delayMs).toISOString(), 'GLM_HANDOFF_UNAVAILABLE',
        await durableRetryPayload(job, patch, lockClient)).catch(() => undefined);
      continue;
    }
    if (effectiveDirect) directTrading += 1;
    else fallthrough += 1;
    await complete(job.id).catch(() => undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[GlmLane] invalidation recheck/lock failed for ${channelId}; failing closed:`, message);
      // Bounded like the persisted-read path: refunded reschedules must
      // never loop the provider batch forever on a permanent failure.
      const recheckRetries = Math.floor(Number((job.payload as any)?.glmRecheckRetries || 0)) || 0;
      if (recheckRetries >= 6) {
        await (deps.fail || failJob)(job.id, `GLM_INVALIDATION_RECHECK_FAILED: retry budget exhausted (${message.slice(0, 200)})`).catch(() => undefined);
      } else {
        await reschedule(job.id, new Date(nowMs() + 300_000).toISOString(), 'GLM_INVALIDATION_RECHECK_FAILED',
          await durableRetryPayload(job, { glmRecheckRetries: recheckRetries + 1 }, lockClient)).catch(() => undefined);
      }
      continue;
    } finally {
      if (releaseLock) await releaseLock().catch(() => undefined);
    }
  }

  // Batch-level token ledger (once per flush; never 50× per-channel rows).
  // Keyed by sorted claimed job ids PLUS a unique provider-call id: a retry
  // that re-calls the provider for the same jobs is a DISTINCT call and
  // gets its own row, while re-recording the same invocation dedupes.
  // channelCount reflects the submitted batch (present snapshots only).
  if (callAttempts > 0 || promptTokens != null || completionTokens != null) {
    await recordGlmBatchUsage({
      batchKey: `${jobs.map((job) => String(job.id)).sort().join(',')}#${randomUUID()}`,
      modelVersion: glmModelVersion(env),
      channelCount: present.length,
      promptTokens,
      completionTokens,
      latencyMs: callLatencyMs || undefined,
      attempts: callAttempts || undefined,
      outcome: callError ? 'ERROR' : 'SUCCESS',
    }).catch((error: any) => {
      console.error('[GlmLane] batch usage ledger write failed (call consumed, evidence at risk):', error instanceof Error ? error.message : String(error));
    });
  }

  const summary: GlmBatchSummary = {
    claimed: jobs.length,
    directTrading,
    fallthrough,
    failedAttempts,
    oldestWaitMs,
    wallMs: nowMs() - startedAt,
    glmLatencyMs: callLatencyMs,
  };
  console.log(
    `[GlmLane] batch flushed claimed=${summary.claimed} directTrading=${summary.directTrading} fallthrough=${summary.fallthrough} ` +
    `failedAttempts=${summary.failedAttempts} attempts=${callAttempts} oldestWaitMs=${summary.oldestWaitMs} glmLatencyMs=${summary.glmLatencyMs} wallMs=${summary.wallMs} ` +
    `promptTokens=${promptTokens ?? ''} completionTokens=${completionTokens ?? ''}` +
    `${callError ? ` callError=${callError}` : ''}`,
  );
  return summary;
  } finally {
    clearInterval(heartbeatTimer);
  }
}

let glmLaneStopped = false;

export function stopGlmLane(): void {
  glmLaneStopped = true;
}

async function glmPendingStats(): Promise<{ count: number; oldestCreatedAtMs: number | null }> {
  const db = await getDb();
  // Claimable rows only (run_after<=now, like the claim query), aged by the
  // durable enqueue clock — deferred retries must not flush undersized batches.
  const res = await db.query(
    `SELECT count(*)::int AS n, min(COALESCE(first_enqueued_at, created_at)) AS oldest FROM jobs
     WHERE type=$1 AND status='PENDING' AND run_after<=now()`,
    [GLM_CLASSIFY_JOB_TYPE],
  );
  const oldest = res.rows[0]?.oldest ? Date.parse(res.rows[0].oldest) : null;
  return { count: Number(res.rows[0]?.n || 0), oldestCreatedAtMs: Number.isFinite(oldest) ? oldest : null };
}

/**
 * Async GLM lane sweeper. Always started: with GLM_CASCADE_ENABLED=true it
 * accepts the normal flush cadence; with the flag off it DRAINS already
 * queued jobs (processing them fail-open to the engine when no key is
 * configured) so disabling the lane can never strand parked channels.
 * The seam enqueues new work only when the lane is operational.
 * Flushes at GLM_BATCH_SIZE queued or GLM_FLUSH_MAX_WAIT_MS oldest-wait.
 */
export function startGlmLane(): boolean {
  if (glmLaneStopped) glmLaneStopped = false;
  const enabledAtStart = glmEnabled();
  console.log(enabledAtStart
    ? '[GlmLane] cascade lane enabled (durable async batches; discovery never blocked)'
    : '[GlmLane] cascade disabled; sweeper drains already-queued GLM jobs fail-open only');
  const tick = async (): Promise<void> => {
    if (glmLaneStopped) return;
    try {
      const stats = await glmPendingStats().catch(() => ({ count: 0, oldestCreatedAtMs: null }));
      if (stats.count > 0) {
        const oldestWaitMs = stats.oldestCreatedAtMs != null ? Date.now() - stats.oldestCreatedAtMs : 0;
        if (stats.count >= glmBatchSize() || oldestWaitMs >= glmFlushMaxWaitMs()) {
          await processGlmBatchJobs();
        }
      }
    } catch (error) {
      console.warn('[GlmLane] tick failed:', error instanceof Error ? error.message : String(error));
    }
    if (!glmLaneStopped) setTimeout(() => { void tick(); }, glmSweepIntervalMs()).unref?.();
  };
  void tick();
  return true;
}
