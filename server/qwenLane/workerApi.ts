import { Router, type Request, type Response, type NextFunction } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { getDb } from '../db';
import {
  QWEN_LADDER_PROMPT_VERSION,
  QWEN_PROMPT_VERSION,
  assessQwenSufficiency,
  languageGroupOf,
  loadQwenLadderMatrix,
  loadQwenValidationMatrix,
  qwenCpuGate,
  qwenEvidenceChecksum,
  routeLadderDecision,
  routeQwenDecision,
  type LadderParsed,
  type QwenEvidenceSnapshot,
  type QwenRouteAction,
  type QwenValidationMatrix,
} from './policy';
import { NARROW_FINANCE_SIGNALS, UNRELATED_DOMAIN_SIGNALS } from '../semanticPrefilter';
import { enqueueQwenCloudHandoff, loadQwenEvidence, QWEN_CLASSIFY_PRIORITY } from './worker';
import { enqueueJob } from '../dbCore';

/**
 * Remote Qwen worker interface (Lightning).
 *
 * Production retains ownership of the durable queue, Postgres, and routing:
 * the worker only CLAIMs leased jobs, heartbeats, and submits verdicts with
 * the exact evidence text it classified. Authority is RECOMPUTED
 * production-side from the submitted snapshot + evidence text and the live
 * validation matrices — a worker cannot self-authorize a direct decision.
 * Result submission is idempotent on (job_id, evidence_checksum, stratum).
 */

export const QWEN_JOB_TYPE = 'QWEN_CLASSIFY_CHANNEL';
export const QWEN_LEASE_SECONDS = 600;

type DbClient = { query(sql: string, params?: unknown[]): Promise<any>; release?: () => void };
type DbHandle = { connect(): Promise<DbClient> };

export interface QwenWorkerClaim {
  jobId: string;
  channelId: string;
  attempts: number;
  leaseSeconds: number;
  /** Stored-evidence snapshot for local classification; the worker never sees the DB. */
  evidence: QwenEvidenceSnapshot;
}

export class QwenWorkerHttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export async function claimQwenJob(
  db: DbHandle,
  workerId: string,
  deps: { loadEvidence?: (channelId: string) => Promise<QwenEvidenceSnapshot | null> } = {},
): Promise<QwenWorkerClaim | null> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Exhausted rows (stale recovery requeues regardless of attempts) are
    // terminally failed here: left PENDING they would be unclaimable yet
    // still block the projector from enqueueing replacement work.
    const exhausted = await client.query(
      `SELECT id FROM jobs
       WHERE type=$1 AND status='PENDING' AND attempts>=max_attempts
       ORDER BY created_at ASC
       LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [QWEN_JOB_TYPE],
    );
    if (exhausted.rows?.length) {
      const exhaustedId = exhausted.rows[0].id;
      await client.query(
        `UPDATE jobs SET status='FAILED', completed_at=now(), locked_by=NULL, locked_at=NULL, last_error='QWEN_ATTEMPTS_EXHAUSTED', updated_at=now()
         WHERE id=$1 AND status='PENDING'`,
        [exhaustedId],
      );
      await client.query(
        `UPDATE job_attempts SET status='FAILED', finished_at=now(), error='QWEN_ATTEMPTS_EXHAUSTED'
         WHERE job_id=$1 AND finished_at IS NULL`,
        [exhaustedId],
      );
    }
    const selected = await client.query(
      `SELECT id, payload, attempts FROM jobs
       WHERE type=$1 AND status='PENDING' AND run_after<=now() AND attempts < max_attempts
       ORDER BY priority DESC, created_at ASC, id ASC
       LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [QWEN_JOB_TYPE],
    );
    if (!selected.rows?.length) {
      await client.query('COMMIT');
      return null;
    }
    const job = selected.rows[0];
    const channelId = String(job.payload?.channelId || '');
    // Evidence is loaded BEFORE the PROCESSING transition: a missing snapshot
    // must not strand the job in PROCESSING until stale recovery.
    const evidence = channelId ? await (deps.loadEvidence ?? loadQwenEvidence)(channelId).catch(() => null) : null;
    if (!evidence) {
      await client.query('ROLLBACK');
      throw new QwenWorkerHttpError(410, 'claimed job has no stored evidence snapshot');
    }
    const updated = await client.query(
      `UPDATE jobs SET status='PROCESSING', locked_by=$1, locked_at=now(), attempts=attempts+1, updated_at=now()
       WHERE id=$2 RETURNING attempts, reopen_generation`,
      [workerId, job.id],
    );
    await client.query(
      `INSERT INTO job_attempts(job_id, attempt_number, generation, status) VALUES($1,$2,$3,'PROCESSING')`,
      [job.id, updated.rows[0].attempts, Number(updated.rows[0].reopen_generation || 0)],
    );
    await client.query('COMMIT');
    return {
      jobId: String(job.id),
      channelId,
      attempts: Number(updated.rows[0].attempts),
      leaseSeconds: QWEN_LEASE_SECONDS,
      evidence,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release?.();
  }
}

