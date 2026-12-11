import { getDb } from '../db';
import { enqueueQwenClassification } from './worker';

const PROJECTOR_INTERVAL_MS = 10 * 60_000;
let lastProjectorRunMs = 0;

/**
 * Projects parked UNCERTAIN channels with stored evidence into the Qwen lane,
 * oldest-first. Discovery queues are never touched. Throttled to 10 minutes;
 * `force` bypasses the throttle (tests/operators).
 */
export async function runQwenProjectorSweep(options: {
  force?: boolean;
  limit?: number;
  nowMs?: number;
  deps?: {
    loadParkedChannels?: (limit: number) => Promise<string[]>;
    enqueue?: (channelId: string) => Promise<string | null>;
  };
} = {}): Promise<{ enqueued: number; skipped: number; throttled: boolean }> {
  const nowMs = options.nowMs ?? Date.now();
  if (!options.force && nowMs - lastProjectorRunMs < PROJECTOR_INTERVAL_MS) {
    return { enqueued: 0, skipped: 0, throttled: true };
  }
  lastProjectorRunMs = nowMs;
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? Number(process.env.QWEN_PROJECTOR_BATCH || '25')) || 25));
  const loadParkedChannels = options.deps?.loadParkedChannels ?? (async (batch: number) => {
    const db = await getDb();
    const res = await db.query(
      `SELECT c.channel_id FROM channels c
       WHERE c.trading_status='UNCERTAIN'
         AND EXISTS (SELECT 1 FROM evidence_documents e
                     WHERE e.channel_id=c.channel_id AND length(coalesce(e.normalized_text,'')) > 0)
       ORDER BY c.created_at ASC, c.channel_id ASC
       LIMIT $1`,
      [batch],
    );
    return res.rows.map((row: any) => String(row.channel_id));
  });
  const enqueue = options.deps?.enqueue ?? enqueueQwenClassification;
  const channelIds = await loadParkedChannels(limit);
  let enqueued = 0;
  for (const channelId of channelIds) {
    const id = await enqueue(channelId);
    if (id) enqueued += 1;
  }
  return { enqueued, skipped: channelIds.length - enqueued, throttled: false };
}
