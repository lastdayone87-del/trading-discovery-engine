import { randomUUID } from 'node:crypto';
import { getDb } from './db';
import type { ChannelRecord } from '../src/types';
import { enqueueOperationalEnrichmentRecoveryJob } from './queueManager';
import { OPERATIONAL_ENRICHMENT_MAX_RECOVERY_CYCLES } from './operationalEnrichmentRecovery';
import { materializeExhaustedReview } from './reviewEligibility/exhaustedReview';

export const CLASSIFICATION_RESOLUTION_RECOVERY_POLICY_VERSION = 'classification-resolution-recovery-v1';
export const CLASSIFICATION_RESOLUTION_RECOVERY_CYCLE_LIMIT = OPERATIONAL_ENRICHMENT_MAX_RECOVERY_CYCLES;
export const CLASSIFICATION_RESOLUTION_RECOVERY_COOLDOWN_MS = 24 * 60 * 60_000;
const CUTOFF_EVENT_KEY = 'classification-resolution-recovery:cutoff';
const CYCLE_PREFIX = 'operational-enrichment:';
const FAILURE_PREFIX = 'classification-resolution-failure:';

export type ResolutionRecoveryAction =
  | 'SKIP_TERMINAL'
  | 'SKIP_ACTIVE'
  | 'SKIP_LEGACY'
  | 'SKIP_COOLDOWN'
  | 'ENQUEUE_RECOVERY'
  | 'EXHAUSTED_REVIEW'
  | 'PROJECT_PERMANENT_FAILURE';

export interface ResolutionRecoveryDecisionInput {
  tradingStatus: string;
  scanStatus: string;
  hasActiveJob: boolean;
  latestJobStatus: string | null;
  terminalFailureClass: string | null;
  recoveryCycles: number;
  lastChecked: string | null;
  createdAt?: string | null;
  lastRecoveryAt?: string | null;
  terminalRecoveryMarker?: boolean;
  cutoff: string;
  now?: number;
  includeLegacy?: boolean;
}

export interface ResolutionRecoveryDecision {
  action: ResolutionRecoveryAction;
  reasonCodes: string[];
}

export function resolveResolutionRecoveryAction(input: ResolutionRecoveryDecisionInput): ResolutionRecoveryDecision {
  if (input.tradingStatus !== 'UNCERTAIN' && input.tradingStatus !== 'TRADING_CONFIRMED') {
    return { action: 'SKIP_TERMINAL', reasonCodes: ['NOT_UNCERTAIN_OR_CONFIRMED'] };
  }
  if (input.hasActiveJob) return { action: 'SKIP_ACTIVE', reasonCodes: ['ACTIVE_JOB_OWNS_CHANNEL'] };
  const observedAt = input.lastChecked || input.createdAt || null;
  // Legacy inclusion is scoped: only ENRICHMENT_PENDING orphans and deferred
  // evidence rows may bypass the cutoff. Legacy FAILED rows stay protected
  // from mass permanent-failure projection / review materialization, which
  // were the blast-radius the cutoff exists to prevent.
  const legacyBypassEligible = input.scanStatus === 'ENRICHMENT_PENDING'
    || input.scanStatus === 'INTAKE_DEFERRED'
    || input.scanStatus === 'PROVIDER_DEFERRED';
  if ((!input.includeLegacy || !legacyBypassEligible) && (!observedAt || new Date(observedAt).getTime() < new Date(input.cutoff).getTime())) {
    return { action: 'SKIP_LEGACY', reasonCodes: ['BEFORE_RECOVERY_CUTOFF'] };
  }
  const lastActivity = input.lastRecoveryAt || input.lastChecked;
  if (lastActivity) {
    const age = (input.now ?? Date.now()) - new Date(lastActivity).getTime();
    if (age < CLASSIFICATION_RESOLUTION_RECOVERY_COOLDOWN_MS) return { action: 'SKIP_COOLDOWN', reasonCodes: ['RECOVERY_COOLDOWN_ACTIVE'] };
  }
  if (input.tradingStatus === 'TRADING_CONFIRMED') {
    // Confirmed channels stranded in ENRICHMENT_PENDING (e.g. restored after
    // an incomplete recheck) still need their enrichment pass. They never
    // route to review/permanent-failure projection — those stay UNCERTAIN-only.
    if (input.terminalRecoveryMarker) return { action: 'SKIP_TERMINAL', reasonCodes: ['RECOVERY_BUDGET_TERMINAL_MARKER'] };
    if (input.recoveryCycles >= CLASSIFICATION_RESOLUTION_RECOVERY_CYCLE_LIMIT) {
      return { action: 'SKIP_TERMINAL', reasonCodes: ['RECOVERY_ATTEMPTS_EXHAUSTED'] };
    }
    if (input.scanStatus === 'ENRICHMENT_PENDING') {
      return { action: 'ENQUEUE_RECOVERY', reasonCodes: ['ORPHAN_ENRICHMENT_PENDING_CONFIRMED'] };
    }
    return { action: 'SKIP_TERMINAL', reasonCodes: ['CONFIRMED_NOT_ENRICHMENT_PENDING'] };
  }
  if (input.terminalRecoveryMarker) return { action: 'EXHAUSTED_REVIEW', reasonCodes: ['RECOVERY_BUDGET_TERMINAL_MARKER'] };
  if (input.terminalFailureClass === 'PERMANENT_INPUT' || input.terminalFailureClass === 'POLICY_TERMINAL') {
    return { action: 'PROJECT_PERMANENT_FAILURE', reasonCodes: ['PERMANENT_TERMINAL_FAILURE'] };
  }
  if (input.terminalFailureClass === 'UNKNOWN') {
    return { action: 'EXHAUSTED_REVIEW', reasonCodes: ['UNKNOWN_TERMINAL_FAILURE_REQUIRES_REVIEW'] };
  }
  if (input.recoveryCycles >= CLASSIFICATION_RESOLUTION_RECOVERY_CYCLE_LIMIT) {
    return { action: 'EXHAUSTED_REVIEW', reasonCodes: ['RECOVERY_ATTEMPTS_EXHAUSTED'] };
  }
  if (input.scanStatus === 'INTAKE_DEFERRED' || input.scanStatus === 'PROVIDER_DEFERRED') {
    // Sparse-evidence deferrals are not terminal. Re-open the row for one
    // bounded enrichment pass; the cycle ceiling above converts repeated
    // exhaustion into an explicit review instead of an endless stage-0 loop.
    return { action: 'ENQUEUE_RECOVERY', reasonCodes: ['DEFERRED_EVIDENCE_RECOVERY'] };
  }
  if (input.scanStatus === 'ENRICHMENT_PENDING' && !input.latestJobStatus) {
    return { action: 'ENQUEUE_RECOVERY', reasonCodes: ['ORPHAN_ENRICHMENT_PENDING'] };
  }
  if (input.latestJobStatus === 'COMPLETED') {
    return { action: 'EXHAUSTED_REVIEW', reasonCodes: ['COMPLETED_UNCERTAIN_WITHOUT_REVIEW'] };
  }
  return { action: 'ENQUEUE_RECOVERY', reasonCodes: ['GENERIC_TERMINAL_ENRICHMENT_FAILURE'] };
}