export async function heartbeatQwenJob(db: DbHandle, jobId: string, workerId: string): Promise<boolean> {
  const client = await db.connect();
  try {
    const res = await client.query(
      `UPDATE jobs SET locked_at=now(), updated_at=now()
       WHERE id=$1 AND status='PROCESSING' AND locked_by=$2`,
      [jobId, workerId],
    );
    return (res.rowCount || 0) > 0;
  } finally {
    client.release?.();
  }
}

export interface QwenWorkerResultInput {
  jobId: string;
  workerId: string;
  /** Exact user text the worker classified (for production-side structural checks). */
  evidenceText: string;
  /** Structured snapshot the worker classified from (checksum verification). */
  evidence: QwenEvidenceSnapshot;
  evidenceChecksum: string;
  status: 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN' | null;
  tierReached: 'L0' | 'L1' | 'L2a' | 'L2b' | 'FULL';
  financeSignals: string[];
  counterSignals: string[];
  citedRefs: number[];
  primaryFocus?: string | null;
  rawConfidence?: number;
  languageGroup: string;
  promptVersion: string;
  modelVersion: string;
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  /** Attempt number returned by claim; completion is scoped to it. */
  attemptNumber?: number;
}

export interface QwenWorkerResultOutcome {
  duplicate: boolean;
  routeAction: QwenRouteAction;
  stratumKey: string;
  handoffJobId: string | null;
  /** True when the durable result was stored but the classification handoff
   * could not be enqueued yet (QWEN_HANDOFF_UNAVAILABLE). The Qwen job still
   * completes; the handoff is deferred instead of looping the lease. */
  handoffDeferred?: boolean;
}

type QwenHandoffFn = (channelId: string, qwenJobId: string) => Promise<string | null>;

/**
 * Enqueue the classification handoff, deferring (not failing) when the
 * channel cannot be handed off yet. Without this, a channel with no
 * recorded target-country sighting made every submission retry the same
 * job forever: the result committed, the handoff threw, the worker
 * retried, and the lease looped (observed attempts=18 on max_attempts=2).
 */
async function handoffOrDefer(
  handoffFn: QwenHandoffFn,
  channelId: string,
  jobId: string,
): Promise<{ handoffJobId: string | null; handoffDeferred: boolean }> {
  try {
    return { handoffJobId: await handoffFn(channelId, jobId), handoffDeferred: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/QWEN_HANDOFF_UNAVAILABLE/.test(message)) {
      console.warn(`[QwenWorker] handoff deferred for channel ${channelId} job ${jobId}: ${message.slice(0, 200)}`);
      // Durable retry: requeue classification of this channel after a delay
      // under a per-source-job idempotency key. The retry re-runs the worker
      // ladder and re-attempts the handoff; bounded by the job attempt
      // budget, and its PENDING row also suppresses duplicate projection
      // until it resolves. Scheduling failure must not fail the submit —
      // the result is already durable.
      try {
        await enqueueJob(QWEN_JOB_TYPE, { channelId, reason: 'qwen_handoff_deferred_retry', sourceJobId: jobId }, {
          priority: QWEN_CLASSIFY_PRIORITY,
          maxAttempts: 2,
          runAfter: new Date(Date.now() + 3_600_000).toISOString(),
          idempotencyKey: `qwen-handoff-retry:${jobId}`,
          preventReopen: true,
        });
      } catch (scheduleError) {
        console.warn(`[QwenWorker] deferred-handoff retry scheduling failed for job ${jobId}: ${scheduleError instanceof Error ? scheduleError.message : String(scheduleError)}`);
      }
      return { handoffJobId: null, handoffDeferred: true };
    }
    throw error;
  }
}

