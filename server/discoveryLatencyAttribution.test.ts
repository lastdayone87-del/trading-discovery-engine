import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRecoveredStaleJobs } from './dbCore';
import { buildSearchLatencyBreakdownMs, completeSearchPhaseTimingsMs, createSearchPhaseTimingsMs } from './queueManager';

test('stale recovery summary groups by type and tracks the oldest stuck lock', () => {
  const now = Date.now();
  const summary = summarizeRecoveredStaleJobs([
    { type: 'SEARCH_YOUTUBE', locked_at: new Date(now - 3_600_000).toISOString() },
    { type: 'SEARCH_YOUTUBE', locked_at: new Date(now - 1_800_000).toISOString() },
    { type: 'ENRICH_CHANNEL', locked_at: new Date(now - 900_000).toISOString() },
  ], now);
  assert.equal(summary.recovered, 3);
  assert.deepEqual(summary.byType, { SEARCH_YOUTUBE: 2, ENRICH_CHANNEL: 1 });
  assert.equal(summary.oldestStuckMs, 3_600_000);
});

test('stale recovery summary tolerates missing lock metadata', () => {
  const summary = summarizeRecoveredStaleJobs([{}, { type: null }], Date.now());
  assert.equal(summary.recovered, 2);
  assert.deepEqual(summary.byType, { UNKNOWN: 2 });
  assert.equal(summary.oldestStuckMs, 0);
});

test('latency buckets are disjoint across quota, retrieval, and processing spans', () => {
  const breakdown = buildSearchLatencyBreakdownMs(1000, 200, 3000, 500, 5000, 8000, 9000);
  assert.deepEqual(breakdown, {
    workerTotalMs: 8000,
    quotaWaitMs: 700,
    retrievalMs: 2500,
    channelProcessingMs: 3000
  });
});

test('channel processing ends at loop end, not at post-loop accounting', () => {
  // Pure-function check: the loop-end timestamp bounds channelProcessingMs
  // while workerTotalMs still covers post-loop work. Capture placement in
  // the worker is guarded by the source-order assertion below.
  const breakdown = buildSearchLatencyBreakdownMs(0, 0, 0, 0, 1000, 2000, 9000);
  assert.equal(breakdown.channelProcessingMs, 1000);
  assert.equal(breakdown.workerTotalMs, 9000);
});

test('loop-end capture precedes post-loop accounting in the SEARCH worker', async () => {
  const fs = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const source = fs.readFileSync(fileURLToPath(new URL('./queueManager.ts', import.meta.url)), 'utf8');
  const captureIdx = source.indexOf('const channelLoopEndMs = Date.now();');
  assert.ok(captureIdx >= 0, 'loop-end capture exists');
  assert.ok(source.indexOf('recordQueryRunSightings(queryRunId', captureIdx) > captureIdx, 'capture precedes sightings persistence');
  assert.ok(source.indexOf('calculateQueryFunnel(', captureIdx) > captureIdx, 'capture precedes funnel evaluation');
});

test('nested top-up waits are not double-counted in retrieval', () => {
  const breakdown = buildSearchLatencyBreakdownMs(0, 100, 1000, 300, 0, 0, 2000);
  assert.equal(breakdown.quotaWaitMs, 400);
  assert.equal(breakdown.retrievalMs, 700);
  assert.equal(buildSearchLatencyBreakdownMs(0, 0, 100, 500, 0, 0, 1000).retrievalMs, 0);
});

test('phase timings attach to the breakdown and residuals stay non-negative', () => {
  const breakdown = buildSearchLatencyBreakdownMs(0, 100, 1000, 100, 1000, 4000, 9000);
  const phases = createSearchPhaseTimingsMs();
  phases.nominationMs = 600;
  phases.routingMs = 2000;
  phases.channelPrefetchMs = 150;
  phases.sightingsPersistMs = 200;
  phases.pageInputsMs = 500;
  phases.pagePersistMs = 300;
  phases.finalizeMs = 1000;
  const completed = completeSearchPhaseTimingsMs(phases, breakdown);
  assert.equal(completed.channelLoopOtherMs, 250);
  assert.equal(completed.workerOtherMs, 2900);
  const withPhases = buildSearchLatencyBreakdownMs(0, 100, 1000, 100, 1000, 4000, 9000, completed);
  assert.deepEqual(withPhases.phases, completed);
});

