import type { DurableJob } from '../dbCore';
import { getChannelById } from '../db';
import type { DiscoverySource } from '../../src/types';
import type { DiscoveredChannelRaw } from '../youtube';
import { enqueueAdmissionRediscoveryVerification, enqueueAdmissionVerification, findAdmissionCandidate, getAdmissionMode } from './store';
import { formatPgErrorDiagnostics, resumeAdmittedCandidate, verifyAdmissionCandidate } from './index';
import { isRejectedAdmissionStatus, isWaitingAdmissionStatus } from './types';
import type { AdmissionCandidateInput, AdmissionEvidence } from './types';

export const ADMISSION_VERIFICATION_JOB_TYPE = 'VERIFY_CHANNEL_ADMISSION';

export interface AdmissionWorkerOverrides {
  /** Deterministic fixture seam for lifecycle tests. */
  evidenceOverride?: AdmissionEvidence;
}

/**
 * Provider deferrals deliberately do not advance the candidate's evidence
 * attempt counter. Their retry key therefore follows the durable job's own
 * attempt number; otherwise every deferral would reuse `retry:2` while that
 * job is still PROCESSING and no successor would be scheduled. Evidence
 * retries still follow the candidate attempt count.
 */
export function nextAdmissionVerificationAttempt(input: {
  status: string;
  jobAttempt?: number;
  candidateAttempts?: number;
}): number {
  if (input.status === 'PROVIDER_DEFERRED') {
    return Math.max(2, Number(input.jobAttempt || 1) + 1);
  }
  return Math.max(2, Number(input.candidateAttempts || 0) + 1);
}

export async function processAdmissionVerificationJob(job: DurableJob, overrides: AdmissionWorkerOverrides = {}): Promise<void> {
  if ((await getAdmissionMode()) === 'OFF') throw new Error('ADMISSION_MODE_OFF');
  const payload = job.payload as Record<string, any>;
  const channelId = String(payload.channelId || '');
  if (!channelId) throw new Error('ADMISSION_JOB_CHANNEL_ID_REQUIRED');
  const row = await findAdmissionCandidate(channelId);
  if (!row) return;
  if (isRejectedAdmissionStatus(row.status)) {
    return;
  }
  const candidate = (payload.candidate || {
    channelId,
    channelName: row.channel_name,
    youtubeUrl: row.youtube_url,
    description: row.raw_observation?.description || '',
    videoTitles: row.raw_observation?.videoTitles || [],
    videoDescriptions: row.raw_observation?.videoDescriptions || [],
    matchedDocument: row.matched_document,
    locationTag: typeof row.raw_observation?.locationTag === 'string' ? row.raw_observation.locationTag : undefined,
    quotaOrigin: row.raw_observation?.quotaOrigin === 'PROBE' ? 'PROBE' : undefined,
  }) as DiscoveredChannelRaw;
  const input: AdmissionCandidateInput = {
    candidate,
    targetCountry: String(payload.targetCountry || row.target_country || ''),
    source: String(payload.source || row.source) as DiscoverySource,
    query: payload.query ? String(payload.query) : undefined,
    queryId: payload.queryId ? Number(payload.queryId) : row.query_id || undefined,
    queryRunId: payload.queryRunId ? String(payload.queryRunId) : row.query_run_id || undefined,
    discoveryJobId: payload.discoveryJobId ? String(payload.discoveryJobId) : row.job_id || undefined,
    pageNumber: payload.pageNumber ? Number(payload.pageNumber) : row.page_number || undefined,
    resultRank: payload.resultRank ? Number(payload.resultRank) : row.result_rank || undefined,
  };
  const existingChannel = await getChannelById(channelId);
  if (['ADMITTED', 'ADMITTED_AMBIGUOUS'].includes(row.status)) {
    const resumed = await resumeAdmittedCandidate(input, row);
    if (resumed) return;
    // A terminal admission must never fall through to fresh verification just
    // because its channel projection is missing. Keep the durable result and
    // let the job retry the recovery path.
    throw new Error('ADMISSION_RESUME_FAILED');
  }
  const legacyRevalidation = existingChannel?.scan_status === 'INTAKE_DEFERRED' || existingChannel?.scan_status === 'CLASSIFICATION_PENDING';
  let result;
  try {
    result = await verifyAdmissionCandidate(input, {
      row,
      existingChannel,
      jobId: job.id,
      runId: input.queryRunId,
      archiveRejectedExistingChannel: legacyRevalidation,
      evidenceOverride: overrides.evidenceOverride,
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: 'verify_channel_admission_failed',
      jobId: job.id,
      channelId,
      ...formatPgErrorDiagnostics(error),
      timestamp: new Date().toISOString(),
    }));
    throw error;
  }

  if (isWaitingAdmissionStatus(result.status)) {
    const refreshed = await findAdmissionCandidate(channelId);
    // Guardrail 2: a SCHEDULED waiting candidate (next_check_at set) must
    // never complete without a durable successor. The retry key follows
    // the durable job attempt for provider deferrals (attempt-free), so
    // reopen_blocked is expected whenever that attempt's successor
    // already completed; fall back to the reopen-safe rediscovery enqueue
    // (deterministic evidence-digest key) instead of throwing into
    // ordinary job retry, where exhausted attempts would strand the
    // candidate with no wake-up. Unscheduled semantic holds
    // (WAITING_EVIDENCE with null next_check_at) deliberately park until
    // rediscovery — scheduling them would reopen-loop with no delay.
    if (refreshed?.next_check_at) {
      const successorInput = {
        candidate: input,
        attempt: nextAdmissionVerificationAttempt({
          status: result.status,
          jobAttempt: Number(payload.attempt || 1),
          candidateAttempts: Number(refreshed.attempts || 0),
        }),
        retryKind: result.status === 'PROVIDER_DEFERRED' ? 'provider' as const : 'evidence' as const,
        priority: result.priority,
        runAfter: refreshed.next_check_at,
      };
      let queued = await enqueueAdmissionVerification(successorInput).catch(() => null);
      if (!queued || queued.id === job.id || queued.reopen_blocked
        || (queued.status !== 'PENDING' && queued.status !== 'PROCESSING')) {
        queued = await enqueueAdmissionRediscoveryVerification({
          candidate: input,
          row: refreshed,
          // Provider-deferred passes do not advance row.attempts; the
          // fallback key must follow this job's attempt (see store) or a
          // rediscovery job deferring again would key onto itself.
          jobAttempt: Number(payload.attempt || 1),
        }).catch(() => null);
      }
      if (!queued || queued.id === job.id || queued.reopen_blocked
        || (queued.status !== 'PENDING' && queued.status !== 'PROCESSING')) {
        throw new Error('ADMISSION_RETRY_NOT_QUEUED');
      }
    }
  }
}