export async function readClassificationResolutionCutoff(): Promise<string | null> {
  const db = await getDb();
  const existing = await db.query('SELECT created_at FROM operational_enrichment_recovery_events WHERE event_key=$1', [CUTOFF_EVENT_KEY]);
  return existing.rowCount ? new Date(existing.rows[0].created_at).toISOString() : null;
}

export async function ensureClassificationResolutionCutoff(): Promise<string> {
  const db = await getDb();
  const existing = await db.query('SELECT created_at FROM operational_enrichment_recovery_events WHERE event_key=$1', [CUTOFF_EVENT_KEY]);
  if (existing.rowCount) return new Date(existing.rows[0].created_at).toISOString();
  await db.query(
    `INSERT INTO operational_enrichment_recovery_events(event_key,channel_id,job_id,prior_scan_status,reason_codes,policy_version)
     VALUES($1,'__SYSTEM__','__CUTOFF__','SYSTEM',$2,$3) ON CONFLICT(event_key) DO NOTHING`,
    [CUTOFF_EVENT_KEY, JSON.stringify(['CLASSIFICATION_RESOLUTION_RECOVERY_CUTOFF']), CLASSIFICATION_RESOLUTION_RECOVERY_POLICY_VERSION],
  );
  const inserted = await db.query('SELECT created_at FROM operational_enrichment_recovery_events WHERE event_key=$1', [CUTOFF_EVENT_KEY]);
  return new Date(inserted.rows[0].created_at).toISOString();
}

/** Daily cap on recovery enqueues from the classification-resolution sweep. */
export const CLASSIFICATION_RESOLUTION_DAILY_ENQUEUE_CAP = 300;
export const DEFERRED_ENRICHMENT_BACKFILL_LEASE_MS = 60_000;
export const DEFERRED_ENRICHMENT_BACKFILL_INTERVAL_MS = 60_000;
export const DEFERRED_ENRICHMENT_BACKFILL_LIMIT = 20;
export const DEFERRED_ENRICHMENT_MAX_PENDING = 200;

/**
 * In-flight lease for the deferred-only backfill. The timestamp enforces the
 * cadence window; is_running/locked_by prevent a second caller from starting
 * while a slow batch is still processing. A stale owner is reclaimed after
 * five minutes so a crashed worker cannot block recovery forever.
 */
