import { createHash } from 'node:crypto';

/** Replace unpaired UTF-16 surrogates so JSON.stringify never emits invalid Postgres JSONB escapes. */
export function sanitizeLoneSurrogates(value: string): string {
  return String(value ?? '').replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  );
}

/** Truncate text safely without splitting UTF-16 surrogate pairs. */
export function safeSliceText(value: unknown, max: number): string {
  const clean = sanitizeLoneSurrogates(String(value ?? ''));
  if (clean.length <= max) return clean;
  let end = Math.max(0, max);
  if (end > 0) {
    const code = clean.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return clean.slice(0, end);
}

/** JSON.stringify that strips/replaces lone UTF-16 surrogates in nested string values. */
export function safeJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'string' ? sanitizeLoneSurrogates(v) : v));
}
import { enqueueJob, getAppSetting, getDb } from '../db';
import type {
  AdmissionCandidateInput,
  AdmissionDecision,
  AdmissionEvidence,
  AdmissionMode,
  AdmissionStatus,
  SemanticJudgment,
} from './types';
import { ADMISSION_POLICY_VERSION } from './policy';
import { resolvePreChannelAdmissionQuotaOrigin } from '../quotaOrigin';

type AdmissionQueryable = {
  query: (text: string, values?: any[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
};

export interface AdmissionCandidateRow {
  id: string;
  candidate_key: string;
  channel_id: string;
  channel_name: string;
  youtube_url: string;
  source: string;
  query_id: number | null;
  query_run_id: string | null;
  job_id: string | null;
  page_number: number | null;
  result_rank: number | null;
  target_country: string | null;
  matched_document: Record<string, unknown>;
  raw_observation: Record<string, unknown>;
  declared_language: string | null;
  status: AdmissionStatus;
  decision: AdmissionDecision | null;
  reason_codes: string[];
  evidence_snapshot: AdmissionEvidence | null;
  evidence_hash: string | null;
  semantic_output: SemanticJudgment | null;
  semantic_model: string | null;
  attempts: number;
  next_check_at: string | null;
  expires_at: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

export function admissionCandidateKey(channelId: string): string {
  return `admission:${channelId}:v1`;
}

export function admissionModeFromOverrides(envValue: unknown, settingValue: unknown): AdmissionMode {
  const env = String(envValue || '').trim().toUpperCase();
  // An explicit process override always wins. Unrecognized values fail
  // closed instead of silently inheriting an ACTIVE database setting.
  if (env) return env === 'ACTIVE' || env === 'ON' ? 'ACTIVE' : 'OFF';
  const setting = String(settingValue || '').trim().toUpperCase();
  // Only an explicit enablement activates the gate. A typo or unknown value
  // must not silently divert production discovery.
  return setting === 'ACTIVE' || setting === 'ON' ? 'ACTIVE' : 'OFF';
}

export async function getAdmissionMode(): Promise<AdmissionMode> {
  if (String(process.env.CHANNEL_ADMISSION_MODE || '').trim()) {
    return admissionModeFromOverrides(process.env.CHANNEL_ADMISSION_MODE, null);
  }
  try {
    return admissionModeFromOverrides(null, await getAppSetting('channel_admission_mode', 'OFF'));
  } catch {
    return 'OFF';
  }
}

function mapRow(row: any): AdmissionCandidateRow {
  return {
    ...row,
    reason_codes: Array.isArray(row.reason_codes) ? row.reason_codes : [],
    matched_document: row.matched_document || {},
    raw_observation: row.raw_observation || {},
  } as AdmissionCandidateRow;
}

export async function findAdmissionCandidate(channelId: string, client?: any): Promise<AdmissionCandidateRow | null> {
  const db = client || await getDb();
  const result = await db.query(
    `SELECT * FROM semantic_admission_candidates WHERE candidate_key=$1 LIMIT 1`,
    [admissionCandidateKey(channelId)],
  );
  return result.rows[0] ? mapRow(result.rows[0]) : null;
}

export async function upsertAdmissionCandidate(input: AdmissionCandidateInput): Promise<AdmissionCandidateRow> {
  const db = await getDb();
  const matchedDocument = input.candidate.matchedDocument || {};
  const rawObservation = {
    channelName: input.candidate.channelName,
    youtubeUrl: input.candidate.youtubeUrl,
    locationTag: input.candidate.locationTag || null,
    description: input.candidate.description || '',
    videoTitles: input.candidate.videoTitles || [],
    videoDescriptions: input.candidate.videoDescriptions || [],
    quotaOrigin: resolvePreChannelAdmissionQuotaOrigin(input.candidate.quotaOrigin),
    matchedDocument,
    relationshipProvenance: input.candidate.relationshipProvenance || null,
  };
  const result = await db.query(
    `INSERT INTO semantic_admission_candidates(
       candidate_key,channel_id,channel_name,youtube_url,source,query_id,query_run_id,job_id,
       page_number,result_rank,target_country,matched_document,raw_observation,declared_language,status,attempts
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,'PENDING',0)
     ON CONFLICT (candidate_key) DO UPDATE SET
       channel_name=EXCLUDED.channel_name,
       youtube_url=EXCLUDED.youtube_url,
       source=EXCLUDED.source,
       query_id=COALESCE(EXCLUDED.query_id,semantic_admission_candidates.query_id),
       query_run_id=COALESCE(EXCLUDED.query_run_id,semantic_admission_candidates.query_run_id),
       job_id=COALESCE(EXCLUDED.job_id,semantic_admission_candidates.job_id),
       page_number=COALESCE(EXCLUDED.page_number,semantic_admission_candidates.page_number),
       result_rank=COALESCE(EXCLUDED.result_rank,semantic_admission_candidates.result_rank),
       target_country=COALESCE(EXCLUDED.target_country,semantic_admission_candidates.target_country),
       matched_document=EXCLUDED.matched_document,
       raw_observation=CASE
         WHEN semantic_admission_candidates.raw_observation->>'quotaOrigin'='PROBE'
           OR EXCLUDED.raw_observation->>'quotaOrigin'='PROBE'
           THEN jsonb_set(
             CASE
               WHEN semantic_admission_candidates.raw_observation ? 'relationshipProvenance'
                 AND (EXCLUDED.raw_observation->'relationshipProvenance' IS NULL OR EXCLUDED.raw_observation->'relationshipProvenance' = 'null'::jsonb)
                 THEN jsonb_set(EXCLUDED.raw_observation,'{relationshipProvenance}',semantic_admission_candidates.raw_observation->'relationshipProvenance',true)
               ELSE EXCLUDED.raw_observation
             END,
             '{quotaOrigin}','"PROBE"'::jsonb,true
           )
         ELSE CASE
           WHEN semantic_admission_candidates.raw_observation ? 'relationshipProvenance'
             AND (EXCLUDED.raw_observation->'relationshipProvenance' IS NULL OR EXCLUDED.raw_observation->'relationshipProvenance' = 'null'::jsonb)
             THEN jsonb_set(EXCLUDED.raw_observation,'{relationshipProvenance}',semantic_admission_candidates.raw_observation->'relationshipProvenance',true)
           ELSE EXCLUDED.raw_observation
         END
       END,
       declared_language=COALESCE(EXCLUDED.declared_language,semantic_admission_candidates.declared_language),
       status=CASE
         WHEN semantic_admission_candidates.status IN ('REJECTED_UNRELATED','REJECTED_COUNTRY','ADMITTED','ADMITTED_AMBIGUOUS','EXPIRED_MISSING_EVIDENCE','SKIPPED_LOW_AUDIENCE','NEEDS_REVIEW')
           THEN semantic_admission_candidates.status
         -- Evidence/provider holds survive rediscovery (including a semantic
         -- hold with no scheduled retry); only a terminal outcome or an
         -- active job changes them. Resetting a hold to PENDING would make
         -- the completed initial verification job key block re-verification.
         WHEN semantic_admission_candidates.status IN ('WAITING_EVIDENCE','PROVIDER_DEFERRED')
           THEN semantic_admission_candidates.status
         ELSE 'PENDING'
       END,
       next_check_at=CASE
         WHEN semantic_admission_candidates.status IN ('WAITING_EVIDENCE','PROVIDER_DEFERRED')
           AND semantic_admission_candidates.next_check_at IS NOT NULL
           AND semantic_admission_candidates.next_check_at > now()
           THEN semantic_admission_candidates.next_check_at
         ELSE NULL
       END,
       updated_at=now()
     RETURNING *`,
    [
      admissionCandidateKey(input.candidate.channelId), input.candidate.channelId, input.candidate.channelName,
      input.candidate.youtubeUrl, input.source, input.queryId || null, input.queryRunId || null,
      input.discoveryJobId || null, input.pageNumber || null, input.resultRank || null,
      input.targetCountry, safeJsonStringify(matchedDocument), safeJsonStringify(rawObservation),
      input.candidate.detectedLanguages?.[0]?.language || null,
    ],
  );
  const mapped = mapRow(result.rows[0]);
  if (input.queryRunId) {
    // A missing sighting makes the page/run outcome counts undercount and can
    // prevent the query guard from stopping a contaminated run. Let the caller
    // retry the candidate instead of silently continuing.
    await db.query(
      `INSERT INTO semantic_admission_sightings(candidate_id,query_run_id,page_number,result_rank,matched_document)
       VALUES($1,$2,$3,$4,$5::jsonb)`,
      [mapped.id, input.queryRunId, input.pageNumber || null, input.resultRank || null, safeJsonStringify(matchedDocument)],
    );
  }
  return mapped;
}

export async function hasActiveAdmissionJob(channelId: string, client?: AdmissionQueryable): Promise<boolean> {
  const db = client || await getDb();
  const result = await db.query(
    `SELECT 1 FROM jobs
      WHERE type='VERIFY_CHANNEL_ADMISSION'
        AND status IN ('PENDING','PROCESSING')
        AND payload->>'channelId'=$1
      LIMIT 1`,
    [channelId],
  );
  return Boolean(result.rowCount);
}

export const ADMISSION_VERIFICATION_PRIORITY = 40;

/** Admission retries inherit the protected priority even when a route-derived
 * priority is lower; higher explicit priorities remain allowed. */
export function admissionVerificationPriority(priority?: number | null): number {
  return Math.max(priority ?? 0, ADMISSION_VERIFICATION_PRIORITY);
}

/**
 * Re-enqueue verification for a rediscovered candidate. A held candidate
 * (semantic uncertainty or provider wait with no scheduled retry) has a
 * COMPLETED initial `admission:<channel>:v1` job; the normal enqueue refuses
 * to reopen it and would strand the candidate in PENDING forever. When the
 * ordinary attempt is blocked, enqueue one fresh rediscovery job.
 *
 * The fallback key is deterministic per (channel, attempt, observed
 * evidence fingerprint) rather than timestamped: simultaneous
 * rediscoveries of the same held candidate converge on one job row instead
 * of racing into duplicates, while genuinely new evidence (or a later held
 * round at a higher attempt) earns a fresh verification. Evidence retries
 * key on the candidate attempt count (row.attempts+1); provider-deferred
 * retries — which never advance row.attempts — key on the in-flight job's
 * durable attempt (jobAttempt+1, worker-threaded) so a rediscovery job
 * deferring again cannot reproduce its own key. Callers still check
 * hasActiveAdmissionJob first.
 */
export async function enqueueAdmissionRediscoveryVerification(input: {
  candidate: AdmissionCandidateInput;
  row: Pick<AdmissionCandidateRow, 'channel_id' | 'status' | 'attempts' | 'next_check_at'>;
  /**
   * Durable attempt of the job currently being processed, when called from
   * the verification worker. Provider deferrals do not advance the
   * candidate attempt counter, so a PROVIDER_DEFERRED fallback keyed on
   * row.attempts alone would reproduce the in-flight job's own rediscovery
   * key and collide with it (queued.id === job.id). Provider-deferred
   * retries therefore follow jobAttempt+1, mirroring
   * nextAdmissionVerificationAttempt in the worker.
   */
  jobAttempt?: number;
  /** Test seam: defaults to the durable admission verification enqueue. */
  enqueue?: typeof enqueueAdmissionVerification;
}): Promise<Awaited<ReturnType<typeof enqueueAdmissionVerification>> | undefined> {
  const { candidate, row } = input;
  const enqueue = input.enqueue || enqueueAdmissionVerification;
  const attempt = row.status === 'PROVIDER_DEFERRED' && input.jobAttempt
    ? Math.max(2, Number(input.jobAttempt) + 1)
    : Math.max(2, Number(row.attempts || 0) + 1);
  const waiting = row.status === 'WAITING_EVIDENCE' || row.status === 'PROVIDER_DEFERRED';
  const nextCheckAt = row.next_check_at && Date.parse(row.next_check_at) > Date.now()
    ? row.next_check_at
    : null;
  const scheduled = waiting && nextCheckAt
    ? {
      runAfter: nextCheckAt,
      attempt,
      retryKind: row.status === 'PROVIDER_DEFERRED' ? 'provider' as const : 'evidence' as const,
    }
    : {};
  const queued = await enqueue({ candidate, ...scheduled });
  if (!queued?.reopen_blocked) return queued;
  const observed = candidate.candidate;
  const evidenceDigest = createHash('sha256')
    .update(safeJsonStringify({
      channelName: sanitizeLoneSurrogates(observed.channelName || ''),
      description: safeSliceText(observed.description || '', 2000),
      videoTitles: (observed.videoTitles || []).slice(0, 20).map(value => sanitizeLoneSurrogates(String(value || ''))),
      videoDescriptions: (observed.videoDescriptions || []).map(value => safeSliceText(value || '', 500)).slice(0, 20),
    }))
    .digest('hex')
    .slice(0, 16);
  return enqueue({
    candidate,
    ...scheduled,
    attempt,
    idempotencyKey: `admission:${row.channel_id}:rediscovery:${attempt}:${evidenceDigest}`,
  });
}

export async function enqueueAdmissionVerification(input: {
  candidate: AdmissionCandidateInput;
  runAfter?: string;
  attempt?: number;
  priority?: number;
  /** Provider waits and evidence retries use disjoint key namespaces. */
  retryKind?: 'evidence' | 'provider';
  /** Explicit key for operator-initiated requeue work. */
  idempotencyKey?: string;
  /** Keep an existing COMPLETED job with this key terminal (returned as-is
   * with reopen_blocked) instead of reopening it to PENDING. Attempt-1
   * enqueues always set this; stable-key handoffs (GLM admission successor)
   * set it explicitly so a later stale retry cannot resurrect a finished
   * verification. FAILED successors remain retryable. */
  preventCompletedReopen?: boolean;
  /** Held-lock client (e.g. GLM per-channel advisory lock): all touches run
   * on it so no fresh pool checkout occurs inside the critical section. */
  clientOverride?: any;
}): Promise<Awaited<ReturnType<typeof enqueueJob>>> {
  const attempt = Math.max(1, input.attempt || 1);
  const retryKind = input.retryKind === 'provider' ? 'provider-retry' : 'retry';
  const key = attempt === 1
    ? admissionCandidateKey(input.candidate.candidate.channelId)
    : `admission:${input.candidate.candidate.channelId}:${retryKind}:${attempt}`;
  const quotaOrigin = resolvePreChannelAdmissionQuotaOrigin(input.candidate.candidate.quotaOrigin);
  return enqueueJob('VERIFY_CHANNEL_ADMISSION', {
    candidateKey: admissionCandidateKey(input.candidate.candidate.channelId),
    channelId: input.candidate.candidate.channelId,
    candidate: { ...input.candidate.candidate, quotaOrigin },
    quotaOrigin,
    targetCountry: input.candidate.targetCountry,
    source: input.candidate.source,
    query: input.candidate.query,
    queryId: input.candidate.queryId,
    queryRunId: input.candidate.queryRunId,
    discoveryJobId: input.candidate.discoveryJobId,
    pageNumber: input.candidate.pageNumber,
    resultRank: input.candidate.resultRank,
    attempt,
  }, {
    priority: admissionVerificationPriority(input.priority),
    maxAttempts: 3,
    idempotencyKey: input.idempotencyKey || key,
    ...(input.runAfter ? { runAfter: input.runAfter } : {}),
    ...(attempt === 1 || input.preventCompletedReopen ? { preventCompletedReopen: true } : {}),
    ...(input.clientOverride ? { clientOverride: input.clientOverride } : {}),
  });
}

interface AdmissionSightingDisposition {
  persisted: boolean;
  funnelOutcome: string;
  countryOutcome: string | null;
  tradingOutcome: string | null;
}

/**
 * Terminal admission outcomes must be projected back onto the original
 * discovery sightings. Page novelty and continuation decisions read
 * channel_sightings.persisted/was_known, not the admission tables; leaving the
 * sighting at persisted=false makes a productive page look empty forever.
 *
 * ADMITTED/ADMITTED_AMBIGUOUS become persisted CLASSIFICATION_PENDING rows so
 * the existing classification reconciliation can later replace the provisional
 * outcome with the real country/trading verdict. Rejections and evidence
 * exhaustion are terminal at admission time and are recorded as such.
 */
const ADMISSION_SIGHTING_DISPOSITIONS: Partial<Record<AdmissionStatus, AdmissionSightingDisposition>> = {
  ADMITTED: { persisted: true, funnelOutcome: 'CLASSIFICATION_PENDING', countryOutcome: null, tradingOutcome: null },
  ADMITTED_AMBIGUOUS: { persisted: true, funnelOutcome: 'CLASSIFICATION_PENDING', countryOutcome: null, tradingOutcome: null },
  REJECTED_COUNTRY: { persisted: false, funnelOutcome: 'COUNTRY_REJECTED', countryOutcome: 'REJECTED', tradingOutcome: 'UNCERTAIN' },
  REJECTED_UNRELATED: { persisted: false, funnelOutcome: 'NON_TRADING', countryOutcome: null, tradingOutcome: 'UNCERTAIN' },
  NEEDS_REVIEW: { persisted: false, funnelOutcome: 'NEEDS_REVIEW', countryOutcome: null, tradingOutcome: 'UNCERTAIN' },
  WAITING_EVIDENCE: { persisted: false, funnelOutcome: 'UNCERTAIN', countryOutcome: null, tradingOutcome: 'UNCERTAIN' },
  EXPIRED_MISSING_EVIDENCE: { persisted: false, funnelOutcome: 'UNCERTAIN', countryOutcome: null, tradingOutcome: 'UNCERTAIN' },
  SKIPPED_LOW_AUDIENCE: { persisted: false, funnelOutcome: 'UNCERTAIN', countryOutcome: null, tradingOutcome: 'UNCERTAIN' },
};

export async function reconcileAdmissionSightings(input: {
  candidateId: string;
  channelId: string;
  status: AdmissionStatus;
  client?: AdmissionQueryable;
}): Promise<number> {
  const disposition = ADMISSION_SIGHTING_DISPOSITIONS[input.status];
  if (!disposition) return 0;
  const db = input.client || await getDb();
  const metadata = {
    admissionStatus: input.status,
    sightingOutcomeSource: 'ADMISSION',
    admissionSightingReconciledAt: new Date().toISOString(),
  };
  const result = await db.query(
    `WITH target AS (
       SELECT id,channel_id
         FROM semantic_admission_candidates
        WHERE id=$1::uuid AND channel_id=$2
     )
     UPDATE channel_sightings cs
        SET persisted=$3,
            funnel_outcome=$4,
            country_outcome=COALESCE($5::text,cs.country_outcome),
            trading_outcome=COALESCE($6::text,cs.trading_outcome),
            metadata=COALESCE(cs.metadata,'{}'::jsonb)||$7::jsonb
       FROM semantic_admission_sightings s, target t
      WHERE s.candidate_id=t.id
        AND cs.query_run_id=s.query_run_id
        AND cs.channel_id=t.channel_id
        AND cs.was_known=false
        AND (
          $3::boolean=false
          OR EXISTS (
            SELECT 1 FROM channels ch
             WHERE ch.channel_id=t.channel_id
               AND ch.admitted_at IS NOT NULL
               AND ch.admission_status IN ('ADMITTED','ADMITTED_AMBIGUOUS')
          )
        )
        -- Terminal classification outcomes are authoritative. Reconciliation
        -- only resolves a still-pending sighting; it must never rewrite a
        -- completed TRADING_CONFIRMED/NON_TRADING/COUNTRY_REJECTED verdict.
        -- NEEDS_REVIEW is admission-owned only when this projection wrote it,
        -- so a later human ADMIT can replace the provisional hold while a
        -- classification-owned NEEDS_REVIEW remains untouched.
        AND (
          cs.funnel_outcome IS NULL
          OR cs.funnel_outcome IN ('CLASSIFICATION_PENDING','UNCERTAIN')
          OR (cs.funnel_outcome='NEEDS_REVIEW' AND cs.metadata->>'sightingOutcomeSource'='ADMISSION')
        )
        AND cs.page_number IS NOT DISTINCT FROM s.page_number
        AND (s.result_rank IS NULL OR cs.result_rank=s.result_rank)`,
    [
      input.candidateId, input.channelId, disposition.persisted,
      disposition.funnelOutcome, disposition.countryOutcome, disposition.tradingOutcome,
      safeJsonStringify(metadata),
    ],
  );
  return result.rowCount || 0;
}

/**
 * Admission verification runs concurrently with page retrieval. A candidate
 * can reach a terminal outcome before the search worker inserts the page's
 * channel_sightings, so the candidate-scoped reconciliation above finds no
 * row and the later insert would stay pending forever. This page-scoped replay
 * runs after sighting insertion (and on saved-page recovery) and applies every
 * already-terminal admission outcome to that page's rows.
 */
export async function replayAdmissionOutcomesForPage(input: {
  queryRunId: string;
  pageNumber: number;
  client?: AdmissionQueryable;
}): Promise<number> {
  const db = input.client || await getDb();
  const reconciledAt = new Date().toISOString();
  const result = await db.query(
    `WITH scoped AS MATERIALIZED (
       SELECT DISTINCT cs.id AS sighting_id,
              c.id AS candidate_id
         FROM channel_sightings cs
         JOIN semantic_admission_sightings s
           ON s.query_run_id=cs.query_run_id
          AND s.page_number IS NOT DISTINCT FROM cs.page_number
          AND (s.result_rank IS NULL OR s.result_rank=cs.result_rank)
         JOIN semantic_admission_candidates c
           ON c.id=s.candidate_id
          AND c.channel_id=cs.channel_id
        WHERE cs.query_run_id=$1
          AND cs.page_number=$2
          AND cs.was_known=false
          AND (
            cs.funnel_outcome IS NULL
            OR cs.funnel_outcome IN ('CLASSIFICATION_PENDING','UNCERTAIN')
            OR (cs.funnel_outcome='NEEDS_REVIEW' AND cs.metadata->>'sightingOutcomeSource'='ADMISSION')
          )
     ),
     locked_candidates AS (
       SELECT c.id,c.status
         FROM semantic_admission_candidates c
        WHERE c.id IN (SELECT candidate_id FROM scoped)
        FOR SHARE
     )
     UPDATE channel_sightings cs
        SET persisted = CASE
              WHEN lc.status IN ('ADMITTED','ADMITTED_AMBIGUOUS') THEN true
              ELSE false
            END,
            funnel_outcome = CASE lc.status
              WHEN 'ADMITTED' THEN 'CLASSIFICATION_PENDING'
              WHEN 'ADMITTED_AMBIGUOUS' THEN 'CLASSIFICATION_PENDING'
              WHEN 'REJECTED_COUNTRY' THEN 'COUNTRY_REJECTED'
              WHEN 'REJECTED_UNRELATED' THEN 'NON_TRADING'
              WHEN 'NEEDS_REVIEW' THEN 'NEEDS_REVIEW'
              ELSE 'UNCERTAIN'
            END,
            country_outcome = CASE
              WHEN lc.status='REJECTED_COUNTRY' THEN 'REJECTED'
              ELSE cs.country_outcome
            END,
            trading_outcome = CASE
              WHEN lc.status IN ('REJECTED_COUNTRY','REJECTED_UNRELATED') THEN 'UNCERTAIN'
              ELSE cs.trading_outcome
            END,
            metadata=COALESCE(cs.metadata,'{}'::jsonb)||jsonb_build_object(
              'admissionStatus',lc.status,
              'sightingOutcomeSource','ADMISSION',
              'admissionSightingReconciledAt',$3::text
            )
       FROM scoped sc
       JOIN locked_candidates lc ON lc.id=sc.candidate_id
      WHERE cs.id=sc.sighting_id
        AND cs.was_known=false
        AND lc.status IN (
          'ADMITTED','ADMITTED_AMBIGUOUS','REJECTED_COUNTRY','REJECTED_UNRELATED',
          'NEEDS_REVIEW','WAITING_EVIDENCE','EXPIRED_MISSING_EVIDENCE','SKIPPED_LOW_AUDIENCE'
        )
        -- A repeat replay of the same terminal outcome is a no-op; only a
        -- changed candidate status may replace an admission-owned projection.
        AND cs.metadata->>'admissionStatus' IS DISTINCT FROM lc.status
        -- The CTE may have waited on a classification writer's row lock.
        -- Re-check the pending/source predicate on the locked target row so a
        -- verdict committed while waiting is never overwritten.
        AND (
          cs.funnel_outcome IS NULL
          OR cs.funnel_outcome IN ('CLASSIFICATION_PENDING','UNCERTAIN')
          OR (cs.funnel_outcome='NEEDS_REVIEW' AND cs.metadata->>'sightingOutcomeSource'='ADMISSION')
        )
        AND (
          lc.status NOT IN ('ADMITTED','ADMITTED_AMBIGUOUS')
          OR EXISTS (
            SELECT 1 FROM channels ch
             WHERE ch.channel_id=cs.channel_id
               AND ch.admitted_at IS NOT NULL
               AND ch.admission_status IN ('ADMITTED','ADMITTED_AMBIGUOUS')
          )
        )`,
    [input.queryRunId, input.pageNumber, reconciledAt],
  );
  return result.rowCount || 0;
}

export async function updateAdmissionCandidate(input: {
  id: string;
  status: AdmissionStatus;
  decision?: AdmissionDecision | null;
  reasonCodes?: string[];
  evidence?: AdmissionEvidence;
  evidenceHash?: string;
  judgment?: SemanticJudgment;
  model?: string;
  attempts?: number;
  nextCheckAt?: string | null;
  expiresAt?: string | null;
  /** Optimistic-concurrency guard for provider retries. */
  expectedStatus?: AdmissionStatus;
  expectedAttempts?: number;
  client?: AdmissionQueryable;
}): Promise<AdmissionCandidateRow | null> {
  const db = input.client || await getDb();
  const result = await db.query(
    `UPDATE semantic_admission_candidates SET
       status=$2,
       decision=$3,
       reason_codes=$4::jsonb,
       evidence_snapshot=COALESCE($5::jsonb,evidence_snapshot),
       evidence_hash=COALESCE($6,evidence_hash),
       semantic_output=COALESCE($7::jsonb,semantic_output),
       semantic_model=COALESCE($8,semantic_model),
       attempts=COALESCE($9,attempts),
       next_check_at=$10,
       expires_at=$11,
       decided_at=CASE WHEN $2 IN ('ADMITTED','ADMITTED_AMBIGUOUS','REJECTED_UNRELATED','REJECTED_COUNTRY','EXPIRED_MISSING_EVIDENCE','SKIPPED_LOW_AUDIENCE','NEEDS_REVIEW') THEN now() ELSE decided_at END,
       updated_at=now()
     WHERE id=$1
       AND ($12::text IS NULL OR status=$12)
       AND ($13::int IS NULL OR attempts=$13)
     RETURNING *`,
    [
      input.id, input.status, input.decision || null, safeJsonStringify(input.reasonCodes || []),
      input.evidence ? safeJsonStringify(input.evidence) : null, input.evidenceHash || null,
      input.judgment ? safeJsonStringify(input.judgment) : null, input.model || null,
      input.attempts ?? null, input.nextCheckAt ?? null, input.expiresAt ?? null,
      input.expectedStatus ?? null, input.expectedAttempts ?? null,
    ],
  );
  const updated = result.rows[0] ? mapRow(result.rows[0]) : null;
  if (updated && ADMISSION_SIGHTING_DISPOSITIONS[updated.status] && updated.status !== 'ADMITTED' && updated.status !== 'ADMITTED_AMBIGUOUS') {
    await reconcileAdmissionSightings({
      candidateId: updated.id,
      channelId: updated.channel_id,
      status: updated.status,
      client: db,
    });
  }
  return updated;
}

export async function recordAdmissionDecision(input: {
  candidateId: string;
  decisionKey: string;
  channelId: string;
  decision: AdmissionDecision;
  reasonCodes: string[];
  evidenceHash?: string;
  judgment?: SemanticJudgment;
  client?: AdmissionQueryable;
}): Promise<string | null> {
  const db = input.client || await getDb();
  const result = await db.query(
    `INSERT INTO semantic_admission_decisions(candidate_id,decision_key,channel_id,decision,reason_codes,evidence_hash,semantic_output,policy_version)
     VALUES($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8)
     ON CONFLICT (decision_key) DO UPDATE SET decision=EXCLUDED.decision,reason_codes=EXCLUDED.reason_codes,semantic_output=EXCLUDED.semantic_output
     RETURNING id`,
    [
      input.candidateId, input.decisionKey, input.channelId, input.decision, safeJsonStringify(input.reasonCodes || []),
      input.evidenceHash || null, input.judgment ? safeJsonStringify(input.judgment) : null,
      ADMISSION_POLICY_VERSION,
    ],
  );
  return result.rows[0]?.id ? String(result.rows[0].id) : null;
}

/**
 * Persists the ledger decision and the candidate projection atomically. The
 * worker can then recover the whole outcome from an idempotent retry without
 * leaving a terminal candidate that has no decision, or a decision that has
 * no candidate projection.
 */
export async function recordAdmissionOutcome(input: {
  decision: Parameters<typeof recordAdmissionDecision>[0];
  candidate: Parameters<typeof updateAdmissionCandidate>[0];
}): Promise<{ decisionId: string | null; candidate: AdmissionCandidateRow | null }> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const decisionId = await recordAdmissionDecision({ ...input.decision, client });
    const candidate = await updateAdmissionCandidate({ ...input.candidate, client });
    if (!candidate) throw new Error('ADMISSION_CANDIDATE_NOT_FOUND');
    await client.query('COMMIT');
    return { decisionId, candidate };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getAdmissionRunOutcomes(queryRunId: string): Promise<{
  admitted: number;
  ambiguous: number;
  rejected: number;
  skippedLowAudience: number;
  held: number;
  deferred: number;
  review: number;
  pending: number;
  evidencePending: number;
  evidenceUnavailable: number;
  total: number;
}> {
  const db = await getDb();
  const result = await db.query(
    `WITH scoped AS (
       SELECT DISTINCT c.id,c.status
         FROM semantic_admission_candidates c
         JOIN semantic_admission_sightings s ON s.candidate_id=c.id
        WHERE s.query_run_id=$1
     )
     SELECT
       COUNT(*) FILTER (WHERE status='ADMITTED')::int admitted,
       COUNT(*) FILTER (WHERE status='ADMITTED_AMBIGUOUS')::int ambiguous,
       COUNT(*) FILTER (WHERE status IN ('REJECTED_UNRELATED','REJECTED_COUNTRY'))::int rejected,
       COUNT(*) FILTER (WHERE status='SKIPPED_LOW_AUDIENCE')::int skipped_low_audience,
       COUNT(*) FILTER (WHERE status IN ('WAITING_EVIDENCE','EXPIRED_MISSING_EVIDENCE'))::int held,
       COUNT(*) FILTER (WHERE status='PROVIDER_DEFERRED')::int deferred,
       COUNT(*) FILTER (WHERE status='NEEDS_REVIEW')::int review,
       COUNT(*) FILTER (WHERE status IN ('PENDING','VERIFYING'))::int pending,
       COUNT(*) FILTER (WHERE status='WAITING_EVIDENCE')::int evidence_pending,
       COUNT(*) FILTER (WHERE status='EXPIRED_MISSING_EVIDENCE')::int evidence_unavailable,
       COUNT(*) FILTER (WHERE status IN ('ADMITTED','ADMITTED_AMBIGUOUS','REJECTED_UNRELATED','REJECTED_COUNTRY','WAITING_EVIDENCE','EXPIRED_MISSING_EVIDENCE','PROVIDER_DEFERRED','NEEDS_REVIEW'))::int total
     FROM scoped`,
    [queryRunId],
  );
  const row = result.rows[0] || {};
  return {
    admitted: Number(row.admitted || 0),
    ambiguous: Number(row.ambiguous || 0),
    rejected: Number(row.rejected || 0),
    skippedLowAudience: Number(row.skipped_low_audience || 0),
    held: Number(row.held || 0),
    deferred: Number(row.deferred || 0),
    review: Number(row.review || 0),
    pending: Number(row.pending || 0),
    evidencePending: Number(row.evidence_pending || 0),
    evidenceUnavailable: Number(row.evidence_unavailable || 0),
    total: Number(row.total || 0),
  };
}

export async function getAdmissionPageOutcomes(queryRunId: string, pageNumber: number): Promise<{
  admitted: number;
  ambiguous: number;
  rejected: number;
  skippedLowAudience: number;
  held: number;
  deferred: number;
  review: number;
  pending: number;
  evidencePending: number;
  evidenceUnavailable: number;
  total: number;
}> {
  const db = await getDb();
  const result = await db.query(
    `WITH scoped AS (
       SELECT DISTINCT c.id,c.status
         FROM semantic_admission_candidates c
         JOIN semantic_admission_sightings s ON s.candidate_id=c.id
        WHERE s.query_run_id=$1 AND s.page_number=$2
     )
     SELECT
       COUNT(*) FILTER (WHERE status='ADMITTED')::int admitted,
       COUNT(*) FILTER (WHERE status='ADMITTED_AMBIGUOUS')::int ambiguous,
       COUNT(*) FILTER (WHERE status IN ('REJECTED_UNRELATED','REJECTED_COUNTRY'))::int rejected,
       COUNT(*) FILTER (WHERE status='SKIPPED_LOW_AUDIENCE')::int skipped_low_audience,
       COUNT(*) FILTER (WHERE status IN ('WAITING_EVIDENCE','EXPIRED_MISSING_EVIDENCE'))::int held,
       COUNT(*) FILTER (WHERE status='PROVIDER_DEFERRED')::int deferred,
       COUNT(*) FILTER (WHERE status='NEEDS_REVIEW')::int review,
       COUNT(*) FILTER (WHERE status IN ('PENDING','VERIFYING'))::int pending,
       COUNT(*) FILTER (WHERE status='WAITING_EVIDENCE')::int evidence_pending,
       COUNT(*) FILTER (WHERE status='EXPIRED_MISSING_EVIDENCE')::int evidence_unavailable,
       COUNT(*) FILTER (WHERE status IN ('ADMITTED','ADMITTED_AMBIGUOUS','REJECTED_UNRELATED','REJECTED_COUNTRY','WAITING_EVIDENCE','EXPIRED_MISSING_EVIDENCE','PROVIDER_DEFERRED','NEEDS_REVIEW'))::int total
     FROM scoped`,
    [queryRunId, pageNumber],
  );
  const row = result.rows[0] || {};
  return {
    admitted: Number(row.admitted || 0),
    ambiguous: Number(row.ambiguous || 0),
    rejected: Number(row.rejected || 0),
    skippedLowAudience: Number(row.skipped_low_audience || 0),
    held: Number(row.held || 0),
    deferred: Number(row.deferred || 0),
    review: Number(row.review || 0),
    pending: Number(row.pending || 0),
    evidencePending: Number(row.evidence_pending || 0),
    evidenceUnavailable: Number(row.evidence_unavailable || 0),
    total: Number(row.total || 0),
  };
}

export async function getAdmissionAmbiguousRate(): Promise<{ admitted: number; ambiguous: number; rate: number }> {
  const db = await getDb();
  const result = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE decision='ADMIT')::int admitted,
       COUNT(*) FILTER (WHERE decision='ADMIT_AMBIGUOUS')::int ambiguous
     FROM semantic_admission_decisions
     WHERE created_at >= date_trunc('day', now())
       AND decision IN ('ADMIT','ADMIT_AMBIGUOUS')`,
  );
  const admitted = Number(result.rows[0]?.admitted || 0);
  const ambiguous = Number(result.rows[0]?.ambiguous || 0);
  const total = admitted + ambiguous;
  return { admitted, ambiguous, rate: total ? ambiguous / total : 0 };
}


export async function quarantineQuery(queryId: number, reasonCodes: string[]): Promise<void> {
  const db = await getDb();
  await db.query(
    `UPDATE query_library
        SET collection='REJECTED',
            status='REJECTED',
            generation_metadata=COALESCE(generation_metadata,'{}'::jsonb) || jsonb_build_object('queryHold',$2::jsonb)
      WHERE id=$1`,
    [queryId, safeJsonStringify({ reasonCodes, source: 'semantic-admission', at: new Date().toISOString() })],
  );
}
