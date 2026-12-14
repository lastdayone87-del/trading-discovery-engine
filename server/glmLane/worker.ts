import { getDb } from '../db';
import {
  claimNextJob,
  completeJob,
  enqueueClassificationJobAtomic,
  enqueueJob,
  getJobByIdempotencyKey,
  rescheduleJob,
  type DurableJob,
} from '../dbCore';
import { buildClassificationJobPayload } from '../classificationDecoupling';
import type { DiscoverySource } from '../../src/types';
import type { DiscoveredChannelRaw } from '../youtube';
import {
  assessQwenSufficiency,
  languageGroupOf,
  qwenEvidenceChecksum,
  type QwenEvidenceSnapshot,
} from '../qwenLane/policy';
import {
  buildDirectLookupCandidates,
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
  glmFlushMaxWaitMs,
  glmSweepIntervalMs,
  routeGlmVerdict,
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

export async function recordGlmResult(record: GlmResultRecord): Promise<string | null> {
  const db = await getDb();
  const inserted = await db.query(
    `INSERT INTO glm_classification_results
       (channel_id, job_id, evidence_checksum, model_version, prompt_version, status,
        route_action, failure_reason, sufficiency_tier, language_group,
        latency_ms, prompt_tokens, completion_tokens, attempts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [
      record.channelId, record.jobId || null, record.evidenceChecksum, record.modelVersion,
      record.promptVersion, record.status, record.routeAction, record.failureReason || null,
      record.sufficiencyTier, record.languageGroup, record.latencyMs ?? null,
      record.promptTokens ?? null, record.completionTokens ?? null, record.attempts ?? null,
    ],
  );
  return inserted.rows[0]?.id || null;
}

export async function getLatestGlmResultRow(channelId: string): Promise<LatestGlmResultRow | null> {
  const db = await getDb();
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
  const candidates = buildDirectLookupCandidates(liveSnapshot);
  // GLM rows store language-stripped checksums: snapshot languages differ by
  // source (DB evidence vs handoff candidate) and must not invalidate a
  // verdict recorded against identical content.
  const stripped: QwenEvidenceSnapshot = { ...liveSnapshot, languages: [] };
  const l0: QwenEvidenceSnapshot = { ...stripped, titles: [], descriptions: [], playlists: [] };
  const l1: QwenEvidenceSnapshot = { ...stripped, titles: (stripped.titles || []).slice(0, 6), descriptions: [], playlists: [] };
  const l2: QwenEvidenceSnapshot = {
    ...stripped,
    titles: (stripped.titles || []).slice(0, 6),
    descriptions: (stripped.descriptions || []).slice(0, 3),
    playlists: (stripped.playlists || []).slice(0, 4),
  };
  for (const snapshot of [l0, l1, l2, stripped]) {
    candidates.push({
      evidenceChecksum: qwenEvidenceChecksum(snapshot),
      promptVersion: GLM_PROMPT_VERSION,
      matrix: {},
    });
  }
  return matchGlmResultRow(row, candidates);
}

export async function glmPendingJobExists(channelId: string): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  const existing = await getJobByIdempotencyKey(`glm-classify:${channelId}:${day}`).catch(() => null);
  return Boolean(existing && (existing.status === 'PENDING' || existing.status === 'PROCESSING'));
}

/** Durable GLM lane enqueue (idempotent per channel/day, never reopens). */
export async function enqueueGlmClassification(channelId: string, reason = 'cascade_abstained'): Promise<string | null> {
  if (!channelId) return null;
  const day = new Date().toISOString().slice(0, 10);
  const idempotencyKey = `glm-classify:${channelId}:${day}`;
  const existing = await getJobByIdempotencyKey(idempotencyKey).catch(() => null);
  if (existing) return null;
  const job = await enqueueJob(GLM_CLASSIFY_JOB_TYPE, { channelId, reason }, {
    priority: GLM_CLASSIFY_PRIORITY,
    maxAttempts: 2,
    idempotencyKey,
    preventReopen: true,
  });
  return job?.id || null;
}

export interface GlmHandoffDeps {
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
export async function enqueueGlmHandoff(
  channelId: string,
  glmJobId?: string,
  deps: GlmHandoffDeps = {},
): Promise<string | null> {
  if (!channelId) return null;
  const db = await getDb();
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
  const targetCountry = String(await loadTargetCountry(channelId) || '').trim();
  if (!targetCountry) throw new Error(`GLM_HANDOFF_UNAVAILABLE: no recorded target country for ${channelId}`);
  const snapshot = await loadSnapshot(channelId).catch((error) => {
    throw new Error(`GLM_HANDOFF_UNAVAILABLE: evidence snapshot load failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  const candidate = {
    channelId: String(row.channel_id),
    channelName: String(row.channel_name || ''),
    youtubeUrl: String(row.youtube_url || ''),
    description: snapshot?.description || '',
    videoTitles: snapshot?.titles || [],
    videoDescriptions: snapshot?.descriptions || [],
    channelLinks: [],
    subscriberCount: row.subscriber_count ?? undefined,
    channelThumbnailUrl: row.channel_thumbnail_url || undefined,
    enrichmentStage: 1,
  } as DiscoveredChannelRaw;
  const payload = buildClassificationJobPayload({
    candidate,
    targetCountry,
    source: (row.discovery_source || 'glm-lane') as DiscoverySource,
    queryScopeKey: `glm:${channelId}`,
    discoveryJobId: `glm-handoff:${channelId}`,
    quotaOrigin: row.quota_origin === 'PROBE' ? 'PROBE' : 'NORMAL',
    forceExtraction: false,
    forceClassification: true,
  });
  const day = new Date().toISOString().slice(0, 10);
  const baseKey = `glm-handoff-classify:${channelId}:${day}:${glmJobId || 'manual'}`;
  let queued = await enqueueAtomic(channelId, payload, {
    priority: 21,
    maxAttempts: 4,
    idempotencyKey: baseKey,
    preventReopen: true,
  });
  if (!queued) return 'already-queued';
  if (queued.status === 'FAILED') {
    queued = await enqueueAtomic(channelId, payload, {
      priority: 21,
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
  record?: (record: GlmResultRecord) => Promise<unknown>;
  handoff?: (channelId: string, glmJobId?: string) => Promise<string | null>;
  complete?: (jobId: string) => Promise<void>;
  reschedule?: (jobId: string, whenIso: string, reason: string) => Promise<unknown>;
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
  const handoff = deps.handoff || ((channelId: string, glmJobId?: string) => enqueueGlmHandoff(channelId, glmJobId));
  const complete = deps.complete || completeJob;
  const reschedule = deps.reschedule || ((jobId: string, whenIso: string, reason: string) =>
    rescheduleJob(jobId, whenIso, reason, { workerId }));

  const jobs = await claimJobs(workerId, glmBatchSize(env));
  if (!jobs.length) {
    return { claimed: 0, directTrading: 0, fallthrough: 0, failedAttempts: 0, oldestWaitMs: 0, wallMs: nowMs() - startedAt, glmLatencyMs: 0 };
  }
  const oldestWaitMs = Math.max(
    0,
    ...jobs.map((job) => startedAt - Date.parse(job.created_at)).filter((value) => Number.isFinite(value)),
  );

  const snapshots: Array<QwenEvidenceSnapshot | null> = [];
  for (const job of jobs) {
    const channelId = String((job.payload as any)?.channelId || '');
    snapshots.push(channelId ? await loadEvidence(channelId).catch(() => null) : null);
  }

  const present = snapshots.map((snapshot, index) => ({ snapshot, index })).filter((entry) => entry.snapshot);
  const missingKey = !glmApiKey(env);
  let verdicts = new Map<number, GlmVerdict>();
  let callLatencyMs = 0;
  let failedAttempts = 0;
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let callError: string | null = null;
  if (!missingKey && present.length) {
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
  } else if (missingKey) {
    callError = 'GLM_API_KEY_MISSING';
  }

  let directTrading = 0;
  let fallthrough = 0;
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    const channelId = String((job.payload as any)?.channelId || '');
    if (!channelId) {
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
        evidenceChecksum: snapshot ? qwenEvidenceChecksum({ ...snapshot, languages: [] }) : 'none',
        modelVersion: glmModelVersion(env),
        promptVersion: GLM_PROMPT_VERSION,
        status: route.status,
        routeAction: route.routeAction,
        failureReason: route.routeAction === 'FALLTHROUGH' ? (failureReason || route.reasons[0]) : null,
        sufficiencyTier: snapshot ? assessQwenSufficiency(snapshot).tier : 'sparse',
        languageGroup: snapshot ? languageGroupOf(snapshot.languages) : 'unknown',
        latencyMs: callLatencyMs || undefined,
        promptTokens,
        completionTokens,
        attempts: failedAttempts + (callLatencyMs ? 1 : 0),
      });
    } catch (error) {
      console.warn(`[GlmLane] record failed for ${channelId}:`, error instanceof Error ? error.message : String(error));
      await reschedule(job.id, new Date(nowMs() + 300_000).toISOString(), 'GLM_RECORD_FAILED').catch(() => undefined);
      continue;
    }
    try {
      await handoff(channelId, job.id);
    } catch (error) {
      console.warn(`[GlmLane] handoff unavailable for ${channelId}:`, error instanceof Error ? error.message : String(error));
      await reschedule(job.id, new Date(nowMs() + 3_600_000).toISOString(), 'GLM_HANDOFF_UNAVAILABLE').catch(() => undefined);
      continue;
    }
    if (route.routeAction === 'DIRECT_TRADING') directTrading += 1;
    else fallthrough += 1;
    await complete(job.id).catch(() => undefined);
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
    `failedAttempts=${summary.failedAttempts} oldestWaitMs=${summary.oldestWaitMs} glmLatencyMs=${summary.glmLatencyMs} wallMs=${summary.wallMs}` +
    `${callError ? ` callError=${callError}` : ''}`,
  );
  return summary;
}

let glmLaneStopped = false;

export function stopGlmLane(): void {
  glmLaneStopped = true;
}

async function glmPendingStats(): Promise<{ count: number; oldestCreatedAtMs: number | null }> {
  const db = await getDb();
  const res = await db.query(
    `SELECT count(*)::int AS n, min(created_at) AS oldest FROM jobs
     WHERE type=$1 AND status='PENDING'`,
    [GLM_CLASSIFY_JOB_TYPE],
  );
  const oldest = res.rows[0]?.oldest ? Date.parse(res.rows[0].oldest) : null;
  return { count: Number(res.rows[0]?.n || 0), oldestCreatedAtMs: Number.isFinite(oldest) ? oldest : null };
}

/**
 * Async GLM lane sweeper. No-op unless GLM_CASCADE_ENABLED=true. Flushes a
 * batch when GLM_BATCH_SIZE channels are queued or the oldest queued channel
 * has waited GLM_FLUSH_MAX_WAIT_MS. Discovery/admission are never blocked:
 * channels are parked UNCERTAIN with a durable GLM job owning the wakeup.
 */
export function startGlmLane(): boolean {
  if (!glmEnabled()) return false;
  if (glmLaneStopped) glmLaneStopped = false;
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