export async function acquireDeferredEnrichmentBackfillLease(
  db: { query: (sql: string, params: unknown[]) => Promise<{ rowCount?: number | null }> },
  windowMs = DEFERRED_ENRICHMENT_BACKFILL_LEASE_MS,
  slot = 'shared',
  owner = 'shared',
): Promise<boolean> {
  if (!(windowMs > 0)) return true;
  const name = `deferred_enrichment_backfill:${slot}`;
  await db.query(
    `INSERT INTO scheduler_state(name,is_enabled,is_running,last_run_at,updated_at)
     VALUES($1,true,false,NULL,now()) ON CONFLICT(name) DO NOTHING`,
    [name],
  );
  const lease = await db.query(
    `UPDATE scheduler_state
        SET is_running=true,locked_by=$2,locked_at=now(),last_run_at=now(),updated_at=now()
      WHERE name=$1
        AND (is_running=false OR locked_at IS NULL OR locked_at < now()-interval '5 minutes')
        AND (last_run_at IS NULL OR last_run_at < now()-($3::int*interval '1 millisecond'))
      RETURNING name`,
    [name, owner, windowMs],
  );
  return Number(lease.rowCount || 0) > 0;
}

export async function releaseDeferredEnrichmentBackfillLease(
  db: { query: (sql: string, params: unknown[]) => Promise<unknown> },
  slot = 'shared',
  owner = 'shared',
): Promise<void> {
  const name = `deferred_enrichment_backfill:${slot}`;
  await db.query(
    `UPDATE scheduler_state
        SET is_running=false,locked_by=NULL,locked_at=NULL,updated_at=now()
      WHERE name=$1 AND locked_by=$2`,
    [name, owner],
  );
}

/** One bounded deferred-evidence recovery batch, shared by the scheduler and
 * the dedicated workers so every path uses the same queue buffer and limits. */
export async function runDeferredEnrichmentBackfill(
  limit = DEFERRED_ENRICHMENT_BACKFILL_LIMIT,
  options: { maxPending?: number; leaseSlot?: string; leaseWindowMs?: number; db?: any } = {},
): Promise<ClassificationResolutionRecoveryResult> {
  const db = options.db || await getDb();
  const slot = options.leaseSlot || 'shared';
  const owner = randomUUID();
  const leased = await acquireDeferredEnrichmentBackfillLease(db, options.leaseWindowMs, slot, owner);
  if (!leased) {
    return { dryRun: false, cutoff: (await readClassificationResolutionCutoff()) || new Date().toISOString(), scanned: 0, enqueued: 0, exhaustedReviews: 0, permanentFailures: 0, skipped: 0, failures: 0, items: [] };
  }
  try {
    return await reconcileClassificationResolutionGaps({
      dryRun: false,
      deferredOnly: true,
      includeLegacy: true,
      limit,
      maxPending: options.maxPending ?? DEFERRED_ENRICHMENT_MAX_PENDING,
      db,
    });
  } finally {
    await releaseDeferredEnrichmentBackfillLease(db, slot, owner)
      .catch(error => console.warn('[DeferredEnrichment] lease release failed; the 5-minute stale-owner reclaim will recover it.', error instanceof Error ? error.message : error));
  }
}

export interface ClassificationResolutionRecoveryOptions {
  dryRun?: boolean;
  includeLegacy?: boolean;
  /** Restrict the sweep to machine-deferred evidence states. */
  deferredOnly?: boolean;
  /** Shared lease window for deferred-only apply; 0 disables it in tests. */
  leaseWindowMs?: number;
  /** Queue buffer cap; 0 disables the gate in tests. */
  maxPending?: number;
  /** Daily cap on recovery enqueues (durable ledger counted); 0 disables in tests. */
  dailyEnqueueCap?: number;
  /** Independent lease slot for each worker; omitted uses 'shared'. */
  leaseSlot?: string;
  limit?: number;
  cutoff?: string;
  now?: number;
  /** Narrow test seams; production uses the module implementations. */
  db?: any;
  materializeExhaustedReview?: typeof materializeExhaustedReview;
  enqueueOperationalEnrichmentRecoveryJob?: typeof enqueueOperationalEnrichmentRecoveryJob;
  channelRowToRecord?: typeof channelRowToRecord;
}

export interface ClassificationResolutionRecoveryItem {
  channelId: string;
  channelName: string;
  scanStatus: string;
  tradingStatus: string;
  latestJobStatus: string | null;
  latestJobId: string | null;
  latestJobAttempts: number;
  terminalFailureClass: string | null;
  recoveryCycles: number;
  lastChecked: string | null;
  positiveSemantic: boolean;
  action: ResolutionRecoveryAction;
  reasonCodes: string[];
}

