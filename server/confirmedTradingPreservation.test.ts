import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPageChannelRefresh } from './queueManager';

const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
const ingestionPipeline = readFileSync(new URL('./ingestionPipeline.ts', import.meta.url), 'utf8');
const queueManager = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
const reviewStore = readFileSync(new URL('./reviewStore.ts', import.meta.url), 'utf8');
const channelAdmission = readFileSync(new URL('./channelAdmission/index.ts', import.meta.url), 'utf8');

test('ordinary channel upserts refuse to downgrade a confirmed trading row', () => {
  const start = dbCore.indexOf('export async function upsertChannelWithResult');
  const end = dbCore.indexOf('\n/** Compatibility wrapper', start);
  const source = dbCore.slice(start, end);
  assert.ok(start >= 0 && end > start, 'upsertChannelWithResult must exist');
  assert.match(source, /isConfirmedTradingDowngrade/);
  assert.match(source, /lockedTradingStatus: locked\.trading_status/);
  assert.match(source, /incomingTradingStatus: channel\.trading_status/);
  assert.match(source, /await client\.query\('COMMIT'\);\s*return false;/);
});

test('stale classification outcomes report the authoritative confirmed row', () => {
  assert.match(ingestionPipeline, /function confirmedTradingOutcome/);
  assert.match(ingestionPipeline, /const nonTradingWritten = await upsertChannelWithResult/);
  assert.match(ingestionPipeline, /const withheldWritten = await upsertChannelWithResult/);
  assert.match(ingestionPipeline, /const uncertainWritten = await upsertChannelWithResult/);
  assert.match(ingestionPipeline, /return confirmedTradingOutcome\(authoritative\)/);
});

test('classification jobs defer to the pipeline and reconcile from the durable row', () => {
  const start = queueManager.indexOf('export async function processClassificationJob');
  const end = queueManager.indexOf('\nexport async function', start + 10);
  const source = queueManager.slice(start, end);
  assert.match(source, /processChannelThroughPipeline/);
  assert.match(source, /const channel = await getChannelById\(channelId\) \|\| outcome\.channelRecord/);
});

