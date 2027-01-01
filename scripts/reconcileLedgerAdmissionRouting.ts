/**
 * Conservative, repeatable reconciliation for `community_acquisition_url_state`
 * using the existing pure URL classifiers via `classifyLedgerRowPolicy`.
 *
 * DRY-RUN BY DEFAULT. Pass `--apply` explicitly to perform any UPDATE.
 * Never mutates eligible domains, transient network/rate-limit failures, or
 * STATIC_ONLY URLs that have not yet received a completed static inspection.
 */
import { pathToFileURL } from 'node:url';
import { createOperatorWriteDbPool, createReadOnlyDbPool } from '../server/dbCore';
import { classifyLedgerRowPolicy, readRelevanceEnforcementEnabled } from '../server/communityAcquisitionWorkStore';
import { canonicalSiteIdentity } from '../server/siteIdentity';
import type { CachedSiteInspection } from '../server/siteInspectionCache';

const BATCH_SIZE = 2000;
const SAMPLES_PER_REASON = 5;

export interface ReconciliationSummary {
  mode: 'dry-run' | 'apply';
  scanned: number;
  wouldResolve: number;
  resolved: number;
  keptPending: number;
  keptForFinalStaticPass: number;
  relevanceEnforcementEnabled: boolean;
  byTerminalReason: Record<string, number>;
  byAdmissionReason: Record<string, number>;
  samples: Record<string, Array<{
    channelId: string;
    url: string;
    attempts: number;
    lastFailureClass: string | null;
    lastOutcome: string | null;
    admissionReason: string;
  }>>;
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseJsonArray(value: unknown): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return [];
    }
  }
  return [];
}