function structuralSignals(text: string): { hasNarrowSignal: boolean; hasUnrelatedSignal: boolean } {
  return {
    hasNarrowSignal: NARROW_FINANCE_SIGNALS.some(([, pattern]) => pattern.test(text)),
    hasUnrelatedSignal: UNRELATED_DOMAIN_SIGNALS.some(([, pattern]) => pattern.test(text)),
  };
}

function tierSnapshot(evidence: QwenEvidenceSnapshot, tierReached: QwenWorkerResultInput['tierReached']): QwenEvidenceSnapshot {
  if (tierReached === 'FULL') return evidence;
  if (tierReached === 'L0') return { ...evidence, titles: [], descriptions: [], playlists: [] };
  if (tierReached === 'L1') return { ...evidence, titles: (evidence.titles || []).slice(0, 6), descriptions: [], playlists: [] };
  return {
    ...evidence,
    titles: (evidence.titles || []).slice(0, 6),
    descriptions: (evidence.descriptions || []).slice(0, 3),
    playlists: (evidence.playlists || []).slice(0, 4),
  };
}

export function computeRemoteRouteAction(
  input: QwenWorkerResultInput,
  matrices: { ladder: QwenValidationMatrix; full: QwenValidationMatrix },
  env: NodeJS.ProcessEnv = process.env,
): { routeAction: QwenRouteAction; stratumKey: string; reasons: string[]; sufficiencyTier: string } {
  const snapshot = tierSnapshot(input.evidence, input.tierReached === 'FULL' ? 'FULL' : input.tierReached);
  const verifiedChecksum = qwenEvidenceChecksum(snapshot);
  if (verifiedChecksum !== input.evidenceChecksum) {
    throw new QwenWorkerHttpError(422, 'evidence checksum mismatch');
  }
  const sufficiency = assessQwenSufficiency(snapshot);
  const languageGroup = languageGroupOf(snapshot.languages);
  const ladderEnabled = String(env.QWEN_EVIDENCE_LADDER_ENABLED || '').trim().toLowerCase() === 'true';
  if (input.tierReached !== 'FULL' && !ladderEnabled) {
    return { routeAction: 'CLOUD', stratumKey: `ladder:${input.tierReached}|${languageGroup}|${sufficiency.tier}`, reasons: ['LADDER_FLAG_DISABLED'], sufficiencyTier: sufficiency.tier };
  }
  // TC support must come from finance signals only; counter-signals never
  // justify a trading call (and vice versa below via route policy conflicts).
  const financeSignals = input.status === 'TRADING_CONFIRMED' ? (input.financeSignals || []) : [];
  const counterSignals = input.status === 'NON_TRADING' ? (input.counterSignals || []) : [];
  if (input.tierReached === 'FULL') {
    if (input.status === 'TRADING_CONFIRMED' && financeSignals.length === 0) {
      return { routeAction: 'CLOUD', stratumKey: `full|${languageGroup}|${sufficiency.tier}`, reasons: ['UNCITED_VERDICT'], sufficiencyTier: sufficiency.tier };
    }
    const route = routeQwenDecision({
      parsed: input.status ? {
        status: input.status,
        primaryFocus: input.primaryFocus || 'OTHER',
        financeSignals,
        counterSignals,
        citedRefs: input.citedRefs || [],
        ...(input.rawConfidence != null ? { confidence: input.rawConfidence } : {}),
      } : null,
      sufficiency,
      languageGroup,
      matrix: matrices.full,
    });
    return { routeAction: route.action, stratumKey: route.stratumKey, reasons: route.reasons, sufficiencyTier: sufficiency.tier };
  }
  const parsed: LadderParsed | null = input.status ? {
    verdict: input.status === 'TRADING_CONFIRMED' ? 'TC' : input.status === 'NON_TRADING' ? 'NT' : 'U',
    signals: input.status === 'TRADING_CONFIRMED' ? financeSignals : counterSignals,
  } : null;
  const ladderTier = input.tierReached; // L2a/L2b preserved: validation strata are per-step
  const route = routeLadderDecision({
    tier: ladderTier,
    parsed,
    languageGroup,
    sufficiencyTier: sufficiency.tier,
    matrix: matrices.ladder,
    ...structuralSignals(input.evidenceText || ''),
  });
  return {
    routeAction: route.action === 'ESCALATE' ? 'CLOUD' : route.action,
    stratumKey: route.stratumKey,
    reasons: route.reasons,
    sufficiencyTier: sufficiency.tier,
  };
}