test('manual recheck and post-approval enrichment refresh community evidence without reclassifying confirmed trading', () => {
  const start = queueManager.indexOf('export async function triggerManualRecheck');
  const end = queueManager.indexOf('\nexport interface SearchExecutionResult', start);
  const source = queueManager.slice(start, end);
  assert.match(source, /channel\.trading_status === 'TRADING_CONFIRMED'/);
  assert.match(source, /inspectAndValidateChannel\(channel, freshCandidate/);
  assert.match(source, /Confirmed trading classification preserved/);
});

test('direct operator manual recheck is the audited correction path for confirmed creators', () => {
  const start = queueManager.indexOf('export async function triggerManualRecheck');
  const end = queueManager.indexOf('\nexport interface SearchExecutionResult', start);
  const source = queueManager.slice(start, end);
  assert.match(source, /const explicitOperatorCorrection = !attribution\?\.jobType/);
  assert.match(source, /SET LOCAL app\.force_review_rescan='on'/);
  assert.match(source, /trading_status='UNCERTAIN'/);
  assert.match(source, /scan_status='ENRICHMENT_PENDING'/);
  assert.match(source, /WHERE channel_id=\$1 AND trading_status='TRADING_CONFIRMED'/);
  assert.match(source, /restoreConfirmedDecisionAfterFailedRecheck/);
  assert.match(source, /confirmedCorrectionSnapshot/);
});

test('operator admission rejection cannot silently no-op on a confirmed row', () => {
  const start = channelAdmission.indexOf("if (input.action === 'REJECT')");
  const end = channelAdmission.indexOf('const recorded = await recordAdmissionOutcome', start);
  const source = channelAdmission.slice(start, end);
  assert.ok(start >= 0 && end > start, 'the admission REJECT branch must exist');
  assert.match(source, /upsertChannelWithResult/);
  assert.match(source, /CONFIRMED_TRADING_REVIEW_REQUIRED/);
});

test('audited review actions are the only direct-SQL escape from a confirmed row', () => {
  assert.match(reviewStore, /if \(input\.action !== 'APPROVE'\)/);
  assert.match(reviewStore, /SET LOCAL app\.force_review_rescan='on'/);
});

test('preserved rediscovery writes use a pre-repair country policy snapshot and report the committed row on conflict', () => {
  const helperStart = queueManager.indexOf('const isPreservedDiscoveryState =');
  const end = queueManager.indexOf('const inline = () => processDiscoveredChannelContained', helperStart);
  assert.ok(helperStart >= 0 && end > helperStart, 'preserved-channel branch must be discoverable');
  assert.match(queueManager.slice(helperStart, end),
    /shouldPreserveExistingChannel\(row, source, false, Date\.now\(\),/);
  assert.match(queueManager.slice(helperStart, end),
    /!shouldReclassifyPreservedCompletedChannel\(row\.scan_status, evaluateLowAudienceGate\(raw\.subscriberCount\), row\.trading_status\)/);
  const branchStart = queueManager.indexOf('if (existing && isPreservedDiscoveryState(existing))', helperStart);
  const branch = queueManager.slice(branchStart, end);
  assert.ok(branchStart > helperStart && branch.length > 0, 'preserved-channel branch body must be discoverable');
  const snapshot = branch.indexOf('const countryPolicySnapshot = countryPolicySnapshotFromRow(existing);');
  const replay = branch.indexOf('await replayVocabularyForRetry(existing, raw, source, input.forceExtraction);');
  const mutation = branch.indexOf('let metadataUpdated = false;');
  assert.ok(snapshot > 0 && replay > snapshot && mutation > replay,
    'country policy snapshot must be captured before the repair pass and mutations');
  assert.match(branch, /upsertChannelWithResult\(existing, countryPolicySnapshot\s*\?\s*\{ requireCountrySnapshot: countryPolicySnapshot \}\s*:\s*undefined\)/);
  assert.match(branch, /if \(written\) return \{ outcome: preservedChannelOutcome\(existing\), pending: false \};/);
  assert.match(branch, /let writeConflict = false;/);
  assert.match(branch, /input\.refreshExistingChannel/);
  assert.match(branch, /writeConflict \? \{ fresh: true \} : undefined/);
  assert.match(branch, /await getChannelById\(existing\.channel_id\)/);
  assert.match(branch, /if \(refreshed\s*&& isPreservedDiscoveryState\(refreshed\)\s*&& !shouldRevalidateConfirmedCountry\(refreshed, false\)\) \{\s*return \{ outcome: preservedChannelOutcome\(refreshed\), pending: false \};\s*\}/);
  assert.match(branch, /existing = refreshed;/);
  const inlineStart = queueManager.indexOf('const inline = () => processDiscoveredChannelContained', branchStart);
  assert.ok(inlineStart > branchStart, 'mirrored inline pipeline must follow the preserved branch');
  const branchWithInline = queueManager.slice(branchStart, inlineStart + 'const inline'.length);
  assert.doesNotMatch(branchWithInline, /return \{ outcome: preservedChannelOutcome\(existing\), pending: false \};\s*\}\s*\n\s*const inline/,
    'the no-write path must refresh and recheck preservation instead of returning the prefetched row');
  assert.doesNotMatch(branch, /if \(metadataUpdated\) await upsertChannel\(existing\);/,
    'preserved metadata updates must not bypass the guarded upsert');
});

test('search page passes one lazy batched preserved-row refresh into admission', () => {
  const loopStart = queueManager.indexOf('const loopChannels =');
  const admitStart = queueManager.indexOf('return admitDiscoveredChannel({', loopStart);
  assert.ok(loopStart > 0 && admitStart > loopStart, 'search page admission loop must be discoverable');
  const setup = queueManager.slice(loopStart, admitStart);
  assert.match(setup, /createPageChannelRefresh\(loopChannels\.map\(channel => channel\.channelId\)/);
  const admitEnd = queueManager.indexOf('});', admitStart);
  const call = queueManager.slice(admitStart, admitEnd + 3);
  assert.match(call, /refreshExistingChannel,/);
});

test('page-scoped preserved-row refresh batches once per page and forces a fresh read on write conflict', async () => {
  let batchCalls = 0;
  let singleCalls = 0;
  const refresh = createPageChannelRefresh(['channel-a', 'channel-b'], {
    getChannelsByIds: async ids => {
      batchCalls += 1;
      return new Map(ids.map(id => [id, { channel_id: id } as any]));
    },
    getChannelById: async id => {
      singleCalls += 1;
      return { channel_id: id } as any;
    },
  });
  assert.equal((await refresh('channel-a'))?.channel_id, 'channel-a');
  assert.equal((await refresh('channel-b'))?.channel_id, 'channel-b');
  assert.equal(await refresh('missing-channel'), null);
  assert.equal(batchCalls, 1, 'all preserved rows on one page share a single batched refresh');
  assert.equal(singleCalls, 0);
  assert.equal((await refresh('channel-b', { fresh: true }))?.channel_id, 'channel-b');
  assert.equal(singleCalls, 1, 'a guarded write conflict forces a fresh authoritative read');
  assert.equal(batchCalls, 1);
});

test('page-scoped preserved-row refresh falls back to per-row reads when the batch query fails', async () => {
  let batchCalls = 0;
  let singleCalls = 0;
  const errors: unknown[] = [];
  const refresh = createPageChannelRefresh(['channel-a', 'channel-b'], {
    getChannelsByIds: async () => {
      batchCalls += 1;
      throw new Error('batch read failed');
    },
    getChannelById: async id => {
      singleCalls += 1;
      return { channel_id: id } as any;
    },
    onBatchError: error => errors.push(error),
  });
  assert.equal((await refresh('channel-a'))?.channel_id, 'channel-a');
  assert.equal((await refresh('channel-b'))?.channel_id, 'channel-b');
  assert.equal(errors.length, 1);
  assert.equal(batchCalls, 1, 'a failed batch must not be retried for each preserved row');
  assert.equal(singleCalls, 2);
});
