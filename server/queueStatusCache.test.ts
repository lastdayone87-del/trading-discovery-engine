import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');

test('queue status and pause-state reads are served from brief caches with shared invalidation', () => {
  assert.match(dbCore, /export const QUEUE_STATUS_CACHE_TTL_MS = 1_000;/);
  assert.match(dbCore, /const queueStatusCache = createBriefCache\(loadQueueStatus, QUEUE_STATUS_CACHE_TTL_MS\);/);
  assert.match(dbCore, /const queuePauseStatesCache = createBriefCache\(loadQueuePauseStates, QUEUE_STATUS_CACHE_TTL_MS\);/);
  assert.match(dbCore, /export async function getQueueStatus\(\): Promise<QueueStatus> \{\s*return queueStatusCache\.get\(\);\s*\}/);
  assert.match(dbCore, /export async function getQueuePauseStates\(\): Promise<QueuePauseStates> \{\s*return queuePauseStatesCache\.get\(\);\s*\}/);
  assert.match(dbCore, /export async function getQueuePauseStatesFresh\(\): Promise<QueuePauseStates> \{\s*return loadQueuePauseStates\(\);\s*\}/);
  assert.match(dbCore, /export async function getCommunityRetryStatusFresh\(\): Promise<QueueStatus\['communityRetry'\]> \{\s*return loadCommunityRetryStatus\(\);\s*\}/);
  const invStart = dbCore.indexOf('export function invalidateQueueStatusCache()');
  const invBody = dbCore.slice(invStart, dbCore.indexOf('\n}', invStart) + 2);
  assert.match(invBody, /queueStatusCache\.invalidate\(\);/);
  assert.match(invBody, /queuePauseStatesCache\.invalidate\(\);/);
});

test('hot worker loops use cached pause states instead of full queue status', () => {
  const queueManager = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  assert.match(queueManager, /getQueuePauseStates\(\)/);
  assert.doesNotMatch(queueManager, /getQueueStatus\(\)/);
  assert.doesNotMatch(queueManager, /getQueueStatusFresh\(\)/);
  assert.doesNotMatch(queueManager, /getQueuePauseStatesFresh\(\)/);
});

test('queue pause mutation invalidates the cache only after the write commits', () => {
  const start = dbCore.indexOf('export async function toggleQueuePause');
  assert.ok(start >= 0, 'toggleQueuePause must exist');
  const body = dbCore.slice(start, dbCore.indexOf('\n}', start) + 2);
  const writeAt = body.indexOf('await db.query(');
  const invalidateAt = body.indexOf('invalidateQueueStatusCache()');
  assert.ok(writeAt >= 0, 'the pause mutation must write the control row');
  assert.ok(invalidateAt > writeAt, 'invalidation must follow the committed write');
});
