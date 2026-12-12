import { Router, type Request, type Response, type NextFunction } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { getDb } from '../db';
import {
  QWEN_LADDER_PROMPT_VERSION,
  QWEN_PROMPT_VERSION,
  languageGroupOf,
  loadQwenLadderMatrix,
  loadQwenValidationMatrix,
  routeLadderDecision,
  routeQwenDecision,
  assessQwenSufficiency,
  type LadderParsed,
  type QwenRouteAction,
  type QwenValidationMatrix,
} from './policy';
import { NARROW_FINANCE_SIGNALS, UNRELATED_DOMAIN_SIGNALS } from '../semanticPrefilter';
import { enqueueQwenCloudHandoff, loadQwenEvidence } from './worker';
import type { QwenEvidenceSnapshot } from './policy';

/**
 * Remote Qwen worker interface (Lightning).
 *
 * Production retains ownership of the durable queue, Postgres, and routing:
 * the worker only CLAIMs leased jobs, heartbeats, and submits verdicts.
 * Route actions are RECOMPUTED production-side from the submitted evidence
 * text and the live validation matrices — a worker cannot self-authorize a
 * direct decision. Result submission is idempotent on (job_id, checksum).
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
    const selected = await client.query(
      `SELECT id, payload, attempts FROM jobs
       WHERE type=$1 AND status='PENDING' AND run_after<=now()
       ORDER BY priority DESC, created_at ASC, id ASC
       LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [QWEN_JOB_TYPE],
    );
    if (!selected.rows?.length) {
      await client.query('COMMIT');
      return null;
    }
    const job = selected.rows[0];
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
    const channelId = String(job.payload?.channelId || '');
    const evidence = channelId ? await (deps.loadEvidence ?? loadQwenEvidence)(channelId).catch(() => null) : null;
    if (!evidence) throw new QwenWorkerHttpError(410, 'claimed job has no stored evidence snapshot');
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
  const res = await db.connect().then(client => client.query(
    `UPDATE jobs SET locked_at=now(), updated_at=now()
     WHERE id=$1 AND status='PROCESSING' AND locked_by=$2`,
    [jobId, workerId],
  ));
  return (res.rowCount || 0) > 0;
}

export interface QwenWorkerResultInput {
  jobId: string;
  workerId: string;
  evidenceText: string;
  evidenceChecksum: string;
  status: 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN' | null;
  tierReached: 'L0' | 'L1' | 'L2a' | 'L2b' | 'FULL';
  financeSignals: string[];
  counterSignals: string[];
  citedRefs: number[];
  rawConfidence?: number;
  languageGroup: string;
  promptVersion: string;
  modelVersion: string;
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface QwenWorkerResultOutcome {
  duplicate: boolean;
  routeAction: QwenRouteAction;
  stratumKey: string;
  handoffJobId: string | null;
}

function structuralSignals(evidenceText: string): { hasNarrowSignal: boolean; hasUnrelatedSignal: boolean } {
  return {
    hasNarrowSignal: NARROW_FINANCE_SIGNALS.some(([, pattern]) => pattern.test(evidenceText)),
    hasUnrelatedSignal: UNRELATED_DOMAIN_SIGNALS.some(([, pattern]) => pattern.test(evidenceText)),
  };
}

export function computeRemoteRouteAction(
  input: QwenWorkerResultInput,
  matrices: { ladder: QwenValidationMatrix; full: QwenValidationMatrix },
): { routeAction: QwenRouteAction; stratumKey: string; reasons: string[] } {
  const signals = input.financeSignals?.length ? input.financeSignals : input.counterSignals || [];
  const parsed: LadderParsed | null = input.status
    ? {
      verdict: input.status === 'TRADING_CONFIRMED' ? 'TC' : input.status === 'NON_TRADING' ? 'NT' : 'U',
      signals,
    }
    : null;
  if (input.tierReached === 'FULL') {
    const sufficiency = assessQwenSufficiency({
      channelName: '', description: input.evidenceText, titles: [], descriptions: [], languages: [input.languageGroup],
    });
    const route = routeQwenDecision({
      parsed: parsed ? {
        status: input.status as 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN',
        primaryFocus: 'OTHER',
        financeSignals: input.financeSignals || [],
        counterSignals: input.counterSignals || [],
        citedRefs: input.citedRefs || [],
      } : null,
      sufficiency: { ...sufficiency, sufficient: sufficiency.tier !== 'sparse', renderedItemCount: (input.citedRefs?.length || 0) + 6 },
      languageGroup: input.languageGroup,
      matrix: matrices.full,
    });
    return { routeAction: route.action, stratumKey: route.stratumKey, reasons: route.reasons };
  }
  const ladderTier = input.tierReached === 'L2a' || input.tierReached === 'L2b' ? 'L2' : input.tierReached;
  const route = routeLadderDecision({
    tier: ladderTier,
    parsed,
    languageGroup: input.languageGroup,
    sufficiencyTier: 'medium',
    matrix: matrices.ladder,
    ...structuralSignals(input.evidenceText || ''),
  });
  return { routeAction: route.action, stratumKey: route.stratumKey, reasons: route.reasons };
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
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const jobRes = await client.query(
      `SELECT id, status, locked_by, payload FROM jobs WHERE id=$1 FOR UPDATE`,
      [input.jobId],
    );
    if (!jobRes.rows?.length) throw new QwenWorkerHttpError(404, 'job not found');
    const job = jobRes.rows[0];
    if (job.status !== 'PROCESSING' || String(job.locked_by || '') !== input.workerId) {
      throw new QwenWorkerHttpError(409, 'job lease not owned by this worker');
    }
    const channelId = String(job.payload?.channelId || '');
    const existing = await client.query(
      `SELECT route_action, stratum_key FROM qwen_classification_results
       WHERE job_id=$1 AND evidence_checksum=$2 LIMIT 1`,
      [input.jobId, input.evidenceChecksum],
    );
    if (existing.rows?.length) {
      await client.query('COMMIT');
      return {
        duplicate: true,
        routeAction: existing.rows[0].route_action,
        stratumKey: existing.rows[0].stratum_key,
        handoffJobId: null,
      };
    }
    await client.query(
      `INSERT INTO qwen_classification_results
         (channel_id, job_id, evidence_checksum, model_version, prompt_version, status,
          primary_focus, finance_signals, counter_signals, cited_refs, raw_confidence,
          sufficiency_tier, language_group, content_type, stratum_key, route_action,
          latency_ms, prompt_tokens, completion_tokens, load_at_call)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        channelId, input.jobId, input.evidenceChecksum, input.modelVersion, input.promptVersion,
        input.status || 'UNCERTAIN', null,
        JSON.stringify(input.financeSignals || []), JSON.stringify(input.counterSignals || []),
        JSON.stringify(input.citedRefs || []), input.rawConfidence ?? null,
        input.tierReached === 'FULL' ? 'full' : input.tierReached.toLowerCase(),
        input.languageGroup, 'other', computed.stratumKey, computed.routeAction,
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
  // Handoff (direct seam or cloud classification) is durable BEFORE the Qwen
  // job completes; if it throws, the worker retries submission and the
  // idempotency check above returns the stored route without duplicating rows.
  const handoff = deps.handoff ?? enqueueQwenCloudHandoff;
  const channelId = String((await db.connect().then(c => c.query(`SELECT payload FROM jobs WHERE id=$1`, [input.jobId]))).rows?.[0]?.payload?.channelId || '');
  const handoffJobId = await handoff(channelId, input.jobId);
  const completeClient = await db.connect();
  try {
    await completeClient.query(
      `UPDATE jobs SET status='COMPLETED', completed_at=now(), locked_by=NULL, locked_at=NULL, updated_at=now()
       WHERE id=$1 AND status='PROCESSING' AND locked_by=$2`,
      [input.jobId, input.workerId],
    );
    await completeClient.query(
      `UPDATE job_attempts SET status='COMPLETED', finished_at=now() WHERE job_id=$1 AND finished_at IS NULL`,
      [input.jobId],
    );
  } finally {
    completeClient.release?.();
  }
  return { duplicate: false, routeAction: computed.routeAction, stratumKey: computed.stratumKey, handoffJobId };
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

export function createQwenWorkerRouter(deps: { db?: DbHandle } = {}): Router {
  const router = Router();
  const db: DbHandle = deps.db || (getDb() as unknown as DbHandle);
  router.get('/health', (_req, res) => {
    res.json({ ok: true, remoteEnabled: String(process.env.QWEN_REMOTE_WORKER_ENABLED || '').trim().toLowerCase() === 'true' });
  });
  router.use(qwenWorkerAuth());
  router.post('/claim', async (req, res) => {
    try {
      const workerId = String(req.body?.workerId || req.header('x-qwen-worker-id') || '');
      if (!workerId) { res.status(400).json({ error: 'workerId required' }); return; }
      const claim = await claimQwenJob(db, workerId);
      res.json({ claim });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  router.post('/heartbeat', async (req, res) => {
    try {
      const ok = await heartbeatQwenJob(db, String(req.body?.jobId || ''), String(req.body?.workerId || ''));
      res.status(ok ? 200 : 404).json({ ok });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  router.post('/result', async (req, res) => {
    try {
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
