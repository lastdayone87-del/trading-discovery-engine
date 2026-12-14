import { getDb } from '../db';
import { enqueueQwenClassification } from './worker';
import { QWEN_MODEL_VERSION_DEFAULT, QWEN_PROMPT_VERSION } from './policy';

const PROJECTOR_INTERVAL_MS = 2 * 60_000;
let lastProjectorRunMs = 0;

/**
 * Projects parked UNCERTAIN channels with stored evidence into the Qwen lane,
 * oldest-first. Discovery queues are never touched. Throttled to 2 minutes;
 * enqueueing also stops at a hard pending-depth cap (see below).
 * `force` bypasses the throttle (tests/operators).
 */
export async function runQwenProjectorSweep(options: {
  force?: boolean;
  limit?: number;
  nowMs?: number;
  deps?: {
    loadParkedChannels?: (limit: number) => Promise<string[]>;
    enqueue?: (channelId: string) => Promise<string | null>;
    countActiveQwenJobs?: () => Promise<number>;
  };
} = {}): Promise<{ enqueued: number; skipped: number; failed: number; throttled: boolean }> {
  const nowMs = options.nowMs ?? Date.now();
  if (!options.force && nowMs - lastProjectorRunMs < PROJECTOR_INTERVAL_MS) {
    return { enqueued: 0, skipped: 0, failed: 0, throttled: true };
  }
  lastProjectorRunMs = nowMs;
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? Number(process.env.QWEN_PROJECTOR_BATCH || '100')) || 100));
  const loadParkedChannels = options.deps?.loadParkedChannels ?? (async (batch: number) => {
    const db = await getDb();
    // Exclude channels already classified on their current evidence by the
    // active model/prompt: a result recorded at-or-after the channel's last
    // update means the stored evidence has not changed since. Without this,
    // CLOUD/UNCERTAIN results leave the channel UNCERTAIN and the same oldest
    // batch would be re-classified every day, starving the backlog.
    const res = await db.query(
      `SELECT c.channel_id FROM channels c
       WHERE c.trading_status='UNCERTAIN'
         AND EXISTS (SELECT 1 FROM evidence_documents e
                     WHERE e.channel_id=c.channel_id AND length(coalesce(e.normalized_text,'')) > 0)
         AND NOT EXISTS (SELECT 1 FROM qwen_classification_results r
                         WHERE r.channel_id=c.channel_id
                           AND r.model_version=$2 AND r.prompt_version=$3
                           AND r.created_at >= c.updated_at)
         AND NOT EXISTS (SELECT 1 FROM jobs j
                         WHERE j.type='QWEN_CLASSIFY_CHANNEL'
                           AND j.status IN ('PENDING','PROCESSING')
                           AND j.payload->>'channelId' = c.channel_id)
         AND NOT EXISTS (SELECT 1 FROM jobs j
                         WHERE j.type='QWEN_CLASSIFY_CHANNEL'
                           AND j.idempotency_key = 'qwen-classify:' || c.channel_id || ':' || to_char(now(),'YYYY-MM-DD'))
         AND NOT EXISTS (SELECT 1 FROM jobs j
                         WHERE j.type='QWEN_CLASSIFY_CHANNEL' AND j.status='FAILED'
                           AND j.payload->>'channelId' = c.channel_id
                           AND j.updated_at > now()-interval '7 days')
         AND NOT EXISTS (SELECT 1 FROM jobs j
                         WHERE j.type='GLM_CLASSIFY_CHANNEL' AND j.status IN ('PENDING','PROCESSING')
                           AND j.payload->>'channelId' = c.channel_id)
       ORDER BY c.created_at ASC, c.channel_id ASC
       LIMIT $1`,
      [batch, process.env.QWEN_MODEL_VERSION || QWEN_MODEL_VERSION_DEFAULT, QWEN_PROMPT_VERSION],
    );
    return res.rows.map((row: any) => String(row.channel_id));
  });
  const enqueue = options.deps?.enqueue ?? enqueueQwenClassification;
  // Hard pending-depth ceiling: projector supply (batch/interval) must never
  // outrun Lightning drain by an unbounded margin. Total pending+processing
  // QWEN jobs are capped regardless of batch/env settings (env-adjustable
  // within [100, 5000], default 500 ≈ a bit over an hour of measured drain).
  const parsedMaxPending = Number(process.env.QWEN_PROJECTOR_MAX_PENDING);
  const maxPending = Number.isFinite(parsedMaxPending) && String(process.env.QWEN_PROJECTOR_MAX_PENDING || '').trim() !== ''
    ? Math.min(5000, Math.max(100, Math.floor(parsedMaxPending)))
    : 500;
  const countActiveQwenJobs = options.deps?.countActiveQwenJobs ?? (async () => {
    const db = await getDb();
    const res = await db.query(`SELECT count(*)::int AS n FROM jobs WHERE type='QWEN_CLASSIFY_CHANNEL' AND status IN ('PENDING','PROCESSING')`);
    return Number(res.rows[0]?.n || 0);
  });
  const activeJobs = await countActiveQwenJobs().catch(() => 0);
  const budget = Math.max(0, maxPending - activeJobs);
  if (budget === 0) {
    console.warn(`[QwenProjector] pending-depth ceiling reached (active=${activeJobs} cap=${maxPending}); skipping sweep enqueue.`);
    return { enqueued: 0, skipped: 0, failed: 0, throttled: false };
  }
  const channelIds = await loadParkedChannels(Math.min(limit, budget));
  let enqueued = 0;
  let failed = 0;
  for (const channelId of channelIds) {
    try {
      const id = await enqueue(channelId);
      if (id) enqueued += 1;
    } catch (error) {
      failed += 1;
      console.warn(`[QwenProjector] enqueue failed for ${channelId}:`, error instanceof Error ? error.message : String(error));
    }
  }
  return { enqueued, skipped: channelIds.length - enqueued - failed, failed, throttled: false };
}