async function completeQwenJob(db: DbHandle, jobId: string, workerId: string, attemptNumber?: number): Promise<boolean> {
  const client = await db.connect();
  try {
    const completed = await client.query(
      `UPDATE jobs SET status='COMPLETED', completed_at=now(), locked_by=NULL, locked_at=NULL, updated_at=now()
       WHERE id=$1 AND status='PROCESSING' AND locked_by=$2 RETURNING attempts`,
      [jobId, workerId],
    );
    if (!(completed.rowCount || 0)) return false;
    const attempt = attemptNumber ?? Number(completed.rows?.[0]?.attempts || 0);
    await client.query(
      `UPDATE job_attempts SET status='COMPLETED', finished_at=now()
       WHERE job_id=$1 AND attempt_number=$2 AND status='PROCESSING'`,
      [jobId, attempt],
    );
    return true;
  } finally {
    client.release?.();
  }
}

export async function submitQwenWorkerResult(
  db: DbHandle,
  input: QwenWorkerResultInput,
  deps: {
    handoff?: (channelId: string, qwenJobId: string) => Promise<string | null>;
    matrices?: { ladder: QwenValidationMatrix; full: QwenValidationMatrix };
  } = {},
): Promise<QwenWorkerResultOutcome> {
  if (!input.jobId || !input.workerId || !input.evidenceChecksum) {
    throw new QwenWorkerHttpError(400, 'jobId, workerId and evidenceChecksum are required');
  }
  const matrices = deps.matrices || { ladder: loadQwenLadderMatrix(), full: loadQwenValidationMatrix() };
  const computed = computeRemoteRouteAction(input, matrices);
  let channelId = '';
  let leaseOwnedJob: { id: string; status: string; attempts: number } | null = null;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const jobRes = await client.query(
      `SELECT id, status, locked_by, attempts, payload FROM jobs WHERE id=$1 FOR UPDATE`,
      [input.jobId],
    );
    if (!jobRes.rows?.length) throw new QwenWorkerHttpError(404, 'job not found');
    const job = jobRes.rows[0];
    channelId = String(job.payload?.channelId || '');
    const existing = await client.query(
      `SELECT route_action, stratum_key FROM qwen_classification_results
       WHERE job_id=$1 AND evidence_checksum=$2 LIMIT 1`,
      [input.jobId, input.evidenceChecksum],
    );
    if (existing.rows?.length) {
      await client.query('COMMIT');
      const ownsLease = job.status === 'PROCESSING' && String(job.locked_by || '') === input.workerId;
      let handoffJobId: string | null = null;
      let handoffDeferred = false;
      if (ownsLease) {
        const handoff = deps.handoff ?? enqueueQwenCloudHandoff;
        ({ handoffJobId, handoffDeferred } = await handoffOrDefer(handoff, channelId, input.jobId));
        await completeQwenJob(db, input.jobId, input.workerId, input.attemptNumber ?? Number(job.attempts));
      }
      return {
        duplicate: true,
        routeAction: existing.rows[0].route_action,
        stratumKey: existing.rows[0].stratum_key,
        handoffJobId,
        ...(handoffDeferred ? { handoffDeferred: true } : {}),
      };
    }
    if (job.status !== 'PROCESSING' || String(job.locked_by || '') !== input.workerId) {
      throw new QwenWorkerHttpError(409, 'job lease not owned by this worker');
    }
    leaseOwnedJob = { id: String(job.id), status: job.status, attempts: Number(job.attempts) };
    await client.query(
      `INSERT INTO qwen_classification_results
         (channel_id, job_id, evidence_checksum, model_version, prompt_version, status,
          primary_focus, finance_signals, counter_signals, cited_refs, raw_confidence,
          sufficiency_tier, language_group, content_type, stratum_key, route_action,
          latency_ms, prompt_tokens, completion_tokens, load_at_call)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT (job_id, evidence_checksum, stratum_key) WHERE job_id IS NOT NULL DO NOTHING`,
      [
        channelId, input.jobId, input.evidenceChecksum, input.modelVersion, input.promptVersion,
        input.status || 'UNCERTAIN', input.primaryFocus || null,
        JSON.stringify(input.financeSignals || []), JSON.stringify(input.counterSignals || []),
        JSON.stringify(input.citedRefs || []), input.rawConfidence ?? null,
        computed.sufficiencyTier, languageGroupOf(tierSnapshot(input.evidence, input.tierReached).languages), 'other', computed.stratumKey, computed.routeAction,
        input.latencyMs ?? null, input.promptTokens ?? null, input.completionTokens ?? null, null,
      ],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release?.();
  }
  void leaseOwnedJob;
  const handoff = deps.handoff ?? enqueueQwenCloudHandoff;
  const { handoffJobId, handoffDeferred } = await handoffOrDefer(handoff, channelId, input.jobId);
  await completeQwenJob(db, input.jobId, input.workerId, input.attemptNumber);
  return { duplicate: false, routeAction: computed.routeAction, stratumKey: computed.stratumKey, handoffJobId, ...(handoffDeferred ? { handoffDeferred: true } : {}) };
}