test('overlapping phase samples clamp residual buckets to zero', () => {
  const breakdown = buildSearchLatencyBreakdownMs(1000, 0, 0, 0, 1000, 1100, 1500);
  const completed = completeSearchPhaseTimingsMs({
    nominationMs: 80,
    routingMs: 80,
    sightingsPersistMs: 100,
    pageInputsMs: 100,
    pagePersistMs: 100,
    finalizeMs: 100,
  }, breakdown);
  assert.equal(completed.channelLoopOtherMs, 0);
  assert.equal(completed.workerOtherMs, 0);
});

test('SEARCH pages batch known-channel reads, active-job lookups, and page-scoped settings with live fallbacks', async () => {
  const fs = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const queue = fs.readFileSync(fileURLToPath(new URL('./queueManager.ts', import.meta.url)), 'utf8');
  const dbCore = fs.readFileSync(fileURLToPath(new URL('./dbCore.ts', import.meta.url)), 'utf8');
  const nominationStore = fs.readFileSync(fileURLToPath(new URL('./candidateAdmission/store.ts', import.meta.url)), 'utf8');
  assert.match(queue, /getChannelsByIds\(channelIds\)/);
  assert.match(queue, /getActiveJobsForChannels\(channelIds\)/);
  assert.match(queue, /pageSettings = await getAppSettings\(\[/);
  assert.match(queue, /stage1PageBatchingEnabled\(\)/);
  const nominationCallStart = queue.indexOf("'INVESTIGATION_QUEUED'");
  const nominationCallEnd = queue.indexOf('searchPhaseTimingsMs.nominationMs +=', nominationCallStart);
  assert.ok(nominationCallStart > 0 && nominationCallEnd > nominationCallStart);
  assert.match(queue.slice(nominationCallStart, nominationCallEnd), /ledgerEnabled:\s*pageLedgerEnabled/,
    'recordNomination should receive the page-scoped ledgerEnabled value when batching succeeds');
  const admitCallStart = queue.indexOf('return admitDiscoveredChannel({');
  const admitCallEnd = queue.indexOf('observePhase: (phase, elapsedMs) => {', admitCallStart);
  assert.ok(admitCallStart > 0 && admitCallEnd > admitCallStart);
  assert.match(queue.slice(admitCallStart, admitCallEnd), /admissionMode:\s*pageAdmissionMode/,
    'admitDiscoveredChannel should receive the page-scoped admissionMode when batching succeeds');
  assert.match(queue.slice(admitCallStart, admitCallEnd), /activeJobTypesByChannel,/,
    'admitDiscoveredChannel should receive the page-scoped activeJobTypesByChannel map');
  assert.match(queue, /existing: prefetchedExisting/);
  assert.match(queue, /updateAutonomousPagePhaseTimings\(\s*queryRunId,\s*pageNumber,\s*pageObservation\.phaseTimingsMs,\s*pageObservation\.elapsedMs,?\s*\)/);
  assert.match(queue, /- searchPhaseTimingsMs\.channelPrefetchMs/);
  assert.match(dbCore, /WHERE c\.channel_id = ANY\(\$1::text\[\]\)/);
  assert.match(nominationStore, /if\(typeof options\?\.ledgerEnabled==='boolean'\)/);
});


test('page timing persistence keeps phases and completed elapsed from the same boundary', async () => {
  const fs = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const queue = fs.readFileSync(fileURLToPath(new URL('./queueManager.ts', import.meta.url)), 'utf8');
  const pageStore = fs.readFileSync(fileURLToPath(new URL('./autonomousPageStore.ts', import.meta.url)), 'utf8');
  assert.match(pageStore, /export async function updateAutonomousPagePhaseTimings\([\s\S]{0,260}elapsedMs\?: number/);
  assert.match(pageStore, /elapsed_ms=COALESCE\(\$4::integer, elapsed_ms\)/);
  assert.match(queue, /const completedAt = Date\.now\(\);/);
  assert.match(queue, /searchPhaseTimingsMs\.pagePersistMs \+= completedAt - pagePersistStartedAt;/);
  assert.match(queue, /pageObservation\.elapsedMs = completedAt - searchWorkerStartMs;/);
  assert.match(queue, /await updateAutonomousPagePhaseTimings\(\s*queryRunId,\s*pageNumber,\s*pageObservation\.phaseTimingsMs,\s*pageObservation\.elapsedMs,?\s*\)/);
  const recoveryAnchors = queue.match(/searchWorkerStartMs: Date\.now\(\) - \(observation\?\.elapsedMs \|\| 0\)/g) || [];
  assert.equal(recoveryAnchors.length, 2,
    'persisted-page recovery and linked-parent recovery both rebuild worker total from completed elapsed_ms');
  const phaseAnchors = queue.match(/phaseTimingsMs: observation\?\.phaseTimingsMs \|\| null/g) || [];
  assert.equal(phaseAnchors.length, 2,
    'both recovery paths attach the persisted completed phase snapshot');
});

test('a strict replay failure after the page commits still saves completed timings without masking the error', async () => {
  const fs = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const queue = fs.readFileSync(fileURLToPath(new URL('./queueManager.ts', import.meta.url)), 'utf8');
  const start = queue.indexOf('const pagePersistStartedAt = Date.now();');
  const end = queue.indexOf('if (!queryResultHold && deferDecision)', start);
  assert.ok(start > 0 && end > start, 'page persistence block must be discoverable');
  const block = queue.slice(start, end);
  assert.match(block, /const saveCompletedPageTimings = async \(\) => \{[\s\S]*?if \(pageTimingsSaved \|\| !pageWriteCompleted\) return;/);
  assert.match(block, /try \{\s*pageWriteCompleted = await recordAutonomousPage\(pageObservation\);[\s\S]*?await replayPageAdmissionOutcomesSafe\(queryRunId, pageNumber, true\);\s*\} catch \(error\) \{[\s\S]*?if \(pageWriteCompleted\) \{\s*try \{ await saveCompletedPageTimings\(\); \} catch \{\}\s*\}\s*throw error;\s*\}/);
  assert.match(block, /await saveCompletedPageTimings\(\);\s*$/);
  assert.match(block, /pageWriteCompleted = await recordAutonomousPage\(pageObservation\);/,
    'duplicate page writers must not own or overwrite the durable timing sample');
});

test('recovered timing totals contain the persisted page-persistence phase', () => {
  const phases = createSearchPhaseTimingsMs();
  phases.nominationMs = 300;
  phases.routingMs = 1700;
  phases.channelPrefetchMs = 200;
  phases.sightingsPersistMs = 400;
  phases.pageInputsMs = 600;
  phases.pagePersistMs = 2500;
  phases.finalizeMs = 500;
  const breakdown = buildSearchLatencyBreakdownMs(0, 500, 2000, 0, 1500, 4500, 10_000);
  const completed = completeSearchPhaseTimingsMs(phases, breakdown);
  assert.equal(completed.pagePersistMs, 2500);
  assert.ok(completed.pagePersistMs <= breakdown.workerTotalMs);
  assert.equal(completed.channelLoopOtherMs, 3000 - 300 - 1700 - 200);
  assert.equal(completed.workerOtherMs, 10_000 - 500 - 2000 - 3000 - (400 + 600 + 2500 + 500));
});