export interface ClassificationResolutionRecoveryResult {
  dryRun: boolean;
  cutoff: string;
  scanned: number;
  enqueued: number;
  exhaustedReviews: number;
  permanentFailures: number;
  skipped: number;
  failures: number;
  items: ClassificationResolutionRecoveryItem[];
}

async function channelRowToRecord(db: any, channelId: string): Promise<ChannelRecord | null> {
  const result = await db.query('SELECT * FROM channels WHERE channel_id=$1', [channelId]);
  if (!result.rowCount) return null;
  return result.rows[0] as ChannelRecord;
}

/**
 * Remove a repeatedly non-materialized recovery row from the head of the next
 * sweep. The candidate query excludes recent FAILURE_PREFIX events, so this is
 * a short-lived backoff rather than a terminal state.
 */
export async function recordClassificationResolutionBackoff(
  db: { query: (sql: string, params: unknown[]) => Promise<unknown> },
  item: Pick<ClassificationResolutionRecoveryItem, 'channelId' | 'latestJobId' | 'scanStatus'>,
  reasonCodes: string[],
): Promise<void> {
  await db.query(
    `INSERT INTO operational_enrichment_recovery_events(event_key,channel_id,job_id,prior_scan_status,reason_codes,policy_version)
     VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(event_key) DO NOTHING`,
    [
      `${FAILURE_PREFIX}${item.channelId}:${randomUUID()}`,
      item.channelId,
      item.latestJobId || 'none',
      item.scanStatus,
      JSON.stringify(reasonCodes),
      CLASSIFICATION_RESOLUTION_RECOVERY_POLICY_VERSION,
    ],
  ).catch(ledgerError => console.warn(`[ClassificationResolution] Backoff write failed for ${item.channelId}:`, ledgerError instanceof Error ? ledgerError.message : ledgerError));
}

/**
 * Bounded maintenance sweep for machine-owned unresolved channels.
 *
 * Forward-only by default: a system ledger row records the first run time and
 * legacy rows before that time are reported but not mutated. The dry-run mode
 * is the default entry point for the operator script. Reuses the existing
 * operational recovery ledger, 24-hour style cycle ceiling and idempotent
 * ENRICH_CHANNEL enqueue.
 */
export async function reconcileClassificationResolutionGaps(
  options: ClassificationResolutionRecoveryOptions = {},
): Promise<ClassificationResolutionRecoveryResult> {
  if (options.dryRun !== false) return reconcileClassificationResolutionGapsInner(options);
  // Serialize apply-mode sweeps across processes/workers with a session
  // advisory try-lock: the daily cap is check-then-enqueue, so concurrent
  // sweeps could otherwise double-spend the same allowance. Try-lock (not
  // blocking) — a contended caller skips this tick instead of queueing.
  // Injected DBs (tests/other callers) bypass the lock entirely: the sweep
  // is single-flighted by the caller in those contexts, and fake clients
  // without connect/lock semantics must not be misread as contention.
  if (options.db) return reconcileClassificationResolutionGapsInner(options);
  const db = await getDb();
  const lockClient = await db.connect();
  let unlockFailed = false;
  try {
    const lockRes = await lockClient.query(`SELECT pg_try_advisory_lock(hashtext('classification-resolution-sweep')) AS locked`);
    if (!lockRes.rows?.[0]?.locked) {
      return {
        dryRun: false,
        cutoff: (await readClassificationResolutionCutoff().catch(() => null)) || new Date().toISOString(),
        scanned: 0, enqueued: 0, exhaustedReviews: 0, permanentFailures: 0, skipped: 1, failures: 0, items: [],
      };
    }
    try {
      return await reconcileClassificationResolutionGapsInner({ ...options, db });
    } finally {
      try {
        await lockClient.query(`SELECT pg_advisory_unlock(hashtext('classification-resolution-sweep'))`);
      } catch {
        unlockFailed = true;
      }
    }
  } finally {
    // A failed unlock leaves the session lock held on a pooled connection;
    // destroy it instead of returning it to the pool poisoned.
    if (unlockFailed) (lockClient as any).release(true);
    else lockClient.release();
  }
}