function tokenValid(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function qwenWorkerAuth(env: NodeJS.ProcessEnv = process.env) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const expected = String(env.QWEN_WORKER_TOKEN || '').trim();
    if (!expected) {
      res.status(503).json({ error: 'qwen worker interface disabled' });
      return;
    }
    const provided = String(req.header('x-qwen-worker-token') || '');
    if (!tokenValid(provided, expected)) {
      res.status(401).json({ error: 'invalid worker token' });
      return;
    }
    next();
  };
}

export function remoteWorkerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.QWEN_REMOTE_WORKER_ENABLED || '').trim().toLowerCase() === 'true';
}

export function createQwenWorkerRouter(deps: { db?: DbHandle } = {}): Router {
  const router = Router();
  const resolveDb = async (): Promise<DbHandle> => deps.db || (await getDb() as unknown as DbHandle);
  router.get('/health', (_req, res) => {
    res.json({ ok: true, remoteEnabled: remoteWorkerEnabled() });
  });
  router.use(qwenWorkerAuth());
  router.use((req, res, next) => {
    if (!remoteWorkerEnabled()) {
      res.status(503).json({ error: 'remote qwen worker disabled' });
      return;
    }
    next();
  });
  router.post('/claim', async (req, res) => {
    try {
      const workerId = String(req.body?.workerId || req.header('x-qwen-worker-id') || '');
      if (!workerId) { res.status(400).json({ error: 'workerId required' }); return; }
      const db = await resolveDb();
      // Discovery protection: do not lease Qwen work while the host is loaded
      // or discovery/admission backlog is beyond the configured ceilings.
      const gateClient = await db.connect();
      let load1 = 0;
      let discoveryPending = 0;
      try {
        const pending = await gateClient.query(
          `SELECT count(*)::int AS n FROM jobs WHERE status='PENDING' AND type IN ('SEARCH_YOUTUBE','VERIFY_CHANNEL_ADMISSION')`,
        );
        discoveryPending = Number(pending.rows?.[0]?.n || 0);
      } finally {
        gateClient.release?.();
      }
      try {
        const { readFileSync } = await import('node:fs');
        load1 = Number(String(readFileSync('/proc/loadavg', 'utf8')).split(/\s+/)[0] || 0);
      } catch { load1 = 0; }
      const gate = qwenCpuGate({ load1, discoveryPending });
      if (!gate.allow) {
        res.json({ claim: null, deferred: true, reasons: gate.reasons });
        return;
      }
      const claim = await claimQwenJob(db, workerId);
      res.json({ claim });
    } catch (error) {
      if (error instanceof QwenWorkerHttpError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  router.post('/heartbeat', async (req, res) => {
    try {
      const db = await resolveDb();
      const ok = await heartbeatQwenJob(db, String(req.body?.jobId || ''), String(req.body?.workerId || ''));
      res.status(ok ? 200 : 404).json({ ok });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  router.post('/result', async (req, res) => {
    try {
      const db = await resolveDb();
      const outcome = await submitQwenWorkerResult(db, req.body as QwenWorkerResultInput);
      res.json(outcome);
    } catch (error) {
      if (error instanceof QwenWorkerHttpError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  return router;
}

export { QWEN_LADDER_PROMPT_VERSION, QWEN_PROMPT_VERSION };
