import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ACTIVE_CLASSIFICATION_JOB_TYPES,
  ACTIVE_ENRICHMENT_JOB_TYPES,
  STAGE1_ACTIVE_JOB_TYPES,
  getActiveJobsForChannels,
  getAppSettings,
  stage1PageBatchingEnabled,
} from './dbCore.ts';

const dbCoreSource = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
const queueSource = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
const nominationStoreSource = readFileSync(new URL('./candidateAdmission/store.ts', import.meta.url), 'utf8');
const migrationSource = readFileSync(new URL('./db/migrations/224_active_channel_type_index.sql', import.meta.url), 'utf8');

test('stage1PageBatchingEnabled defaults on and honors explicit rollback tokens', () => {
  assert.equal(stage1PageBatchingEnabled({} as NodeJS.ProcessEnv), true);
  assert.equal(stage1PageBatchingEnabled({ STAGE1_PAGE_BATCHING_ENABLED: '' } as NodeJS.ProcessEnv), true);
  assert.equal(stage1PageBatchingEnabled({ STAGE1_PAGE_BATCHING_ENABLED: 'true' } as NodeJS.ProcessEnv), true);
  assert.equal(stage1PageBatchingEnabled({ STAGE1_PAGE_BATCHING_ENABLED: '1' } as NodeJS.ProcessEnv), true);
  assert.equal(stage1PageBatchingEnabled({ STAGE1_PAGE_BATCHING_ENABLED: 'unexpected' } as NodeJS.ProcessEnv), true);
  for (const offValue of ['false', 'FALSE', '0', 'off', 'no']) {
    assert.equal(stage1PageBatchingEnabled({ STAGE1_PAGE_BATCHING_ENABLED: offValue } as NodeJS.ProcessEnv), false);
  }
});

test('batch helpers short-circuit cleanly on empty inputs without touching DB', async () => {
  const prevUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    assert.equal((await getActiveJobsForChannels([])).size, 0);
    assert.equal((await getActiveJobsForChannels(['', '   '])).size, 0);
    assert.equal((await getActiveJobsForChannels(['UC1'], [])).size, 0);
    assert.equal((await getAppSettings([])).size, 0);
    assert.equal((await getAppSettings(['', '   '])).size, 0);
  } finally {
    if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl;
  }
});

test('STAGE1_ACTIVE_JOB_TYPES covers admission, classification, and enrichment active lookups', () => {
  assert.ok(STAGE1_ACTIVE_JOB_TYPES.includes('VERIFY_CHANNEL_ADMISSION'));
  for (const type of ACTIVE_CLASSIFICATION_JOB_TYPES) {
    assert.ok(STAGE1_ACTIVE_JOB_TYPES.includes(type), `missing classification type ${type}`);
  }
  for (const type of ACTIVE_ENRICHMENT_JOB_TYPES) {
    assert.ok(STAGE1_ACTIVE_JOB_TYPES.includes(type), `missing enrichment type ${type}`);
  }
});

test('migration 224 follows concurrent pre-builder pattern and matches ensureActiveChannelTypeIndex', () => {
  assert.match(migrationSource, /idx_jobs_active_channel_type/);
  assert.match(migrationSource, /SET LOCAL lock_timeout = '10s'/);
  assert.match(migrationSource, /indisvalid/);
  assert.match(migrationSource, /indisready/);
  assert.match(migrationSource, /create it CONCURRENTLY out-of-band before applying migration 224/);
  assert.match(dbCoreSource, /async function ensureActiveChannelTypeIndex/);
  assert.match(dbCoreSource, /SELECT 1 FROM schema_migrations WHERE version=224/);
  assert.match(dbCoreSource, /if \(!migration224\.rowCount\) await ensureActiveChannelTypeIndex\(client\);/);
});

test('queueManager batches page settings and active jobs once per page while preserving fallbacks, live terminal recheck, and line-30 nomination lookup', () => {
  const prefetchStart = queueSource.indexOf('const pageBatchingEnabled = stage1PageBatchingEnabled();');
  const loopStart = queueSource.indexOf('for (const [index, raw] of loopChannels.entries()) {', prefetchStart);
  assert.ok(prefetchStart > 0 && loopStart > prefetchStart);
  const prefetchBlock = queueSource.slice(prefetchStart, loopStart);
  assert.match(prefetchBlock, /pageSettings = await getAppSettings\(\[/);
  assert.match(prefetchBlock, /admissionModeFromOverrides\(process\.env\.CHANNEL_ADMISSION_MODE, null\)/);
  assert.match(prefetchBlock, /getActiveJobsForChannels\(channelIds\)/);

  const loopEnd = queueSource.indexOf('const channelLoopEndMs = Date.now();', loopStart);
  const loopBlock = queueSource.slice(loopStart, loopEnd);
  assert.match(loopBlock, /pageLedgerEnabled === undefined \? undefined : \{ ledgerEnabled: pageLedgerEnabled \}/);
  assert.match(loopBlock, /admissionMode:\s*pageAdmissionMode,/);
  assert.match(loopBlock, /activeJobTypesByChannel,/);
  assert.doesNotMatch(loopBlock, /getAppSettings\(|getActiveJobsForChannels\(/);

  const admitStart = queueSource.indexOf('export async function admitDiscoveredChannel(');
  const admitEnd = queueSource.indexOf('export async function processClassificationJob(', admitStart);
  const admitBlock = queueSource.slice(admitStart, admitEnd > admitStart ? admitEnd : undefined);
  assert.match(admitBlock, /await hasActiveAdmissionJob\(raw\.channelId\)/);
  assert.match(admitBlock, /if \(!activeEnrichmentJob && terminalScanStatusForConfirmedRediscovery\(existing\.scan_status, false\) !== existing\.scan_status\) \{[\s\S]*?await hasActiveEnrichmentJob\(existing\.channel_id\)/);
  assert.match(admitBlock, /await hasActiveClassificationJob\(raw\.channelId\)/);

  assert.match(queueSource, /pageSettings \? \(pageSettings\.get\(key\) \?\? defaultValue\) : await getAppSetting\(key, defaultValue\)/);

  // Phase 1 decision: keep fresh per-channel channels lookup in recordNomination untouched.
  assert.match(nominationStoreSource, /SELECT country_status,trading_status,scan_status FROM channels WHERE channel_id=\$1/);
  assert.match(nominationStoreSource, /if\(typeof options\?\.ledgerEnabled==='boolean'\)/);
});

test('recordQueryRunSightings uses bulk unnest inserts with assertMinimalPayload validation and rollback switch', () => {
  assert.match(dbCoreSource, /async function appendOutcomesWith\(/);
  assert.match(dbCoreSource, /assertMinimalPayload\(event\.payload\);/);
  assert.match(dbCoreSource, /INSERT INTO outcome_events\([\s\S]*?SELECT \* FROM unnest\(/);
  assert.match(dbCoreSource, /INSERT INTO channel_sightings\([\s\S]*?SELECT \* FROM unnest\(/);
  assert.match(dbCoreSource, /ON CONFLICT\(query_run_id,channel_id,search_lane,page_number\) DO NOTHING/);
  assert.match(dbCoreSource, /ON CONFLICT\(event_key\) DO NOTHING/);
  assert.match(dbCoreSource, /if \(stage1PageBatchingEnabled\(\)\)/);
});
