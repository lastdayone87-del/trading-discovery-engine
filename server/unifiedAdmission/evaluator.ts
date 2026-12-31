import { getDb } from '../db';
import { safeJsonStringify } from '../channelAdmission/store';
import type { SemanticCitation } from '../channelAdmission/types';
import type {
  CanonicalEvidenceSnapshot,
  UnifiedAdmissionMetrics,
  UnifiedDecision,
  UnifiedEvaluation,
  UnifiedEvaluationDeps,
  UnifiedEvidenceInput,
} from './types';
import { UNIFIED_ADMISSION_POLICY_VERSION, UNIFIED_ADMISSION_PROMPT_VERSION } from './types';
import {
  canonicalEvidenceSnapshot,
  extractUnifiedCitations,
  hasUnifiedCreatorEvidence,
  renderUnifiedEvidenceText,
  unifiedEvidenceChecksum,
} from './evidence';
import { callDecision2, type UnifiedCallLogger } from './decision2';
import { callGlyph, glyphConfigured } from './glyph';
import { unifiedTerminalNegativeCoverage } from './classification';
import { applyGlyphSecondOpinion, decideUnifiedPolicy, glyphSecondOpinionEnabled, unifiedLaneEnabled } from './policy';

let evaluationRequests = 0;
let evaluationCacheHits = 0;

