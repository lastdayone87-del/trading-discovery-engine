/**
 * Conservative, repeatable reconciliation for `community_acquisition_url_state`
 * using the existing pure URL classifiers via `classifyLedgerRowPolicy`.
 *
 * DRY-RUN BY DEFAULT. Pass `--apply` explicitly to perform any UPDATE.
 * Never mutates eligible domains, transient network/rate-limit failures, or
 * STATIC_ONLY URLs that have not yet received a completed static inspection.
 */
import { getDb } from '../server/db';
import { classifyLedgerRowPolicy } from '../server/communityAcquisitionWorkStore';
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

function toCachedInspection(row: any): CachedSiteInspection {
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
    candidates: Array.isArray(row.candidates) ? row.candidates : [],
    observations: Array.isArray(row.observations) ? row.observations : [],
    renderedCovered: row.rendered_covered === true,
    lastObservedAt: row.last_observed_at ? new Date(row.last_observed_at).toISOString() : null,
    sourceChannelId: row.source_channel_id ? String(row.source_channel_id) : null,
    claimStatus: row.claim_status ? String(row.claim_status) : null,
    pendingClaims: row.pending_claims && typeof row.pending_claims === 'object' ? row.pending_claims : undefined,
    provenance: row.provenance && typeof row.provenance === 'object' ? row.provenance : undefined,
  };
}

export async function runLedgerAdmissionRoutingReconciliation(options: {
  apply?: boolean;
  limit?: number;
  db?: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
} = {}): Promise<ReconciliationSummary> {
  const apply = options.apply === true;
  const maxRows = options.limit && options.limit > 0 ? Math.floor(options.limit) : Number.POSITIVE_INFINITY;
  const db = options.db || await getDb();

  const summary: ReconciliationSummary = {
    mode: apply ? 'apply' : 'dry-run',
    scanned: 0,
    wouldResolve: 0,
    resolved: 0,
    keptPending: 0,
    keptForFinalStaticPass: 0,
    byTerminalReason: {},
    byAdmissionReason: {},
    samples: {},
  };

  let cursor = '';
  while (summary.scanned < maxRows) {
    const batchLimit = Math.min(BATCH_SIZE, maxRows - summary.scanned);
    const res = await db.query(
      `SELECT work_key, channel_id, url, priority, never_executed, attempts,
              last_outcome, last_failure_class, terminal_evidence
         FROM community_acquisition_url_state
        WHERE state = 'PENDING'
          AND work_key > $1
        ORDER BY work_key ASC
        LIMIT $2`,
      [cursor, batchLimit],
    );
    const rows = Array.isArray(res.rows) ? res.rows : [];
    if (rows.length === 0) break;
    cursor = String(rows[rows.length - 1].work_key);

    // Load matching site_inspections once per batch for conservative cross-channel reuse.
    const identities = Array.from(new Set(
      rows
        .map(row => canonicalSiteIdentity(String(row.url || ''))?.siteIdentity)
        .filter((id): id is string => Boolean(id)),
    ));
    const inspectionByIdentity = new Map<string, CachedSiteInspection>();
    if (identities.length > 0) {
      const cachedRes = await db.query(
        `SELECT site_identity, identity_tier, canonical_url, final_url, outcome,
                retryable, http_status, failure_class, detail, payload_checksum,
                candidates, observations, rendered_covered, last_observed_at,
                source_channel_id, claim_status, pending_claims, provenance
           FROM site_inspections
          WHERE site_identity = ANY($1::text[])`,
        [identities],
      );
      for (const cachedRow of Array.isArray(cachedRes.rows) ? cachedRes.rows : []) {
        const mapped = toCachedInspection(cachedRow);
        inspectionByIdentity.set(mapped.siteIdentity, mapped);
      }
    }

    for (const row of rows) {
      summary.scanned += 1;
      const url = String(row.url || '');
      const identity = canonicalSiteIdentity(url)?.siteIdentity;
      const cached = identity ? inspectionByIdentity.get(identity) ?? null : null;
      const decision = classifyLedgerRowPolicy({
        url,
        priority: Number(row.priority ?? 100),
        neverExecuted: row.never_executed === true,
        lastOutcome: row.last_outcome ? String(row.last_outcome) : null,
        lastFailureClass: row.last_failure_class ? String(row.last_failure_class) : null,
        terminalEvidence: row.terminal_evidence && typeof row.terminal_evidence === 'object' ? row.terminal_evidence : {},
        siteInspection: cached,
      });

      summary.byAdmissionReason[decision.admissionReason] = (summary.byAdmissionReason[decision.admissionReason] || 0) + 1;

      if (decision.action !== 'RESOLVE' || !decision.terminalReason) {
        summary.keptPending += 1;
        if (decision.eligibleForFinalStaticPass) summary.keptForFinalStaticPass += 1;
        continue;
      }

      summary.wouldResolve += 1;
      summary.byTerminalReason[decision.terminalReason] = (summary.byTerminalReason[decision.terminalReason] || 0) + 1;
      const bucket = summary.samples[decision.terminalReason] || (summary.samples[decision.terminalReason] = []);
      if (bucket.length < SAMPLES_PER_REASON) {
        bucket.push({
          channelId: String(row.channel_id || ''),
          url,
          attempts: Number(row.attempts ?? 0),
          lastFailureClass: row.last_failure_class ? String(row.last_failure_class) : null,
          lastOutcome: row.last_outcome ? String(row.last_outcome) : null,
          admissionReason: decision.admissionReason,
        });
      }

      if (apply) {
        // Optimistic guard ensures reruns and concurrent slice updates cannot
        // accidentally terminalize eligible or newly changed rows.
        const updated = await db.query(
          `UPDATE community_acquisition_url_state
              SET state='RESOLVED',
                  terminal_reason=$2,
                  terminal_evidence=terminal_evidence || $3::jsonb,
                  retryable=FALSE,
                  updated_at=now()
            WHERE work_key=$1
              AND state='PENDING'
              AND last_outcome IS NOT DISTINCT FROM $4
              AND last_failure_class IS NOT DISTINCT FROM $5
              AND attempts=$6`,
          [
            String(row.work_key),
            decision.terminalReason,
            JSON.stringify({
              admissionRoute: decision.admissionRoute,
              admissionReason: decision.admissionReason,
              policyVersion: decision.policyVersion,
              retiredBy: 'reconcileLedgerAdmissionRouting',
            }),
            row.last_outcome ?? null,
            row.last_failure_class ?? null,
            Number(row.attempts ?? 0),
          ],
        );
        summary.resolved += updated.rowCount || 0;
      }
    }

    if (rows.length < batchLimit) break;
  }

  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const apply = process.argv.includes('--apply');
  const limitArg = process.argv.find(arg => arg.startsWith('--limit='));
  const limit = limitArg ? Number.parseInt(limitArg.slice('--limit='.length), 10) : undefined;
  runLedgerAdmissionRoutingReconciliation({ apply, limit })
    .then(summary => {
      console.log(JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch(err => {
      console.error('[reconcileLedgerAdmissionRouting] failed:', err);
      process.exit(1);
    });
}
