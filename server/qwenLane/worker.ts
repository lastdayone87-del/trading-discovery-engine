import { readFileSync } from 'node:fs';
import { getDb } from '../db';
import {
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  heartbeatJob,
  rescheduleJob,
  type DurableJob,
} from '../dbCore';
import { classifyWithQwenSidecar } from './client';
import {
  assessQwenSufficiency,
  buildQwenSystemPrompt,
  buildQwenUserText,
  contentTypeOf,
  languageGroupOf,
  loadQwenValidationMatrix,
  qwenCpuGate,
  qwenEvidenceChecksum,
  routeQwenDecision,
  QWEN_MODEL_VERSION_DEFAULT,
  QWEN_PROMPT_VERSION,
  type QwenEvidenceSnapshot,
  type QwenParsed,
  type QwenRouteAction,
} from './policy';

export const QWEN_CLASSIFY_JOB_TYPE = 'QWEN_CLASSIFY_CHANNEL';
export const QWEN_CLASSIFY_PRIORITY = 8;

export interface QwenResultRecord {
  channelId: string;
  jobId?: string;
  evidenceChecksum: string;
  modelVersion: string;
  promptVersion: string;
  status: string;
  primaryFocus?: string | null;
  financeSignals: string[];
  counterSignals: string[];
  citedRefs: number[];
  rawConfidence?: number;
  sufficiencyTier: string;
  languageGroup: string;
  contentType: string;
  stratumKey: string;
  routeAction: QwenRouteAction;
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  loadAtCall?: number;
}

export async function loadQwenEvidence(channelId: string): Promise<QwenEvidenceSnapshot | null> {
  const db = await getDb();
  const channel = await db.query(
    `SELECT channel_name, country FROM channels WHERE channel_id=$1`,
    [channelId],
  );
  if (!channel.rowCount) return null;
  const docs = await db.query(
    `SELECT document_type, normalized_text, language FROM (
       SELECT document_type, normalized_text, language,
              ROW_NUMBER() OVER (PARTITION BY document_type ORDER BY observed_at DESC NULLS LAST, id) AS rn
       FROM evidence_documents
       WHERE channel_id=$1 AND length(coalesce(normalized_text,'')) > 0
         AND document_type IN ('CHANNEL_ABOUT','VIDEO_TITLE','VIDEO_DESCRIPTION','PLAYLIST_TITLE','PLAYLIST_DESCRIPTION','PINNED_COMMENT')
     ) ranked WHERE rn <= 12`,
    [channelId],
  );
  const byType = (type: string) => docs.rows.filter((row: any) => row.document_type === type).map((row: any) => String(row.normalized_text));
  const languages = [...new Set(docs.rows.map((row: any) => row.language).filter(Boolean))];
  return {
    channelName: channel.rows[0].channel_name,
    description: byType('CHANNEL_ABOUT')[0] || '',
    titles: byType('VIDEO_TITLE'),
    descriptions: byType('VIDEO_DESCRIPTION'),
    playlists: [...byType('PLAYLIST_TITLE'), ...byType('PLAYLIST_DESCRIPTION')],
    pinnedComment: byType('PINNED_COMMENT')[0],
    languages,
  };
}