function evaluationKey(channelId: string, checksum: string): string {
  // The prompt version is part of the identity: a prompt revision must never
  // reuse a verdict produced by the previous prompt for the same evidence.
  return `${channelId}:${checksum}:${UNIFIED_ADMISSION_POLICY_VERSION}:${UNIFIED_ADMISSION_PROMPT_VERSION}`;
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mapEvaluationRow(row: any, reused: boolean): UnifiedEvaluation {
  return {
    evaluationKey: String(row.evaluation_key),
    channelId: String(row.channel_id),
    evidenceChecksum: String(row.evidence_checksum),
    policyVersion: String(row.policy_version),
    promptVersion: String(row.prompt_version || UNIFIED_ADMISSION_PROMPT_VERSION),
    decision: String(row.decision) as UnifiedDecision,
    source: row.decision_source,
    model: String(row.model || ''),
    provider: String(row.provider || ''),
    probability: num(row.probability),
    activityProbability: num(row.activity_probability),
    citations: Array.isArray(row.citations) ? row.citations as SemanticCitation[] : [],
    reasonCodes: Array.isArray(row.reason_codes) ? row.reason_codes.map(String) : [],
    secondOpinion: row.second_opinion || null,
    evidenceSnapshot: (row.evidence_snapshot || {}) as CanonicalEvidenceSnapshot,
    latencyMs: num(row.latency_ms),
    inputTokens: row.input_tokens == null ? null : num(row.input_tokens),
    outputTokens: row.output_tokens == null ? null : num(row.output_tokens),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    reused,
  };
}

async function readEvaluationRow(key: string): Promise<UnifiedEvaluation | null> {
  const db = await getDb();
  const result = await db.query(
    `SELECT * FROM unified_admission_evaluations WHERE evaluation_key=$1 LIMIT 1`,
    [key],
  );
  return result.rows[0] ? mapEvaluationRow(result.rows[0], true) : null;
}

async function writeEvaluationRow(evaluation: UnifiedEvaluation): Promise<void> {
  const db = await getDb();
  await db.query(
    `INSERT INTO unified_admission_evaluations(
       evaluation_key,channel_id,evidence_checksum,policy_version,decision,decision_source,model,provider,
       probability,activity_probability,citations,reason_codes,second_opinion,evidence_snapshot,prompt_version,
       latency_ms,input_tokens,output_tokens
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17,$18)
     ON CONFLICT (evaluation_key) DO NOTHING`,
    [
      evaluation.evaluationKey,
      evaluation.channelId,
      evaluation.evidenceChecksum,
      evaluation.policyVersion,
      evaluation.decision,
      evaluation.source,
      evaluation.model,
      evaluation.provider,
      evaluation.probability,
      evaluation.activityProbability,
      safeJsonStringify(evaluation.citations),
      safeJsonStringify(evaluation.reasonCodes),
      evaluation.secondOpinion ? safeJsonStringify(evaluation.secondOpinion) : null,
      safeJsonStringify(evaluation.evidenceSnapshot),
      evaluation.promptVersion,
      Math.round(evaluation.latencyMs),
      evaluation.inputTokens == null ? null : Math.round(evaluation.inputTokens),
      evaluation.outputTokens == null ? null : Math.round(evaluation.outputTokens),
    ],
  );
}

export function dailyCap(env: NodeJS.ProcessEnv): number | null {
  const raw = String(env.UNIFIED_ADMISSION_DAILY_CALL_CAP || '').trim()
    || String(env.ADMISSION_SEMANTIC_DAILY_CALL_CAP || '').trim();
  if (!raw) return null;
  const configured = Number(raw);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : null;
}

/**
 * True ONLY when an explicit UNIFIED_ADMISSION_DAILY_CALL_CAP (or legacy
 * ADMISSION_SEMANTIC_DAILY_CALL_CAP) override is set AND today's charged calls
 * have reached it. With no override set, capacity scales purely by actual
 * per-key exhaustion across all configured provider routes.
 * Failed Glyph calls (403/errors) never count against the budget.
 * Read errors propagate so the caller can fail closed when a cap IS set.
 */
const DAILY_BUDGET_COUNT_SQL = `SELECT COUNT(*)::int AS used FROM semantic_admission_model_calls
  WHERE created_at >= date_trunc('day', now())
    AND (
      ((request_metadata->>'budgetCharged') IS DISTINCT FROM 'false' AND (provider <> 'freeai' OR outcome = 'SUCCESS'))
      OR (provider = 'freeai' AND outcome = 'IN_PROGRESS' AND created_at >= now() - interval '5 minutes')
    )`;

export async function unifiedDailyBudgetExhausted(
  env: NodeJS.ProcessEnv = process.env,
  countUsed?: () => Promise<number>,
): Promise<boolean> {
  const cap = dailyCap(env);
  if (cap === null) return false;
  let used: number;
  if (countUsed) {
    used = await countUsed();
  } else {
    const db = await getDb();
    const result = await db.query(DAILY_BUDGET_COUNT_SQL);
    used = Number(result.rows[0]?.used || 0);
  }
  return used >= cap;
}

async function reserveModelCall(input: {
  role: 'PRIMARY' | 'SECOND';
  provider: string;
  model: string;
  channelId: string;
  evidenceChecksum: string;
  requestMetadata: Record<string, unknown>;
}): Promise<string | null> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Only enforce a global daily call cap when an operator explicitly sets
    // UNIFIED_ADMISSION_DAILY_CALL_CAP / ADMISSION_SEMANTIC_DAILY_CALL_CAP.
    // By default, capacity scales purely by actual per-key exhaustion.
    const cap = dailyCap(process.env);
    const budgetCharged = input.requestMetadata?.budgetCharged !== false;
    if (cap !== null && (budgetCharged || input.provider === 'freeai')) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('semantic_admission_model_budget'))`);
      const count = await client.query(DAILY_BUDGET_COUNT_SQL);
      if (Number(count.rows[0]?.used || 0) >= cap) {
        await client.query('ROLLBACK');
        return null;
      }
    }
    const inserted = await client.query(
      `INSERT INTO semantic_admission_model_calls(
         role,provider,model,channel_id,evidence_hash,outcome,request_metadata
       ) VALUES($1,$2,$3,$4,$5,'IN_PROGRESS',$6::jsonb)
       RETURNING id`,
      [
        input.role,
        input.provider,
        input.model,
        input.channelId,
        input.evidenceChecksum,
        safeJsonStringify(input.requestMetadata || {}),
      ],
    );
    await client.query('COMMIT');
    return inserted.rows[0]?.id ? String(inserted.rows[0].id) : null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function completeModelCall(input: {
  id: string;
  outcome: 'SUCCESS' | 'ERROR' | 'RATE_LIMITED' | 'SKIPPED';
  latencyMs: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  errorCode?: string | null;
}, dbOverride?: { query: (text: string, values?: unknown[]) => Promise<unknown> }): Promise<void> {
  const db = dbOverride ?? await getDb();
  // Glyph reserves a provisional budgetCharged=true slot under the advisory
  // lock so concurrent calls cannot exceed an explicit cap; any non-SUCCESS
  // outcome releases the slot by setting budgetCharged=false.
  await db.query(
    `UPDATE semantic_admission_model_calls
        SET outcome=$2,
            latency_ms=$3,
            input_tokens=$4,
            output_tokens=$5,
            error_code=$6,
            request_metadata=CASE
              WHEN provider='freeai' AND $2='SUCCESS'
                THEN COALESCE(request_metadata,'{}'::jsonb) || '{"budgetCharged":true}'::jsonb
              WHEN provider='freeai' AND $2<>'SUCCESS'
                THEN COALESCE(request_metadata,'{}'::jsonb) || '{"budgetCharged":false}'::jsonb
              WHEN provider='gemini' AND $6='DECISION2_HTTP_401'
                THEN COALESCE(request_metadata,'{}'::jsonb) || '{"budgetCharged":false}'::jsonb
              ELSE request_metadata
            END
      WHERE id=$1`,
    [
      input.id,
      input.outcome,
      Math.max(0, Math.round(input.latencyMs)),
      input.inputTokens == null ? null : Math.round(input.inputTokens),
      input.outputTokens == null ? null : Math.round(input.outputTokens),
      input.errorCode || null,
    ],
  );
}

const defaultLogger: UnifiedCallLogger = {
  reserve: reserveModelCall,
  complete: completeModelCall,
};

function ephemeralEvaluation(input: {
  channelId: string;
  checksum: string;
  snapshot: CanonicalEvidenceSnapshot;
  decision: UnifiedDecision;
  source: 'GEMINI_DECISION_2' | 'GLYPH_CLUSTER';
  probability: number;
  activityProbability: number;
  reasonCodes: string[];
  secondOpinion?: UnifiedEvaluation['secondOpinion'];
  latencyMs?: number;
}): UnifiedEvaluation {
  return {
    evaluationKey: evaluationKey(input.channelId, input.checksum),
    channelId: input.channelId,
    evidenceChecksum: input.checksum,
    policyVersion: UNIFIED_ADMISSION_POLICY_VERSION,
    promptVersion: UNIFIED_ADMISSION_PROMPT_VERSION,
    decision: input.decision,
    source: input.source,
    model: input.source === 'GEMINI_DECISION_2' ? 'gemini-decision-2' : 'cheaperinference/glyph-cluster',
    provider: input.source === 'GEMINI_DECISION_2' ? 'gemini' : 'freeai',
    probability: input.probability,
    activityProbability: input.activityProbability,
    citations: [],
    reasonCodes: input.reasonCodes,
    secondOpinion: input.secondOpinion ?? null,
    evidenceSnapshot: input.snapshot,
    latencyMs: input.latencyMs ?? 0,
    inputTokens: null,
    outputTokens: null,
    createdAt: new Date().toISOString(),
    reused: false,
  };
}

/**
 * The single semantic evaluator. Admission calls it before deciding; a later
 * Classification pass with the same evidence checksum reuses the persisted
 * row instead of spending another model call. Changed evidence has a different
 * checksum and therefore earns a new evaluation.
 */
const inFlightEvaluations = new Map<string, Promise<UnifiedEvaluation | null>>();

/**
 * Public entry point with per-checksum in-flight deduplication: concurrent
 * Admission/Classification passes for the same evidence share one provider
 * evaluation instead of double-spending and racing the persisted row.
 */
export async function evaluateUnifiedAdmission(input: {
  channelId: string;
  evidence: UnifiedEvidenceInput;
  deps?: UnifiedEvaluationDeps;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): Promise<UnifiedEvaluation | null> {
  const env = input.env || process.env;
  if (!unifiedLaneEnabled(env)) return null;
  const dedupKey = evaluationKey(
    input.channelId,
    unifiedEvidenceChecksum(canonicalEvidenceSnapshot(input.evidence)),
  );
  const pending = inFlightEvaluations.get(dedupKey);
  if (pending) {
    const shared = await pending;
    return shared ? { ...shared, reused: true } : shared;
  }
  const promise = evaluateUnifiedAdmissionInner(input);
  inFlightEvaluations.set(dedupKey, promise);
  try {
    return await promise;
  } finally {
    inFlightEvaluations.delete(dedupKey);
  }
}

async function evaluateUnifiedAdmissionInner(input: {
  channelId: string;
  evidence: UnifiedEvidenceInput;
  deps?: UnifiedEvaluationDeps;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): Promise<UnifiedEvaluation | null> {
  const env = input.env || process.env;
  if (!unifiedLaneEnabled(env)) return null;
  evaluationRequests += 1;
  const now = input.now || Date.now;
  const snapshot = canonicalEvidenceSnapshot(input.evidence);
  const checksum = unifiedEvidenceChecksum(snapshot);
  const key = evaluationKey(input.channelId, checksum);
  const deps = input.deps || {};
  const read = deps.readEvaluation || readEvaluationRow;
  const write = deps.writeEvaluation || writeEvaluationRow;
  const logger: UnifiedCallLogger = {
    reserve: deps.reserveModelCall || reserveModelCall,
    complete: deps.completeModelCall || completeModelCall,
  };

  const cached = await read(key).catch(error => {
    console.warn(`[UnifiedAdmission] evaluation cache read failed for ${input.channelId}:`, error instanceof Error ? error.message : String(error));
    return null;
  });
  if (cached) {
    evaluationCacheHits += 1;
    return { ...cached, reused: true };
  }

  if (!hasUnifiedCreatorEvidence(snapshot)) {
    return ephemeralEvaluation({
      channelId: input.channelId,
      checksum,
      snapshot,
      decision: 'UNCERTAIN',
      source: 'GEMINI_DECISION_2',
      probability: 0,
      activityProbability: 0,
      reasonCodes: ['NO_CREATOR_EVIDENCE', 'SEMANTIC_HOLD'],
    });
  }

  const text = renderUnifiedEvidenceText(snapshot);
  const primary = deps.callDecision2
    ? await deps.callDecision2({ text, channelId: input.channelId, checksum })
    : await callDecision2({ text, channelId: input.channelId, checksum, logger, env, now });

  if ('errorCode' in primary) {
    // Provider exhaustion/unavailability is an explicit HOLD. It is not
    // persisted as an evaluation, so a later attempt can still succeed when
    // the provider recovers.
    console.warn(JSON.stringify({
      event: 'unified_admission_primary_unavailable',
      channelId: input.channelId,
      evidenceChecksum: checksum,
      errorCode: primary.errorCode,
      timestamp: new Date().toISOString(),
    }));
    // Only RETRYABLE failures are provider unavailability (bounded retry /
    // deferral downstream). A permanent request failure (e.g. HTTP 400,
    // retryable=false) emits its own code WITHOUT DECISION2_UNAVAILABLE, so
    // consumers hold it as plain uncertainty instead of scheduling repeated
    // retries for a request that will never succeed unchanged.
    const retryableUnavailable = primary.retryable === true;
    return ephemeralEvaluation({
      channelId: input.channelId,
      checksum,
      snapshot,
      decision: 'UNCERTAIN',
      source: 'GEMINI_DECISION_2',
      probability: 0,
      activityProbability: 0,
      reasonCodes: [
        ...(retryableUnavailable ? ['DECISION2_UNAVAILABLE', 'NO_AUTO_ADMIT_ON_PROVIDER_EXHAUSTION'] : []),
        primary.errorCode,
        'SEMANTIC_HOLD',
      ],
      latencyMs: primary.latencyMs,
    });
  }

  const policy = decideUnifiedPolicy(primary);
  let decision = policy.decision;
  const reasonCodes = [...policy.reasonCodes];
  let secondOpinion: UnifiedEvaluation['secondOpinion'] = null;

  if (decision === 'UNCERTAIN' && glyphSecondOpinionEnabled(env)) {
    const glyph = deps.callGlyph
      ? await deps.callGlyph({ text, channelId: input.channelId, checksum })
      : await callGlyph({ text, channelId: input.channelId, checksum, logger, env, now });
    // Standalone shadow record (log-only, never influences the decision):
    // captures what Glyph WOULD decide on its own so a future promotion
    // can be evaluated on precision/recall/false-admissions. Authority is
    // unchanged — second opinion only, under existing conditions.
    if (!('errorCode' in glyph)) {
      console.log(JSON.stringify({
        event: 'glyph_shadow_evaluation',
        channelId: input.channelId,
        evidenceChecksum: checksum,
        model: glyph.model,
        probability: glyph.probability,
        label: (glyph.raw as { label?: unknown } | undefined)?.label ?? null,
        decision2Probability: primary.probability,
        decision2Decision: policy.decision,
        timestamp: new Date().toISOString(),
      }));
    }
    if ('errorCode' in glyph) {
      secondOpinion = applyGlyphSecondOpinion(primary, null, glyph.errorCode);
      // Persist the failure as its own reason code so Admission/Classification
      // can recognize a failed CONFIGURED second opinion as a bounded
      // provider retry (retryable failures only) instead of parking the
      // candidate as permanent evidence ambiguity. Without this the hold
      // has no scheduled retry and stays parked until a rediscovery.
      if (secondOpinion && glyph.retryable) {
        secondOpinion = { ...secondOpinion, reasonCodes: [...secondOpinion.reasonCodes, `GLYPH_UNAVAILABLE:${glyph.errorCode}`] };
        reasonCodes.push(`GLYPH_UNAVAILABLE:${glyph.errorCode}`);
      }
    } else {
      secondOpinion = applyGlyphSecondOpinion(primary, {
        probability: glyph.probability,
        model: glyph.model,
        latencyMs: glyph.latencyMs,
      });
    }
    if (secondOpinion) {
      reasonCodes.push(...secondOpinion.reasonCodes);
      if (secondOpinion.decision !== 'UNCERTAIN') decision = secondOpinion.decision;
    }
  } else if (decision === 'UNCERTAIN') {
    const configured = glyphConfigured(env);
    reasonCodes.push(configured ? 'GLYPH_SECOND_OPINION_DISABLED' : 'GLYPH_SECOND_OPINION_SKIPPED_NOT_CONFIGURED');
  }

  const citations = decision === 'REJECT'
    ? extractUnifiedCitations(snapshot, 'UNRELATED')
    : decision === 'ADMIT'
      ? extractUnifiedCitations(snapshot, 'TRADING')
      : extractUnifiedCitations(snapshot, 'TRADING').slice(0, 3);

  const evaluationSource = secondOpinion?.decision === decision && decision !== 'UNCERTAIN' && secondOpinion?.source === 'GLYPH_CLUSTER'
    ? 'GLYPH_CLUSTER'
    : primary.source;
  const evaluation: UnifiedEvaluation = {
    evaluationKey: key,
    channelId: input.channelId,
    evidenceChecksum: checksum,
    policyVersion: UNIFIED_ADMISSION_POLICY_VERSION,
    promptVersion: UNIFIED_ADMISSION_PROMPT_VERSION,
    decision,
    source: evaluationSource,
    model: evaluationSource === 'GLYPH_CLUSTER' && secondOpinion ? secondOpinion.model : primary.model,
    provider: evaluationSource === 'GLYPH_CLUSTER' ? 'freeai' : primary.provider,
    probability: evaluationSource === 'GLYPH_CLUSTER' && secondOpinion ? secondOpinion.probability : primary.probability,
    activityProbability: primary.activityProbability,
    citations,
    reasonCodes: [...new Set(reasonCodes)],
    secondOpinion,
    evidenceSnapshot: snapshot,
    latencyMs: primary.latencyMs + (secondOpinion?.latencyMs || 0),
    inputTokens: primary.inputTokens,
    outputTokens: primary.outputTokens,
    createdAt: new Date(now()).toISOString(),
    reused: false,
  };
  // An UNCERTAIN verdict that leaned on an absent or failed second opinion
  // stays ephemeral: persisting it would pin this checksum to HOLD forever,
  // so a later Glyph recovery (or key provisioning) could never resolve it.
  // A decisive verdict with no relevance-bearing creator citation is likewise
  // an unauditable hold (Admission and Classification both treat it as
  // UNCERTAIN), so it must not be cached as a reusable decisive evaluation.
  // A REJECT additionally needs terminal-negative coverage (>=2 independent
  // sources): thinner rejection evidence is a hold on both consumers, so it
  // must not be persisted as a reusable terminal verdict either.
  // Decisive cited verdicts and glyph-answered uncertainties persist normally.
  const persistEvaluation = (decision === 'ADMIT' && citations.length > 0)
    || (decision === 'REJECT' && unifiedTerminalNegativeCoverage(citations))
    || (decision === 'UNCERTAIN' && Boolean(secondOpinion && !secondOpinion.errorCode));
  let result = evaluation;
  if (persistEvaluation) {
    await write(evaluation).catch(error => {
      console.warn(`[UnifiedAdmission] evaluation persist failed for ${input.channelId}:`, error instanceof Error ? error.message : String(error));
    });
    // A concurrent caller in another process may have persisted first (the
    // insert is ON CONFLICT DO NOTHING). Return the persisted row so
    // Admission and Classification can never act on divergent verdicts for
    // the same evidence checksum.
    const persisted = await read(key).catch(() => null);
    if (persisted) result = { ...persisted, reused: true };
  }
  console.log(JSON.stringify({
    event: 'unified_admission_evaluation',
    channelId: result.channelId,
    evidenceChecksum: result.evidenceChecksum,
    decision: result.decision,
    source: result.source,
    model: result.model,
    probability: result.probability,
    activityProbability: result.activityProbability,
    secondaryDecision: result.secondOpinion?.decision || null,
    reasonCodes: result.reasonCodes,
    latencyMs: result.latencyMs,
    reused: result.reused,
  }));
  return result;
}

/** Classification-side lookup: no provider call, no cache write. */
export async function findUnifiedEvaluation(channelId: string, checksum: string): Promise<UnifiedEvaluation | null> {
  return readEvaluationRow(evaluationKey(channelId, checksum)).catch(() => null);
}

export async function getUnifiedAdmissionMetrics(hours = 24): Promise<UnifiedAdmissionMetrics> {
  const db = await getDb();
  const bounded = Math.min(Math.max(Math.floor(Number(hours) || 24), 1), 24 * 30);
  const [evaluations, calls] = await Promise.all([
    db.query(
      `SELECT decision, decision_source, COUNT(*)::int AS n, ROUND(AVG(latency_ms))::int AS avg_latency
         FROM unified_admission_evaluations
        WHERE created_at >= now() - ($1::int * interval '1 hour')
        GROUP BY decision, decision_source`,
      [bounded],
    ),
    db.query(
      `SELECT COUNT(*) FILTER (WHERE outcome IN ('ERROR','RATE_LIMITED'))::int AS errors
         FROM semantic_admission_model_calls
        WHERE created_at >= now() - ($1::int * interval '1 hour')`,
      [bounded],
    ),
  ]);
  const decisions: Record<string, number> = {};
  const sources: Record<string, number> = {};
  let total = 0;
  let latencyWeighted = 0;
  for (const row of evaluations.rows) {
    const count = Number(row.n || 0);
    total += count;
    decisions[String(row.decision)] = (decisions[String(row.decision)] || 0) + count;
    sources[String(row.decision_source)] = (sources[String(row.decision_source)] || 0) + count;
    latencyWeighted += count * Number(row.avg_latency || 0);
  }
  return {
    windowHours: bounded,
    total,
    decisions,
    sources,
    errors: Number(calls.rows[0]?.errors || 0),
    // Process-local reuse counter: every cache hit is also visible in the
    // structured `unified_admission_evaluation` logs.
    reused: evaluationCacheHits,
    requests: evaluationRequests,
    averageLatencyMs: total > 0 ? Math.round(latencyWeighted / total) : null,
  };
}
