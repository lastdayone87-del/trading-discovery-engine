/**
 * Regression coverage for structural index verification.
 *
 * A same-named index is not proof that the intended index exists: a failed
 * concurrent build can leave an invalid/not-ready entry, and an older or
 * hand-created same-named index can have different columns, uniqueness, or a
 * partial predicate. Both the migration runner and migrations 222/223 must
 * verify the complete catalog definition and fail closed on any mismatch.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { concurrentIndexDefinitionMatches, loadConcurrentIndexState, type ExpectedConcurrentIndex } from './dbCore';

const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
const migration222 = readFileSync(new URL('./db/migrations/222_live_search_run_key_index.sql', import.meta.url), 'utf8');
const migration223 = readFileSync(new URL('./db/migrations/223_confirmed_sighting_reward_index.sql', import.meta.url), 'utf8');

const liveRunExpected: ExpectedConcurrentIndex = {
  keyAttributes: 2,
  columns: ["split_part(idempotency_key, ':'::text, 2)", 'id', 'idempotency_key'],
  predicate: "((status = ANY (ARRAY['PENDING'::text, 'PROCESSING'::text])) AND (idempotency_key ~~ 'search-run:%'::text))",
};

const liveRunRow = {
  indisvalid: true,
  indisready: true,
  correct_table: true,
  indisunique: false,
  amname: 'btree',
  inddata: undefined,
  indnatts: 3,
  indnkeyatts: 2,
  columns: ["split_part(idempotency_key, ':'::text, 2)", 'id', 'idempotency_key'],
  predicate: "((status = ANY (ARRAY['PENDING'::text, 'PROCESSING'::text])) AND (idempotency_key ~~ 'search-run:%'::text))",
};

test('concurrentIndexDefinitionMatches accepts the complete matching definition', () => {
  assert.equal(concurrentIndexDefinitionMatches(liveRunRow, liveRunExpected), true);
  // Whitespace formatting differences from catalog extraction are normalized.
  assert.equal(concurrentIndexDefinitionMatches({
    ...liveRunRow,
    predicate: `  ${String(liveRunRow.predicate).replace(/ /g, '   ')}  `,
  }, liveRunExpected), true);
  assert.equal(concurrentIndexDefinitionMatches({
    indisvalid: true,
    indisready: true,
    correct_table: true,
    indisunique: true,
    amname: 'btree',
    indnatts: 1,
    indnkeyatts: 1,
    columns: ['lower(channel_id)'],
    predicate: null,
  }, {
    keyAttributes: 1,
    columns: ['lower(channel_id)'],
    predicate: null,
    unique: true,
  }), true);
});

test('concurrentIndexDefinitionMatches rejects every structural mismatch', () => {
  const cases: Array<[string, Record<string, any> | undefined, ExpectedConcurrentIndex]> = [
    ['missing row', undefined, liveRunExpected],
    ['invalid index', { ...liveRunRow, indisvalid: false }, liveRunExpected],
    ['not ready index', { ...liveRunRow, indisready: false }, liveRunExpected],
    ['wrong table', { ...liveRunRow, correct_table: false }, liveRunExpected],
    ['unexpected unique', { ...liveRunRow, indisunique: true }, liveRunExpected],
    ['missing unique', { ...liveRunRow, indisunique: false }, { ...liveRunExpected, unique: true }],
    ['wrong access method', { ...liveRunRow, amname: 'hash' }, liveRunExpected],
    ['wrong key attribute count', { ...liveRunRow, indnkeyatts: 3 }, liveRunExpected],
    ['wrong total attribute count (missing INCLUDE)', { ...liveRunRow, indnatts: 2, columns: liveRunRow.columns.slice(0, 2) }, liveRunExpected],
    ['extra attribute', { ...liveRunRow, indnatts: 4, columns: [...liveRunRow.columns, 'extra'] }, liveRunExpected],
    ['missing column', { ...liveRunRow, columns: liveRunRow.columns.slice(1) }, liveRunExpected],
    ['reordered columns', { ...liveRunRow, columns: [liveRunRow.columns[1], liveRunRow.columns[0], liveRunRow.columns[2]] }, liveRunExpected],
    ['different expression', { ...liveRunRow, columns: ["split_part(idempotency_key, ':', 1)", 'id', 'idempotency_key'] }, liveRunExpected],
    ['missing predicate', { ...liveRunRow, predicate: null }, liveRunExpected],
    ['different predicate', { ...liveRunRow, predicate: "(status = 'PENDING'::text)" }, liveRunExpected],
    ['extra predicate', { ...liveRunRow, predicate: `${liveRunRow.predicate} AND true` }, liveRunExpected],
    ['unexpected predicate', { ...liveRunRow, predicate: "(status = 'PENDING'::text)" }, { ...liveRunExpected, predicate: null }],
  ];
  for (const [label, row, expected] of cases) {
    assert.equal(concurrentIndexDefinitionMatches(row, expected), false, label);
  }
});

test('loadConcurrentIndexState binds only referenced placeholders', async () => {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const client = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return { rows: [{ oid: 42 }] };
    },
  };
  const row = await loadConcurrentIndexState(client, 'idx_jobs_live_search_run_keys', 'jobs');
  assert.deepEqual(row, { oid: 42 });
  assert.equal(calls.length, 1);
  const { text, values } = calls[0];
  const placeholders = [...text.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
  const max = Math.max(...placeholders);
  assert.equal(values?.length, max, 'bound parameter count must match the highest placeholder');
  for (let index = 1; index <= max; index += 1) {
    assert.ok(placeholders.includes(index), `placeholder $${index} must be referenced so PostgreSQL can type every bound parameter`);
  }
  assert.deepEqual(values, ['public.idx_jobs_live_search_run_keys', 'public.jobs']);
  assert.match(text, /i\.indrelid = to_regclass\(\$2\)/);
});

test('ensureConcurrentIndex fails closed on a mismatched existing definition and verifies the rebuild', () => {
  assert.match(dbCore, /if \(concurrentIndexDefinitionMatches\(existing, expected\)\) return;/);
  assert.match(dbCore, /await client\.query\(`DROP INDEX CONCURRENTLY IF EXISTS public\.\$\{name\}`\);/);
  assert.match(dbCore, /const built = await loadConcurrentIndexState\(client, name, table\);/);
  assert.match(dbCore, /if \(!concurrentIndexDefinitionMatches\(built, expected\)\) \{\s+throw new Error\(`Index \$\{name\} on public\.\$\{table\} does not match its expected definition after concurrent build\.`\);/);
  assert.match(dbCore, /pg_get_expr\(i\.indpred, i\.indrelid\) AS predicate/);
  assert.match(dbCore, /pg_get_indexdef\(i\.indexrelid, k, true\)/);
  assert.match(dbCore, /FROM generate_series\(1, i\.indnatts\) AS k/);
});

test('migration runner hot-table index builders use complete structural verification', () => {
  for (const name of [
    'ensureQuerySaturationIndexes',
    'ensureAcquisitionReliabilityIndexes',
    'ensurePhase4ScaleIndexes',
    'ensureSearchCapacityIndexes',
    'ensureTerminalJobsRetentionIndex',
    'ensureLiveSearchRunKeyIndex',
    'ensureConfirmedSightingRewardIndex',
  ]) {
    const start = dbCore.indexOf(`async function ${name}(`);
    assert.ok(start >= 0, `${name} must exist`);
    const next = dbCore.indexOf('\nasync function ', start + 10);
    const body = dbCore.slice(start, next > start ? next : undefined);
    assert.match(body, /ensureConcurrentIndex\(/, `${name} must use structural index verification`);
  }
});

test('migrations 222 and 223 validate table, method, uniqueness, counts, predicate, and column expressions', () => {
  for (const migration of [migration222, migration223]) {
    assert.match(migration, /i\.indrelid = 'public\.(?:jobs|channel_sightings)'::regclass/);
    assert.match(migration, /NOT i\.indisunique/);
    assert.match(migration, /am\.amname = 'btree'/);
    assert.match(migration, /i\.indnkeyatts = \d/);
    assert.match(migration, /i\.indnatts = \d/);
    assert.match(migration, /pg_get_expr\(i\.indpred, i\.indrelid\) = '/);
    assert.match(migration, /pg_get_indexdef\(i\.indexrelid, k, true\)/);
    assert.match(migration, /FROM generate_series\(1, i\.indnatts\) k/);
    assert.doesNotMatch(migration, /pg_get_indexdef\(index_oid\) NOT ILIKE/);
    assert.doesNotMatch(migration, /CREATE\s+INDEX\s+CONCURRENTLY/i);
  }
  assert.match(migration222, /i\.indrelid = 'public\.jobs'::regclass/);
  assert.match(migration222, /AND \(idempotency_key ~~ ''search-run:%''::text\)/);
  assert.match(migration222, /\['split_part\(idempotency_key, '':''::text, 2\)', 'id', 'idempotency_key'\]/);
  assert.match(migration223, /i\.indrelid = 'public\.channel_sightings'::regclass/);
  assert.match(migration223, /\(funnel_outcome = ''TRADING_CONFIRMED''::text\)/);
  assert.match(migration223, /\['query_run_id', 'channel_id'\]/);
});