export async function recordQwenResult(record: QwenResultRecord): Promise<void> {
  const db = await getDb();
  await db.query(
    `INSERT INTO qwen_classification_results
       (channel_id, job_id, evidence_checksum, model_version, prompt_version, status,
        primary_focus, finance_signals, counter_signals, cited_refs, raw_confidence,
        sufficiency_tier, language_group, content_type, stratum_key, route_action,
        latency_ms, prompt_tokens, completion_tokens, load_at_call)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      record.channelId, record.jobId || null, record.evidenceChecksum, record.modelVersion,
      record.promptVersion, record.status, record.primaryFocus || null,
      JSON.stringify(record.financeSignals), JSON.stringify(record.counterSignals),
      JSON.stringify(record.citedRefs), record.rawConfidence ?? null,
      record.sufficiencyTier, record.languageGroup, record.contentType, record.stratumKey,
      record.routeAction, record.latencyMs ?? null, record.promptTokens ?? null,
      record.completionTokens ?? null, record.loadAtCall ?? null,
    ],
  );
}

export interface QwenDirectDecisionRow {
  status: 'TRADING_CONFIRMED' | 'NON_TRADING';
  stratumKey: string;
  modelVersion: string;
  parsed: QwenParsed;
}

/** Latest validated direct decision for a channel (pipeline seam, flag-gated by caller). */
export async function findDirectQwenDecision(channelId: string): Promise<QwenDirectDecisionRow | null> {
  const db = await getDb();
  const res = await db.query(
    `SELECT status, stratum_key, model_version, primary_focus, finance_signals,
            counter_signals, cited_refs, raw_confidence
     FROM qwen_classification_results
     WHERE channel_id=$1 AND route_action IN ('DIRECT_TRADING','DIRECT_NON_TRADING')
     ORDER BY created_at DESC LIMIT 1`,
    [channelId],
  );
  if (!res.rowCount) return null;
  const row = res.rows[0];
  return {
    status: row.status,
    stratumKey: row.stratum_key,
    modelVersion: row.model_version,
    parsed: {
      status: row.status,
      primaryFocus: row.primary_focus || 'OTHER',
      financeSignals: Array.isArray(row.finance_signals) ? row.finance_signals : [],
      counterSignals: Array.isArray(row.counter_signals) ? row.counter_signals : [],
      citedRefs: Array.isArray(row.cited_refs) ? row.cited_refs : [],
      ...(row.raw_confidence != null ? { confidence: Number(row.raw_confidence) } : {}),
    },
  };
}

export interface QwenProcessDeps {
  loadEvidence?: typeof loadQwenEvidence;
  classify?: (evidence: QwenEvidenceSnapshot) => Promise<{ parsed: QwenParsed | null; latencyMs: number; promptTokens?: number; completionTokens?: number }>;
  record?: typeof recordQwenResult;
  matrix?: ReturnType<typeof loadQwenValidationMatrix>;
  loadAtCall?: number;
}

export async function processQwenClassifyJob(
  job: Pick<DurableJob, 'id' | 'payload' | 'attempts'>,
  deps: QwenProcessDeps = {},
): Promise<{ action: QwenRouteAction; stratumKey: string; reasons: string[] }> {
  const channelId = String((job.payload as any)?.channelId || '');
  if (!channelId) throw new Error('QWEN_JOB_CHANNEL_ID_REQUIRED');
  const loadEvidence = deps.loadEvidence ?? loadQwenEvidence;
  const record = deps.record ?? recordQwenResult;
  const evidence = await loadEvidence(channelId);
  const base = {
    channelId,
    jobId: job.id,
    evidenceChecksum: evidence ? qwenEvidenceChecksum(evidence) : 'none',
    modelVersion: process.env.QWEN_MODEL_VERSION || QWEN_MODEL_VERSION_DEFAULT,
    promptVersion: QWEN_PROMPT_VERSION,
    sufficiencyTier: 'sparse',
    languageGroup: 'unknown',
    contentType: 'other',
    loadAtCall: deps.loadAtCall,
  } as Omit<QwenResultRecord, 'status' | 'routeAction' | 'stratumKey' | 'financeSignals' | 'counterSignals' | 'citedRefs'>;
  if (!evidence) {
    await record({
      ...base, status: 'UNCERTAIN', financeSignals: [], counterSignals: [], citedRefs: [],
      stratumKey: 'unknown|sparse|other', routeAction: 'CLOUD',
    });
    return { action: 'CLOUD', stratumKey: 'unknown|sparse|other', reasons: ['NO_EVIDENCE'] };
  }
  const sufficiency = assessQwenSufficiency(evidence);
  const languageGroup = languageGroupOf(evidence.languages);
  const classify = deps.classify ?? (async (snapshot: QwenEvidenceSnapshot) => {
    const result = await classifyWithQwenSidecar(buildQwenSystemPrompt(), buildQwenUserText(snapshot));
    return { parsed: result.parsed, latencyMs: result.latencyMs, promptTokens: result.promptTokens, completionTokens: result.completionTokens };
  });
  const classified = await classify(evidence);
  const route = routeQwenDecision({
    parsed: classified.parsed,
    sufficiency,
    languageGroup,
    matrix: deps.matrix ?? loadQwenValidationMatrix(),
  });
  await record({
    ...base,
    status: classified.parsed?.status || 'UNCERTAIN',
    primaryFocus: classified.parsed?.primaryFocus || null,
    financeSignals: classified.parsed?.financeSignals || [],
    counterSignals: classified.parsed?.counterSignals || [],
    citedRefs: classified.parsed?.citedRefs || [],
    rawConfidence: classified.parsed?.confidence,
    sufficiencyTier: sufficiency.tier,
    languageGroup,
    contentType: contentTypeOf(classified.parsed?.primaryFocus),
    stratumKey: route.stratumKey,
    routeAction: route.action,
    latencyMs: classified.latencyMs,
    promptTokens: classified.promptTokens,
    completionTokens: classified.completionTokens,
  });
  return route;
}

function readLoad1(): number {
  try {
    const first = readFileSync('/proc/loadavg', 'utf8').split(/\s+/)[0];
    const parsed = Number(first);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

async function discoveryPendingCount(): Promise<number> {
  const db = await getDb();
  const res = await db.query(
    `SELECT count(*)::int AS n FROM jobs
     WHERE status='PENDING' AND type IN ('SEARCH_YOUTUBE','VERIFY_CHANNEL_ADMISSION')`,
  );
  return Number(res.rows[0]?.n || 0);
}

export function startQwenLane(): boolean {
  if (String(process.env.QWEN_LANE_ENABLED || '').trim().toLowerCase() !== 'true') return false;
  const workerId = `qwen-lane-${process.pid}`;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const gate = qwenCpuGate({ load1: readLoad1(), discoveryPending: await discoveryPendingCount() });
      if (!gate.allow) {
        console.log(`[QwenLane] CPU gate deferred claim: ${gate.reasons.join(',')}`);
      } else {
        const job = await claimNextJob(workerId, [QWEN_CLASSIFY_JOB_TYPE]);
        if (job) {
          const heartbeat = setInterval(() => { heartbeatJob(job.id, workerId).catch(() => undefined); }, 60_000);
          try {
            await processQwenClassifyJob(job);
            await completeJob(job.id);
          } catch (error) {
            await failJob(job.id, error).catch(() => undefined);
          } finally {
            clearInterval(heartbeat);
          }
        }
      }
    } catch (error) {
      console.warn('[QwenLane] tick failed:', error instanceof Error ? error.message : String(error));
    }
    if (!stopped) setTimeout(() => { void tick(); }, 5000).unref?.();
  };
  void tick();
  return true;
}

export async function enqueueQwenClassification(channelId: string, reason = 'parked_projection'): Promise<string | null> {
  const day = new Date().toISOString().slice(0, 10);
  const job = await enqueueJob(QWEN_CLASSIFY_JOB_TYPE, { channelId, reason }, {
    priority: QWEN_CLASSIFY_PRIORITY,
    maxAttempts: 2,
    idempotencyKey: `qwen-classify:${channelId}:${day}`,
    preventReopen: true,
  });
  return job?.id || null;
}