function parseIsoDate(value: unknown): string | null {
  if (!value) return null;
  const parsed = new Date(value as string | number | Date);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

export function parseReconcileLimit(rawLimit: string | undefined): number | undefined {
  if (rawLimit === undefined) return undefined;
  const trimmed = rawLimit.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --limit value "${rawLimit}": expected a positive integer.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid --limit value "${rawLimit}": expected a positive integer.`);
  }
  return parsed;
}

export function toCachedInspection(row: any): CachedSiteInspection {
  return {
    siteIdentity: String(row.site_identity),
    identityTier: String(row.identity_tier || ''),
    canonicalUrl: String(row.canonical_url || ''),
    finalUrl: row.final_url ? String(row.final_url) : null,
    outcome: String(row.outcome || ''),
    retryable: row.retryable === true,
    httpStatus: row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
    failureClass: String(row.failure_class || ''),
    detail: String(row.detail || ''),
    payloadChecksum: row.payload_checksum ? String(row.payload_checksum) : null,
    candidates: parseJsonArray(row.candidates),
    observations: parseJsonArray(row.observations),
    communityIntents: parseJsonArray(row.community_intents),
    renderedCovered: row.rendered_covered === true,
    lastObservedAt: parseIsoDate(row.last_observed_at),
    sourceChannelId: row.source_channel_id ? String(row.source_channel_id) : null,
    claimStatus: row.claim_status ? String(row.claim_status) : null,
    pendingClaims: parseJsonObject(row.pending_claims) as CachedSiteInspection['pendingClaims'],
    provenance: parseJsonObject(row.provenance),
  };
}

function rawTimestampKey(row: any): string | null {
  if (typeof row.last_observed_at_raw === 'string' && row.last_observed_at_raw.trim()) {
    return row.last_observed_at_raw.trim();
  }
  if (typeof row.last_observed_at === 'string' && row.last_observed_at.trim()) {
    return row.last_observed_at.trim();
  }
  return parseIsoDate(row.last_observed_at);
}

export async function runLedgerAdmissionRoutingReconciliation(options: {
  apply?: boolean;
  limit?: number;
  nowMs?: number;
  relevanceEnforcementEnabled?: boolean;
  db?: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
} = {}): Promise<ReconciliationSummary> {
  const apply = options.apply === true;
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit <= 0)) {
    throw new Error(`Invalid limit value "${String(options.limit)}": expected a positive integer.`);
  }
  const maxRows = options.limit ?? Number.POSITIVE_INFINITY;
  // Never use getDb(): it runs migrations and seeds defaults even for dry-run reports.
  const ownedPool = options.db
    ? null
    : (apply
      ? createOperatorWriteDbPool('ledger-admission-routing-apply')
      : createReadOnlyDbPool('ledger-admission-routing-dry-run'));
  let readClient: Awaited<ReturnType<NonNullable<typeof ownedPool>['connect']>> | null = null;
  let readTxOpen = false;
  try {
    if (!apply && ownedPool) {
      readClient = await ownedPool.connect();
      await readClient.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      readTxOpen = true;
    }
    const db = options.db || readClient || ownedPool!;
    const relevanceEnforcementEnabled = options.relevanceEnforcementEnabled !== undefined
      ? options.relevanceEnforcementEnabled
      : await readRelevanceEnforcementEnabled(db);

    const summary: ReconciliationSummary = {
      mode: apply ? 'apply' : 'dry-run',
      scanned: 0,
      wouldResolve: 0,
      resolved: 0,
      keptPending: 0,
      keptForFinalStaticPass: 0,
      relevanceEnforcementEnabled,
      byTerminalReason: {},
      byAdmissionReason: {},
      samples: {},
    };

    let siteInspectionsAvailable = true;
    if (readClient) {
      const regRes = await readClient.query(`SELECT to_regclass('public.site_inspections') IS NOT NULL AS exists`);
      siteInspectionsAvailable = regRes.rows[0]?.exists === true;
    }

    let cursor = '';
    while (summary.scanned < maxRows) {
      const batchLimit = Math.min(BATCH_SIZE, maxRows - summary.scanned);
      const res = await db.query(
        `SELECT work_key, state, channel_id, url, priority, never_executed, attempts,
                last_outcome, last_failure_class, terminal_evidence
           FROM community_acquisition_url_state
          WHERE state IN ('PENDING', 'PARKED_INFRA')
            AND work_key > $1
          ORDER BY work_key ASC
          LIMIT $2`,
        [cursor, batchLimit],
      );
      const rows = Array.isArray(res.rows) ? res.rows : [];
      if (rows.length === 0) break;
      cursor = String(rows[rows.length - 1].work_key);

      // Load matching site_inspections once per batch for conservative cross-channel reuse.
      // Select last_observed_at::text to preserve Postgres microsecond precision in the
      // EXISTS race guard (JS Date.toISOString truncates to milliseconds).
      const identities = Array.from(new Set(
        rows
          .map(row => canonicalSiteIdentity(String(row.url || ''))?.siteIdentity)
          .filter((id): id is string => Boolean(id)),
      ));
      const inspectionByIdentity = new Map<string, { cached: CachedSiteInspection; rawObservedAt: string | null }>();
      if (siteInspectionsAvailable && identities.length > 0) {
        let cachedRows: any[] = [];
        if (readClient) await readClient.query('SAVEPOINT sp_site_inspections');
        try {
          const cachedRes = await db.query(
            `SELECT site_identity, identity_tier, canonical_url, final_url, outcome,
                    retryable, http_status, failure_class, detail, payload_checksum,
                    candidates, observations, community_intents, rendered_covered, last_observed_at,
                    last_observed_at::text AS last_observed_at_raw,
                    source_channel_id, claim_status, pending_claims, provenance
               FROM site_inspections
              WHERE site_identity = ANY($1::text[])`,
            [identities],
          );
          if (readClient) await readClient.query('RELEASE SAVEPOINT sp_site_inspections');
          cachedRows = Array.isArray(cachedRes.rows) ? cachedRes.rows : [];
        } catch (error) {
          if (readClient) {
            await readClient.query('ROLLBACK TO SAVEPOINT sp_site_inspections').catch(() => undefined);
            await readClient.query('RELEASE SAVEPOINT sp_site_inspections').catch(() => undefined);
          }
          if ((error as { code?: unknown } | null)?.code !== '42P01') throw error;
          siteInspectionsAvailable = false;
        }
        for (const cachedRow of cachedRows) {
          const mapped = toCachedInspection(cachedRow);
          inspectionByIdentity.set(mapped.siteIdentity, {
            cached: mapped,
            rawObservedAt: rawTimestampKey(cachedRow),
          });
        }
      }

      const toResolve: Array<{
        work_key: string;
        state: string;
        terminal_reason: string;
        patch: Record<string, unknown>;
        last_outcome: string | null;
        last_failure_class: string | null;
        attempts: number;
        priority: number;
        never_executed: boolean;
        expected_terminal_evidence: Record<string, unknown>;
        cache_site_identity: string | null;
        cache_outcome: string | null;
        cache_observed_at: string | null;
        cache_failure_class: string | null;
        channelId: string;
        url: string;
        admissionReason: string;
      }> = [];

      for (const row of rows) {
        summary.scanned += 1;
        const url = String(row.url || '');
        const identity = canonicalSiteIdentity(url)?.siteIdentity;
        const cacheEntry = identity ? inspectionByIdentity.get(identity) ?? null : null;
        const cached = cacheEntry ? cacheEntry.cached : null;
        const rowEvidence = parseJsonObject(row.terminal_evidence) || {};
        const decision = classifyLedgerRowPolicy({
          url,
          priority: Number(row.priority ?? 100),
          neverExecuted: row.never_executed === true,
          lastOutcome: row.last_outcome ? String(row.last_outcome) : null,
          lastFailureClass: row.last_failure_class ? String(row.last_failure_class) : null,
          terminalEvidence: rowEvidence,
          siteInspection: cached,
          nowMs: options.nowMs,
          relevanceEnforcementEnabled,
        });

        summary.byAdmissionReason[decision.admissionReason] = (summary.byAdmissionReason[decision.admissionReason] || 0) + 1;

        if (decision.action !== 'RESOLVE' || !decision.terminalReason) {
          summary.keptPending += 1;
          if (decision.eligibleForFinalStaticPass) summary.keptForFinalStaticPass += 1;
          continue;
        }

        const isBarrier = decision.terminalReason === 'LOGIN_WALL'
          || decision.terminalReason === 'PAYWALL_WALL'
          || decision.terminalReason === 'PERMANENT_ACCESS_BLOCK';
        const usedCache = Boolean(
          cacheEntry && (decision.terminalReason === 'CROSS_CHANNEL_NO_MATCH' || isBarrier),
        );

        toResolve.push({
          work_key: String(row.work_key),
          state: String(row.state || 'PENDING'),
          terminal_reason: decision.terminalReason,
          patch: {
            admissionRoute: decision.admissionRoute,
            admissionReason: decision.admissionReason,
            policyVersion: decision.policyVersion,
            retiredBy: 'reconcileLedgerAdmissionRouting',
          },
          last_outcome: row.last_outcome ?? null,
          last_failure_class: row.last_failure_class ?? null,
          attempts: Number(row.attempts ?? 0),
          priority: Number(row.priority ?? 100),
          never_executed: row.never_executed === true,
          expected_terminal_evidence: rowEvidence,
          cache_site_identity: usedCache && cacheEntry ? cacheEntry.cached.siteIdentity : null,
          cache_outcome: usedCache && cacheEntry ? cacheEntry.cached.outcome : null,
          cache_observed_at: usedCache && cacheEntry ? cacheEntry.rawObservedAt : null,
          cache_failure_class: usedCache && isBarrier && cacheEntry ? String(cacheEntry.cached.failureClass || '').toUpperCase() : null,
          channelId: String(row.channel_id || ''),
          url,
          admissionReason: decision.admissionReason,
        });
      }

      if (apply && toResolve.length > 0) {
        // Batched optimistic guard ensures reruns, concurrent slice updates,
        // terminal_evidence swaps, priority/execution changes, and concurrent
        // site_inspections mutations (including microsecond-accurate timestamp
        // equality) cannot discard fresh work.
        const hasCacheGuard = toResolve.some(item => item.cache_site_identity !== null);
        const cacheGuardSql = hasCacheGuard
          ? `
              AND (
                x.cache_site_identity IS NULL
                OR EXISTS (
                  SELECT 1
                    FROM site_inspections si
                   WHERE si.site_identity = x.cache_site_identity
                     AND si.outcome = x.cache_outcome
                     AND si.last_observed_at IS NOT DISTINCT FROM x.cache_observed_at::timestamptz
                     AND si.claim_status IS DISTINCT FROM 'PENDING'
                     AND COALESCE(si.provenance->>'coverageBorrowable','') <> 'false'
                     AND (x.cache_outcome <> 'INSPECTED_NO_MATCH' OR (si.retryable IS NOT TRUE AND COALESCE(jsonb_array_length(si.community_intents), 0) = 0))
                     AND (x.cache_failure_class IS NULL OR UPPER(COALESCE(si.failure_class,'')) = x.cache_failure_class)
                )
              )`
          : '';
        const updated = await db.query(
          `UPDATE community_acquisition_url_state AS t
              SET state='RESOLVED',
                  terminal_reason=x.terminal_reason,
                  terminal_evidence=t.terminal_evidence || x.patch,
                  retryable=FALSE,
                  updated_at=now()
             FROM jsonb_to_recordset($1::jsonb) AS x(
               work_key text,
               state text,
               terminal_reason text,
               patch jsonb,
               last_outcome text,
               last_failure_class text,
               attempts integer,
               priority integer,
               never_executed boolean,
               expected_terminal_evidence jsonb,
               cache_site_identity text,
               cache_outcome text,
               cache_observed_at text,
               cache_failure_class text
             )
            WHERE t.work_key=x.work_key
              AND t.state=x.state
              AND t.last_outcome IS NOT DISTINCT FROM x.last_outcome
              AND t.last_failure_class IS NOT DISTINCT FROM x.last_failure_class
              AND t.attempts=x.attempts
              AND t.priority IS NOT DISTINCT FROM x.priority
              AND t.never_executed IS NOT DISTINCT FROM x.never_executed
              AND t.terminal_evidence IS NOT DISTINCT FROM x.expected_terminal_evidence${cacheGuardSql}
            RETURNING t.work_key`,
          [JSON.stringify(toResolve.map(({ channelId: _c, url: _u, admissionReason: _r, ...dbRow }) => dbRow))],
        );
        const updatedRows = Array.isArray(updated.rows) ? updated.rows : [];
        const hasReturning = updatedRows.length > 0 || (updated.rowCount ?? 0) === 0;
        const updatedKeys = hasReturning
          ? new Set(updatedRows.map(r => String(r.work_key)))
          : null;
        const appliedCount = updatedKeys ? updatedKeys.size : (updated.rowCount || 0);
        summary.resolved += appliedCount;
        summary.wouldResolve += toResolve.length;
        for (const item of toResolve) {
          if (updatedKeys && !updatedKeys.has(item.work_key)) continue;
          summary.byTerminalReason[item.terminal_reason] = (summary.byTerminalReason[item.terminal_reason] || 0) + 1;
          const bucket = summary.samples[item.terminal_reason] || (summary.samples[item.terminal_reason] = []);
          if (bucket.length < SAMPLES_PER_REASON) {
            bucket.push({
              channelId: item.channelId,
              url: item.url,
              attempts: item.attempts,
              lastFailureClass: item.last_failure_class,
              lastOutcome: item.last_outcome,
              admissionReason: item.admissionReason,
            });
          }
        }
      } else {
        summary.wouldResolve += toResolve.length;
        for (const item of toResolve) {
          summary.byTerminalReason[item.terminal_reason] = (summary.byTerminalReason[item.terminal_reason] || 0) + 1;
          const bucket = summary.samples[item.terminal_reason] || (summary.samples[item.terminal_reason] = []);
          if (bucket.length < SAMPLES_PER_REASON) {
            bucket.push({
              channelId: item.channelId,
              url: item.url,
              attempts: item.attempts,
              lastFailureClass: item.last_failure_class,
              lastOutcome: item.last_outcome,
              admissionReason: item.admissionReason,
            });
          }
        }
      }

      if (rows.length < batchLimit) break;
    }

    if (readClient && readTxOpen) {
      await readClient.query('COMMIT');
      readTxOpen = false;
    }
    return summary;
  } finally {
    if (readClient) {
      if (readTxOpen) {
        await readClient.query('ROLLBACK').catch(() => undefined);
      }
      readClient.release();
    }
    if (ownedPool) {
      await ownedPool.end().catch(() => undefined);
    }
  }
}

export function writeOutputAndExit(payload: string, code: number): void {
  process.stdout.write(payload, () => {
    process.exitCode = code;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes('--apply');
  const limitArg = process.argv.find(arg => arg.startsWith('--limit='));
  let limit: number | undefined;
  try {
    limit = limitArg ? parseReconcileLimit(limitArg.slice('--limit='.length)) : undefined;
  } catch (err) {
    console.error('[reconcileLedgerAdmissionRouting]', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    limit = Number.NaN;
  }
  if (!Number.isNaN(limit)) {
    runLedgerAdmissionRoutingReconciliation({ apply, limit })
      .then(summary => {
        writeOutputAndExit(`${JSON.stringify(summary, null, 2)}\n`, 0);
      })
      .catch(err => {
        console.error('[reconcileLedgerAdmissionRouting] failed:', err);
        process.exitCode = 1;
      });
  }
}