async function reconcileClassificationResolutionGapsInner(
  options: ClassificationResolutionRecoveryOptions = {},
): Promise<ClassificationResolutionRecoveryResult> {
  const db = options.db || await getDb();
  const materializeReview = options.materializeExhaustedReview || materializeExhaustedReview;
  const enqueueRecovery = options.enqueueOperationalEnrichmentRecoveryJob || enqueueOperationalEnrichmentRecoveryJob;
  const loadChannel = options.channelRowToRecord || channelRowToRecord;
  const dryRun = options.dryRun !== false;
  const cutoff = options.cutoff || (dryRun ? (await readClassificationResolutionCutoff()) || new Date().toISOString() : await ensureClassificationResolutionCutoff());
  let limit = Math.min(200, Math.max(1, options.limit || 50));
  if (!dryRun && options.deferredOnly) {
    const maxPending = Number(options.maxPending ?? DEFERRED_ENRICHMENT_MAX_PENDING);
    if (maxPending > 0) {
      const pending = await db.query(
        `SELECT count(*)::int AS n FROM jobs WHERE type='ENRICH_CHANNEL' AND status IN ('PENDING','PROCESSING')`,
      );
      const pendingCount = Number(pending.rows[0]?.n || 0);
      const available = Math.max(0, maxPending - pendingCount);
      if (available < 1) {
        return { dryRun, cutoff, scanned: 0, enqueued: 0, exhaustedReviews: 0, permanentFailures: 0, skipped: pendingCount, failures: 0, items: [] };
      }
      // Reserve only the remaining buffer. Concurrent workers can still race
      // by at most one batch each; the buffer is a soft capacity target, not a
      // correctness boundary.
      limit = Math.min(limit, available);
    }
  }
  // Daily enqueue budget: the sweep runs every minute, so the per-sweep
  // limit alone is not a daily bound. Count today's cycles from THIS
  // sweep's durable ledger (policy-version scoped — the separate operational
  // enrichment sweep shares the event table) and shrink the batch to what
  // remains. The deferred-only backfill path is exempt from the *check*
  // via this call (it has its own lease + pending-buffer caps), but its
  // enqueues write the same cycle ledger and therefore consume the same
  // combined 300/day allowance — the budget is deliberately shared, not
  // per-path. When the cap is hit, enqueues pause but projections/reviews
  // still process — the cap must not freeze them.
  let dailyCapExhausted = false;
  if (!dryRun && !options.deferredOnly) {
    const dailyEnqueueCap = options.dailyEnqueueCap ?? CLASSIFICATION_RESOLUTION_DAILY_ENQUEUE_CAP;
    if (dailyEnqueueCap > 0) {
      const usedRes = await db.query(
        `SELECT count(*)::int AS n FROM operational_enrichment_recovery_events WHERE event_key LIKE '${CYCLE_PREFIX}%' AND policy_version='${CLASSIFICATION_RESOLUTION_RECOVERY_POLICY_VERSION}' AND created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`,
      ).catch(error => {
        // Fail closed: an unreadable ledger must not silently reset today's
        // usage to zero and uncap the sweep.
        console.warn('[ClassificationResolution] daily enqueue cap count failed; treating cap as exhausted:', error instanceof Error ? error.message : String(error));
        return { rows: [{ n: dailyEnqueueCap }] as any[] };
      });
      const usedToday = Number(usedRes.rows?.[0]?.n || 0);
      const availableToday = dailyEnqueueCap - usedToday;
      if (availableToday < 1) dailyCapExhausted = true;
      else limit = Math.min(limit, availableToday);
    }
  }
  const result = await db.query(
    `SELECT c.channel_id,c.channel_name,c.trading_status,c.scan_status,c.last_checked,
            latest.id AS latest_job_id,latest.status AS latest_job_status,
            latest.terminal_failure_class,latest.attempts AS latest_job_attempts,
            latest.updated_at AS latest_job_updated_at,c.created_at AS channel_created_at,
            EXISTS(
              SELECT 1 FROM production_classification_diagnostics pd
               WHERE pd.channel_id=c.channel_id
                 AND pd.created_at > now()-interval '30 days'
                 AND EXISTS (
                   SELECT 1 FROM jsonb_array_elements(COALESCE(pd.evidence_items,'[]'::jsonb)) e
                    WHERE e->>'source' IN ('gemini_semantic','groq_semantic','gemini_free_semantic')
                      AND e->>'polarity'='POSITIVE'
                 )
            ) AS positive_semantic,
            (SELECT count(*)::int FROM operational_enrichment_recovery_events e
              WHERE e.channel_id=c.channel_id
                AND e.event_key LIKE '${CYCLE_PREFIX}%') AS recovery_cycles,
            (SELECT MAX(e.created_at) FROM operational_enrichment_recovery_events e
              WHERE e.channel_id=c.channel_id
                AND e.event_key LIKE '${CYCLE_PREFIX}%') AS last_recovery_at,
            EXISTS(SELECT 1 FROM operational_enrichment_recovery_events e
              WHERE e.channel_id=c.channel_id
                AND e.event_key LIKE 'operational-enrichment-terminal:%') AS terminal_recovery_marker,
            GREATEST(
              (SELECT MAX(e.created_at) FROM operational_enrichment_recovery_events e
                WHERE e.channel_id=c.channel_id
                  AND e.event_key LIKE '${CYCLE_PREFIX}%'),
              latest.updated_at,
              c.last_checked,
              c.created_at
            ) > now()-interval '24 hours' AS recovery_cooldown_active
       FROM channels c
       LEFT JOIN LATERAL (
         SELECT job.id,job.status,job.terminal_failure_class,job.attempts,job.updated_at
           FROM jobs job
          WHERE job.type IN('ENRICH_CHANNEL','CLASSIFY_DISCOVERED_CHANNEL','PROCESS_DISCOVERED_CHANNEL','POST_APPROVAL_ENRICH','FORCE_REVIEW_RESCAN')
            AND job.payload->>'channelId'=c.channel_id
          ORDER BY job.updated_at DESC NULLS LAST,job.created_at DESC NULLS LAST,job.id DESC
          LIMIT 1
       ) latest ON true
      WHERE ((c.trading_status='UNCERTAIN' AND c.scan_status IN('ENRICHMENT_PENDING','FAILED','INTAKE_DEFERRED','PROVIDER_DEFERRED'))
          OR (c.trading_status='TRADING_CONFIRMED' AND c.scan_status='ENRICHMENT_PENDING'))
        AND NOT (c.trading_status='TRADING_CONFIRMED' AND (
          EXISTS(SELECT 1 FROM operational_enrichment_recovery_events e
                  WHERE e.channel_id=c.channel_id AND e.event_key LIKE 'operational-enrichment-terminal:%')
          OR (SELECT count(*) FROM operational_enrichment_recovery_events e
                WHERE e.channel_id=c.channel_id AND e.event_key LIKE '${CYCLE_PREFIX}%') >= ${CLASSIFICATION_RESOLUTION_RECOVERY_CYCLE_LIMIT}
        ))
        AND (NOT $5::boolean OR c.scan_status IN('INTAKE_DEFERRED','PROVIDER_DEFERRED'))
        AND ((($1::boolean AND c.scan_status IN('ENRICHMENT_PENDING','INTAKE_DEFERRED','PROVIDER_DEFERRED'))
              OR COALESCE(c.last_checked,c.created_at) >= $2::timestamptz))
        AND COALESCE(c.country_status,'') <> 'REJECTED'
        AND NOT EXISTS(
          SELECT 1 FROM operational_enrichment_recovery_events recent_failure
           WHERE recent_failure.channel_id=c.channel_id
             AND recent_failure.event_key LIKE '${FAILURE_PREFIX}%'
             AND recent_failure.created_at>=now()-interval '15 minutes'
        )
        AND NOT EXISTS(
          SELECT 1 FROM jobs active
           WHERE active.payload->>'channelId'=c.channel_id
             AND active.type IN('ENRICH_CHANNEL','CLASSIFY_DISCOVERED_CHANNEL','PROCESS_DISCOVERED_CHANNEL','POST_APPROVAL_ENRICH','FORCE_REVIEW_RESCAN','RETRY_COMMUNITY_ACQUISITION')
             AND active.status IN('PENDING','PROCESSING')
        )
        AND ($3::boolean OR NOT (
          GREATEST(
            (SELECT MAX(e.created_at) FROM operational_enrichment_recovery_events e
              WHERE e.channel_id=c.channel_id
                AND e.event_key LIKE '${CYCLE_PREFIX}%'),
            latest.updated_at,
            c.last_checked,
            c.created_at
          ) > now()-interval '24 hours'
        ))
      ORDER BY positive_semantic DESC,recovery_cooldown_active ASC,c.last_checked ASC NULLS FIRST,c.channel_id
      LIMIT $4`,
    [Boolean(options.includeLegacy), cutoff, Boolean(dryRun), limit, Boolean(options.deferredOnly)],
  );
  const items: ClassificationResolutionRecoveryItem[] = [];
  let enqueued = 0, exhaustedReviews = 0, permanentFailures = 0, skipped = 0, failures = 0;
  for (const row of result.rows) {
    const decision = resolveResolutionRecoveryAction({
      tradingStatus: String(row.trading_status),
      scanStatus: String(row.scan_status),
      // The candidate query already excludes every active job type.
      hasActiveJob: false,
      latestJobStatus: row.latest_job_status ? String(row.latest_job_status) : null,
      terminalFailureClass: row.terminal_failure_class ? String(row.terminal_failure_class) : null,
      recoveryCycles: Number(row.recovery_cycles) || 0,
      lastChecked: row.last_checked ? new Date(row.last_checked).toISOString() : null,
      createdAt: row.channel_created_at ? new Date(row.channel_created_at).toISOString() : null,
      lastRecoveryAt: row.last_recovery_at ? new Date(row.last_recovery_at).toISOString() : (row.latest_job_updated_at ? new Date(row.latest_job_updated_at).toISOString() : null),
      terminalRecoveryMarker: row.terminal_recovery_marker === true,
      cutoff,
      includeLegacy: options.includeLegacy === true,
      now: options.now || Date.now(),
    });
    const item: ClassificationResolutionRecoveryItem = {
      channelId: String(row.channel_id),
      channelName: String(row.channel_name),
      scanStatus: String(row.scan_status),
      tradingStatus: String(row.trading_status),
      latestJobStatus: row.latest_job_status ? String(row.latest_job_status) : null,
      latestJobId: row.latest_job_id ? String(row.latest_job_id) : null,
      latestJobAttempts: Number(row.latest_job_attempts) || 0,
      terminalFailureClass: row.terminal_failure_class ? String(row.terminal_failure_class) : null,
      recoveryCycles: Number(row.recovery_cycles) || 0,
      lastChecked: row.last_checked ? new Date(row.last_checked).toISOString() : null,
      positiveSemantic: row.positive_semantic === true,
      action: decision.action,
      reasonCodes: decision.reasonCodes,
    };
    items.push(item);
    if (dryRun) {
      if (decision.action === 'ENQUEUE_RECOVERY') enqueued += 1;
      else if (decision.action === 'EXHAUSTED_REVIEW') exhaustedReviews += 1;
      else if (decision.action === 'PROJECT_PERMANENT_FAILURE') permanentFailures += 1;
      else skipped += 1;
      continue;
    }
    // One poisoned row must not starve the rest of the batch. Rows are ordered
    // by last_checked, so a repeated failure at the head would otherwise block
    // every later channel on every sweep.
    try {
      if (decision.action === 'SKIP_TERMINAL' || decision.action === 'SKIP_ACTIVE' || decision.action === 'SKIP_COOLDOWN') {
        skipped += 1;
        continue;
      }
      if (decision.action === 'SKIP_LEGACY') {
        // Record a failure event so the candidate query's recent-failure
        // exclusion rotates this row out of the next batches — otherwise a
        // head-of-batch legacy pool (last_checked ASC) can starve the
        // orphans/deferred rows behind it on every sweep.
        skipped += 1;
        await recordClassificationResolutionBackoff(db, item, ['BEFORE_RECOVERY_CUTOFF']);
        continue;
      }
      if (decision.action === 'PROJECT_PERMANENT_FAILURE') {
        const projected = await db.query(`UPDATE channels SET scan_status='FAILED_PERMANENT',updated_at=now() WHERE channel_id=$1 AND trading_status='UNCERTAIN' AND scan_status IN('FAILED','ENRICHMENT_PENDING','INTAKE_DEFERRED','PROVIDER_DEFERRED') AND date_trunc('milliseconds', last_checked) IS NOT DISTINCT FROM date_trunc('milliseconds', $2::timestamptz) AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.payload->>'channelId'=$1 AND j.type IN('ENRICH_CHANNEL','CLASSIFY_DISCOVERED_CHANNEL','PROCESS_DISCOVERED_CHANNEL','POST_APPROVAL_ENRICH','FORCE_REVIEW_RESCAN','RETRY_COMMUNITY_ACQUISITION') AND j.status IN('PENDING','PROCESSING'))`, [item.channelId, item.lastChecked]);
        if (projected.rowCount) permanentFailures += 1;
        else skipped += 1;
        continue;
      }
      if (decision.action === 'ENQUEUE_RECOVERY' && dailyCapExhausted) {
        // Daily enqueue budget spent: projections/reviews still process this
        // sweep, enqueues resume after the UTC day boundary. Record a
        // backoff so this row rotates out of the head of the next batch
        // instead of filling every remaining slot until midnight.
        skipped += 1;
        await recordClassificationResolutionBackoff(db, item, ['DAILY_CAP_EXHAUSTED']);
        continue;
      }
      if (decision.action === 'EXHAUSTED_REVIEW') {
        if (item.tradingStatus !== 'UNCERTAIN') { skipped += 1; continue; }
        const review = await materializeReview({
          channelId: item.channelId,
          reasonCode: decision.reasonCodes[0] || 'ENRICHMENT_EXHAUSTED',
          reasonCodes: ['MACHINE_EXHAUSTED_UNCERTAIN', ...decision.reasonCodes],
          evidenceSummary: { latestJobStatus: item.latestJobStatus, recoveryCycles: item.recoveryCycles, policyVersion: CLASSIFICATION_RESOLUTION_RECOVERY_POLICY_VERSION },
        });
        if (review.materialized) exhaustedReviews += 1;
        else {
          skipped += 1;
          await recordClassificationResolutionBackoff(db, item, ['EXHAUSTED_REVIEW_NOT_MATERIALIZED', review.reason || 'UNKNOWN']);
        }
        continue;
      }
      const channel = await loadChannel(db, item.channelId);
      if (!channel) { skipped += 1; continue; }
      const cycle = item.recoveryCycles + 1;
      let accepted = false;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        // Serialize the active-job check and enqueue with the same
        // channel/type advisory lock used by the job reopen guard.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${item.channelId}:ENRICH_CHANNEL`]);
        if (item.scanStatus === 'INTAKE_DEFERRED' || item.scanStatus === 'PROVIDER_DEFERRED') {
          // The enrichment worker refuses deferred rows. Reopen the exact
          // observed row inside the enqueue transaction, with an ownership
          // guard, so any enqueue/ledger failure rolls the reopen back too.
          const reopened = await client.query(
            `UPDATE channels SET scan_status='ENRICHMENT_PENDING',updated_at=now()
              WHERE channel_id=$1 AND trading_status='UNCERTAIN' AND scan_status=$2
                AND date_trunc('milliseconds',last_checked) IS NOT DISTINCT FROM date_trunc('milliseconds',$3::timestamptz)
                AND NOT EXISTS(
                  SELECT 1 FROM jobs j
                   WHERE j.payload->>'channelId'=$1
                     AND j.type IN('ENRICH_CHANNEL','CLASSIFY_DISCOVERED_CHANNEL','PROCESS_DISCOVERED_CHANNEL','POST_APPROVAL_ENRICH','FORCE_REVIEW_RESCAN','RETRY_COMMUNITY_ACQUISITION')
                     AND j.status IN('PENDING','PROCESSING')
                )
              RETURNING channel_id`,
            [item.channelId, item.scanStatus, item.lastChecked],
          );
          if (!reopened.rowCount) {
            await client.query('ROLLBACK');
            skipped += 1;
            continue;
          }
          channel.scan_status = 'ENRICHMENT_PENDING';
        }
        accepted = await enqueueRecovery(channel, decision.reasonCodes, client);
        if (accepted) {
          await client.query(
            `INSERT INTO operational_enrichment_recovery_events(event_key,channel_id,job_id,prior_scan_status,reason_codes,policy_version)
             VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(event_key) DO NOTHING`,
            [
              `${CYCLE_PREFIX}${item.channelId}:${item.latestJobId || 'none'}:attempt:${item.latestJobAttempts || 0}:cycle:${cycle}`,
              item.channelId,
              item.latestJobId || 'none',
              item.scanStatus,
              JSON.stringify(decision.reasonCodes),
              CLASSIFICATION_RESOLUTION_RECOVERY_POLICY_VERSION,
            ],
          );
          await client.query('COMMIT');
        } else {
          // Roll back the reopen; a blocked enqueue must leave the channel in
          // the state the bounded sweep selected, not ownerless PENDING work.
          await client.query('ROLLBACK');
        }
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      if (!accepted) {
        if (item.tradingStatus !== 'UNCERTAIN') {
          // Confirmed orphans never materialize human reviews (the review
          // path is UNCERTAIN-only); a blocked enqueue is a plain skip here.
          skipped += 1;
          await recordClassificationResolutionBackoff(db, item, ['RECOVERY_ENQUEUE_BLOCKED_CONFIRMED']);
          continue;
        }
        const review = await materializeReview({
          channelId: item.channelId,
          reasonCode: 'RECOVERY_ENQUEUE_BLOCKED',
          reasonCodes: ['MACHINE_EXHAUSTED_UNCERTAIN', ...decision.reasonCodes],
          evidenceSummary: { latestJobStatus: item.latestJobStatus, recoveryCycles: item.recoveryCycles },
        });
        if (review.materialized) exhaustedReviews += 1;
        else {
          skipped += 1;
          await recordClassificationResolutionBackoff(db, item, ['EXHAUSTED_REVIEW_NOT_MATERIALIZED', review.reason || 'UNKNOWN']);
        }
        continue;
      }
      enqueued += 1;
    } catch (error) {
      failures += 1;
      // Keep a deterministic failing head row from starving the rest of the
      // batch on every sweep. The exclusion is short-lived so transient
      // failures are retried after the backoff.
      await recordClassificationResolutionBackoff(db, item, ['ROW_APPLY_FAILED', 'CLASSIFICATION_RESOLUTION']);
      console.warn(JSON.stringify({
        event: 'classification_resolution_recovery_item_failed',
        channelId: item.channelId,
        action: item.action,
        reason: String(error instanceof Error ? error.message : error).slice(0, 300),
        timestamp: new Date().toISOString(),
      }));
    }
  }
  return { dryRun, cutoff, scanned: items.length, enqueued, exhaustedReviews, permanentFailures, skipped, failures, items };
}
