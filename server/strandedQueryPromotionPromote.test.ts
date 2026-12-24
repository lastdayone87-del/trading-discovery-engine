/**
 * Regression coverage for the bounded stranded-query promotion worker.
 *
 * The worker is background-only and default-off, but when enabled it must
 * serialize across processes, reuse one transaction client for every query,
 * atomically maintain its durable cap, fail closed on malformed policy or
 * counters, keep eligibility counts truthful on skipped inserts, reject
 * malformed-confidence rows in SQL, and bound duplicate history without
 * letting pending PROPOSED candidates permanently block one another.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  STRANDED_DUPLICATE_HISTORY_LIMITS,
  STRANDED_PROMOTION_ENABLED_SETTING,
  STRANDED_PROMOTION_LAST_RUN_SETTING,
  STRANDED_PROMOTION_TOTAL_LIMIT_SETTING,
  STRANDED_PROMOTION_TOTAL_SETTING,
  STRANDED_PROMOTION_CUTOFF_SETTING,
  STRANDED_PROMOTION_COHORT,
  buildDuplicateIndex,
  classifyAgainstDuplicateIndex,
  evaluateStrandedCandidate,
  loadDuplicateHistory,
  loadStrandedCountryPolicy,
  promoteStrandedProposedCandidates,
  strandedCountryPolicyRejection,
  type StrandedMemoryRow,
} from './strandedQueryPromotion';

type Row = Record<string, any>;
interface LoggedQuery {
  conn: string;
  sql: string;
  text: string;
  params: unknown[];
}

class FakePromotionDb {
  settings = new Map<string, string>();
  memoryRows: Row[] = [];
  libraryRows: Row[] = [];
  frontierRows: Row[] = [];
  memoryHistoryRows: Row[] = [];
  surfaceRows: Row[] = [];
  vocabCountries: string[] = ['Australia'];
  excludedRows: Row[] = [];
  existingDedupKeys = new Set<string>();
  insertConflictKeys = new Set<string>();
  proposals = new Map<string, { supportingEvidence: Row; params: unknown[] }>();
  logs: LoggedQuery[] = [];
  screenRejectedCalls: Array<{ batchId: string; rows: Row[] }> = [];
  screenRejectedApplied: string[] = [];
  onBeforeScreenRejected: (() => void) | null = null;
  promotedMemoryCalls: Array<{ batchId: string; rows: Row[] }> = [];
  memoryHistoryParams: unknown[] | null = null;
  rowsQueryParams: unknown[] | null = null;
  failOn: string | null = null;
  failSettingKeys = new Set<string>();
  block: { started: () => void; wait: Promise<void> } | null = null;
  connectCalls = 0;
  releaseCalls = 0;
  baseQueryCalls = 0;

  connect() {
    this.connectCalls += 1;
    const conn = `runner-${this.connectCalls}`;
    // node-postgres forbids overlapping client.query() calls on one checked-out
    // client. Yield once per query so a Promise.all regression would overlap and
    // fail loudly instead of only warning on a real Postgres connection.
    let inFlight = false;
    return Promise.resolve({
      query: async (text: string, params: unknown[] = []) => {
        if (inFlight) throw new Error(`FakePromotionDb: concurrent query on ${conn}`);
        inFlight = true;
        try {
          await new Promise(resolve => setImmediate(resolve));
          return await this.execute(conn, text, params);
        } finally {
          inFlight = false;
        }
      },
      release: () => { this.releaseCalls += 1; },
    });
  }

  query(text: string, params: unknown[] = []) {
    this.baseQueryCalls += 1;
    return this.execute('base', text, params);
  }

  private async execute(conn: string, text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number }> {
    const sql = text.replace(/\s+/g, ' ').trim();
    this.logs.push({ conn, sql, text, params });
    if (this.failOn && sql.includes(this.failOn)) throw new Error(`fake failure on ${this.failOn}`);

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };

    if (sql === 'SELECT setting_value FROM app_settings WHERE setting_key=$1') {
      const key = String(params[0]);
      return { rows: this.settings.has(key) ? [{ setting_value: this.settings.get(key) }] : [], rowCount: 0 };
    }
    if (sql === 'SELECT country FROM country_vocabularies ORDER BY country') {
      return { rows: this.vocabCountries.map(country => ({ country })), rowCount: 0 };
    }
    if (sql === 'SELECT country_name, reason FROM excluded_countries ORDER BY country_name') {
      return { rows: this.excludedRows, rowCount: 0 };
    }
    if (sql === 'SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ($1,$2)') {
      const rows = params
        .map(String)
        .filter(key => this.settings.has(key))
        .map(key => ({ setting_key: key, setting_value: this.settings.get(key) }));
      return { rows, rowCount: 0 };
    }
    if (sql.includes('INSERT INTO app_settings')) {
      const key = String(params[0]);
      const value = String(params[1]);
      if (this.failSettingKeys.has(key)) throw new Error(`fake setting write failure on ${key}`);
      if (sql.includes('RETURNING setting_value')) {
        const current = this.settings.get(key);
        const base = current && /^[0-9]+$/.test(current) ? Number(current) : 0;
        const next = base + Number(value);
        this.settings.set(key, String(next));
        return { rows: [{ setting_value: String(next) }], rowCount: 1 };
      }
      this.settings.set(key, value);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('WITH ranked AS')) {
      this.rowsQueryParams = params;
      if (this.block) {
        this.block.started();
        await this.block.wait;
      }
      // Mirror the production filter enough that fixtures cannot pass only
      // because the simulator returned rows the strict SQL predicate rejects.
      const cutoffMs = Date.parse(String(params[0]));
      const screened = this.memoryRows.filter(row => {
        const metadata = (row.metadata || {}) as Row;
        const status = row.status === undefined ? 'PROPOSED' : String(row.status);
        const firstSeenMs = Date.parse(String(row.first_seen_at));
        return status === 'PROPOSED'
          && !('strandedPromotion' in metadata)
          && !('strandedScreenRejected' in metadata)
          && Number.isFinite(firstSeenMs)
          && firstSeenMs < cutoffMs;
      });
      const limit = Number(params[1]);
      const bounded = Number.isFinite(limit) && limit >= 0 ? screened.slice(0, limit) : screened;
      return { rows: bounded, rowCount: bounded.length };
    }
    if (sql.includes("SELECT country, query, intent FROM (")) {
      return { rows: this.libraryRows, rowCount: this.libraryRows.length };
    }
    if (sql.includes("COALESCE(supporting_evidence->>'nativeTerm', concept) AS query")) {
      return { rows: this.frontierRows, rowCount: this.frontierRows.length };
    }
    if (sql.includes("status IN ('ADMITTED','REJECTED','DUPLICATE')")) {
      this.memoryHistoryParams = params;
      const excluded = new Set((params[1] as unknown[]).map(value => String(value)));
      const rows = this.memoryHistoryRows.filter(row => {
        if (excluded.has(String(row.id))) return false;
        if (row.status !== undefined) {
          return ['ADMITTED', 'REJECTED', 'DUPLICATE'].includes(String(row.status));
        }
        return true;
      });
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT LOWER(ql.country) AS country_key')) {
      return { rows: this.surfaceRows, rowCount: this.surfaceRows.length };
    }
    if (sql.includes('UPDATE query_candidate_memory') && sql.includes("'strandedScreenRejected'")) {
      const rows = JSON.parse(String(params[3])) as Row[];
      this.screenRejectedCalls.push({ batchId: String(params[1]), rows });
      this.onBeforeScreenRejected?.();
      const stable = (value: unknown): string => {
        if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
        if (value && typeof value === 'object') {
          return `{${Object.keys(value as Row).sort().map(key =>
            `${JSON.stringify(key)}:${stable((value as Row)[key])}`).join(',')}}`;
        }
        return JSON.stringify(value ?? null);
      };
      const applied = rows.filter(row => {
        const current = this.memoryRows.find(memory => String(memory.id) === String(row.id));
        if (!current) return false;
        const metadata = (current.metadata || {}) as Row;
        const status = current.status === undefined ? 'PROPOSED' : String(current.status);
        return status === 'PROPOSED'
          && (current.source ?? null) === (row.source ?? null)
          && (current.mode ?? null) === (row.mode ?? null)
          && (current.batch_key ?? null) === (row.batch_key ?? null)
          && stable(current.metadata ?? null) === stable(row.metadata ?? null)
          && !('strandedPromotion' in metadata)
          && !('strandedScreenRejected' in metadata);
      });
      for (const row of applied) {
        const current = this.memoryRows.find(memory => String(memory.id) === String(row.id));
        this.screenRejectedApplied.push(String(row.id));
        if (current) {
          current.metadata = {
            ...(current.metadata || {}),
            strandedScreenRejected: {
              cohort: params[0],
              batchId: params[1],
              at: params[2],
              reasons: row.reasons,
            },
          };
        }
      }
      return { rows: [], rowCount: applied.length };
    }
    if (sql.includes('UPDATE query_candidate_memory') && sql.includes("'strandedPromotion', jsonb_build_object(")) {
      const rows = JSON.parse(String(params[3])) as Row[];
      this.promotedMemoryCalls.push({ batchId: String(params[1]), rows });
      for (const row of rows) {
        const current = this.memoryRows.find(memory => String(memory.id) === String(row.id));
        if (!current) continue;
        current.metadata = {
          ...(current.metadata || {}),
          frontierPersistedAt: String(params[2]),
          strandedPromotion: {
            cohort: String(params[0]),
            batchId: String(params[1]),
            promotedAt: String(params[2]),
            dedupKey: String(row.dedup_key),
          },
        };
      }
      return { rows: [], rowCount: rows.length };
    }
    if (sql === 'SELECT dedup_key FROM frontier_discovery_proposals WHERE dedup_key = ANY($1::text[])') {
      const keys = (params[0] as string[]).filter(key => this.existingDedupKeys.has(key));
      return { rows: keys.map(dedup_key => ({ dedup_key })), rowCount: keys.length };
    }
    if (sql.includes("AND supporting_evidence->>'promotionCohort' = $2")) {
      const keys = (params[0] as string[]).filter(key => {
        const stored = this.proposals.get(key);
        return stored
          && stored.supportingEvidence.promotionCohort === params[1]
          && stored.supportingEvidence.strandedPromotionBatchId === params[2];
      });
      return { rows: keys.map(dedup_key => ({ dedup_key })), rowCount: keys.length };
    }
    if (sql.includes('INSERT INTO discovery_neighborhoods')) return { rows: [], rowCount: 1 };
    if (sql.includes('INSERT INTO frontier_discovery_proposals')) {
      const dedupKey = String(params[0]);
      const skipExisting = sql.includes('ON CONFLICT(dedup_key) DO NOTHING');
      if (skipExisting && (this.insertConflictKeys.has(dedupKey) || this.proposals.has(dedupKey))) {
        return { rows: [], rowCount: 0 };
      }
      this.proposals.set(dedupKey, {
        supportingEvidence: JSON.parse(String(params[8])),
        params,
      });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`FakePromotionDb: unhandled query: ${sql.slice(0, 200)}`);
  }
}

function memoryRow(overrides: Partial<StrandedMemoryRow> = {}): StrandedMemoryRow {
  return {
    id: 101,
    country: 'Australia',
    language: 'en',
    source: 'AUTOCOMPLETE',
    mode: 'REAL_SIGNAL',
    normalized_query: 'sydney session forex',
    metadata: { prefix: 'sydney session' },
    batch_key: 'ac-batch-1',
    provider: null,
    model: null,
    prompt_version: 'youtube-autocomplete-v1',
    first_seen_at: '2026-11-30T00:00:00.000Z',
    last_seen_at: '2026-11-30T00:00:00.000Z',
    ...overrides,
  };
}

const NOW = new Date('2026-12-22T03:04:05.000Z');

test('stranded promotion is default-off and performs no scan or writes without approval or the enabled setting', async () => {
  const db = new FakePromotionDb();
  db.memoryRows = [
    memoryRow(),
    memoryRow({ id: 102, normalized_query: 'melbourne shares trading', metadata: { prefix: 'melbourne shares' }, batch_key: 'ac-batch-2' }),
  ];
  const result = await promoteStrandedProposedCandidates({ db: db as any, now: NOW });
  assert.equal(result.enabled, false);
  assert.equal(result.scanned, 0);
  assert.equal(result.promoted, 0);
  assert.equal(result.totalPromoted, 0);
  assert.equal(db.logs.some(log => log.sql.startsWith('WITH ranked AS')), false);
  assert.equal(db.logs.some(log => log.sql.includes('INSERT INTO') || log.sql.includes('UPDATE ')), false);
  assert.equal(db.settings.size, 0);
  assert.equal(db.baseQueryCalls, 0, 'transaction reads/writes must use the dedicated runner');
  assert.ok(db.logs.some(log => log.conn.startsWith('runner-') && log.sql.includes('pg_advisory_xact_lock')));
  assert.equal(db.releaseCalls, 1);
});

test('approved promotion serializes on one transaction client, skips conflicting inserts, and updates counts/cap atomically', async () => {
  const db = new FakePromotionDb();
  const row1 = memoryRow();
  const row2 = memoryRow({
    id: 102,
    normalized_query: 'melbourne shares trading',
    metadata: { prefix: 'melbourne shares' },
    batch_key: 'ac-batch-2',
    first_seen_at: '2026-12-02T00:00:00.000Z',
  });
  db.memoryRows = [row1, row2];
  db.settings.set(STRANDED_PROMOTION_TOTAL_SETTING, 'corrupted-counter');
  db.settings.set(STRANDED_PROMOTION_TOTAL_LIMIT_SETTING, '750');
  const policy = { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL' as const, selectedCountries: [] };
  const row2Key = evaluateStrandedCandidate(row2, {
    duplicateIndex: buildDuplicateIndex([]),
    countryPolicy: policy,
    now: NOW,
  }).proposal!.dedupKey;
  db.insertConflictKeys.add(row2Key);

  const result = await promoteStrandedProposedCandidates({ db: db as any, approved: true, now: NOW });

  assert.equal(result.enabled, true);
  assert.equal(result.dryRun, false);
  assert.equal(result.cutoff, NOW.toISOString());
  assert.equal(result.scanned, 2);
  assert.equal(result.eligible, 1, 'a skipped ON CONFLICT insert must not remain counted as eligible');
  assert.equal(result.selected, 1);
  assert.equal(result.promoted, 1);
  assert.equal(result.rejected, 1);
  assert.deepEqual(result.rejectedReasons, { DUPLICATE_PREEXISTING_PROPOSAL: 1 });
  assert.equal(result.totalPromoted, 1);
  assert.equal(result.totalLimit, 750);
  assert.equal(result.done, false);
  assert.equal(db.proposals.size, 1, 'only the inserted proposal is persisted');
  assert.equal(result.selected, db.proposals.size);

  // Every query runs through the single dedicated transaction client.
  assert.ok(db.logs.length > 0);
  assert.ok(db.logs.every(log => log.conn.startsWith('runner-')), 'no query may bypass the transaction runner');
  assert.equal(db.baseQueryCalls, 0);
  assert.equal(db.connectCalls, 1);
  assert.equal(db.releaseCalls, 1);
  assert.equal(db.logs.filter(log => log.sql === 'BEGIN').length, 1);
  assert.equal(db.logs.filter(log => log.sql === 'COMMIT').length, 1);
  assert.ok(db.logs.some(log => log.sql.includes('pg_advisory_xact_lock(hashtext($1))')));

  // ON CONFLICT DO NOTHING for persisted proposals; atomic guarded total increment.
  const insertLogs = db.logs.filter(log => log.sql.includes('INSERT INTO frontier_discovery_proposals'));
  assert.ok(insertLogs.length >= 1);
  assert.ok(insertLogs.every(log => log.sql.includes('ON CONFLICT(dedup_key) DO NOTHING')));
  const totalLog = db.logs.find(log => log.sql.includes('INSERT INTO app_settings') && log.sql.includes('RETURNING setting_value'));
  assert.ok(totalLog, 'durable cap increment must be one atomic SQL statement');
  assert.match(totalLog!.sql, /setting_value ~ '\^\[0-9\]\+\$'/);
  assert.match(totalLog!.sql, /CASE WHEN app_settings\.setting_value/);
  assert.equal(db.settings.get(STRANDED_PROMOTION_TOTAL_SETTING), '1');
  assert.equal(db.settings.get(STRANDED_PROMOTION_CUTOFF_SETTING), NOW.toISOString());

  // Rejected/skipped rows receive the rejection marker only if not already promoted.
  const rejectedUpdate = db.logs.find(log => log.sql.includes("'strandedScreenRejected'"));
  assert.ok(rejectedUpdate);
  assert.match(rejectedUpdate!.sql, /AND NOT \(COALESCE\(m\.metadata, '\{\}'::jsonb\) \? 'strandedPromotion'\)/);
  assert.equal(db.screenRejectedCalls.length, 1);
  assert.deepEqual(db.screenRejectedCalls[0].rows.map(row => String(row.id)), ['102']);
  assert.deepEqual(db.promotedMemoryCalls[0].rows.map(row => String(row.id)), ['101']);
  const promotedUpdate = db.logs.find(log => log.sql.includes("'strandedPromotion', jsonb_build_object("))!;
  assert.match(promotedUpdate.sql, /'frontierPersistedAt', \$3::timestamptz/);
  const promotedRow = db.memoryRows.find(row => row.id === 101)!;
  assert.equal(promotedRow.metadata.frontierPersistedAt, NOW.toISOString(),
    'confirmed promotion must write the shared frontier persistence marker in the same transaction');
  assert.equal((promotedRow.metadata.strandedPromotion as Row).batchId, db.promotedMemoryCalls[0].batchId);
  const skippedRow = db.memoryRows.find(row => row.id === 102)!;
  assert.equal(skippedRow.metadata.frontierPersistedAt, undefined,
    'a skipped conflict must not receive a promotion marker');
  assert.equal(skippedRow.metadata.strandedPromotion, undefined);
  assert.ok(skippedRow.metadata.strandedScreenRejected,
    'a skipped conflict is marked screened so the next scan excludes it');
  const summary = JSON.parse(db.settings.get(STRANDED_PROMOTION_LAST_RUN_SETTING)!);
  assert.equal(summary.eligible, 1);
  assert.equal(summary.rejected, 1);
  assert.equal(summary.promoted, 1);
  assert.equal(summary.totalPromoted, 1);
});

test('rejected rows with null identity fields still receive the strandedScreenRejected marker', async () => {
  const db = new FakePromotionDb();
  db.memoryRows = [
    memoryRow({ id: 301, mode: null, normalized_query: 'legacy null mode row' }),
    memoryRow({ id: 302, source: 'LLM', metadata: null, normalized_query: 'legacy null metadata row', batch_key: 'llm-batch-1' }),
  ];
  const result = await promoteStrandedProposedCandidates({
    db: db as any,
    approved: true,
    now: NOW,
    countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL', selectedCountries: [] },
  });
  assert.equal(result.scanned, 2);
  assert.equal(result.rejected, 2);
  assert.deepEqual(result.rejectedReasons, { MODE_UNSUPPORTED: 1, LOW_CONFIDENCE: 1 });
  assert.deepEqual(db.screenRejectedApplied, ['301', '302']);
  for (const row of db.memoryRows) {
    assert.ok(row.metadata.strandedScreenRejected, `row ${row.id} must be excluded from the next scan`);
  }
  const rejectedUpdate = db.logs.find(log =>
    log.sql.startsWith('UPDATE query_candidate_memory') && log.sql.includes("'strandedScreenRejected'"))!;
  assert.match(rejectedUpdate.sql, /AND m\.source IS NOT DISTINCT FROM v\.source/);
  assert.match(rejectedUpdate.sql, /AND m\.mode IS NOT DISTINCT FROM v\.mode/);
  assert.match(rejectedUpdate.sql, /AND m\.metadata IS NOT DISTINCT FROM v\.metadata/);
});

test('audit-all is forced read-only and scans the full bounded cohort without connection or write side effects', async () => {
  const db = new FakePromotionDb();
  db.memoryRows = [
    memoryRow(),
    memoryRow({ id: 102, normalized_query: 'melbourne shares trading', metadata: { prefix: 'melbourne shares' }, batch_key: 'ac-batch-2' }),
    // A row at the exact cutoff is excluded by production's strict `<`.
    memoryRow({ id: 103, normalized_query: 'boundary cutoff query', metadata: { prefix: 'boundary' }, batch_key: 'ac-batch-3', first_seen_at: '2026-12-01T00:00:00.000Z' }),
  ];
  db.settings.set(STRANDED_PROMOTION_TOTAL_SETTING, '3');
  db.settings.set(STRANDED_PROMOTION_TOTAL_LIMIT_SETTING, '750');
  db.settings.set(STRANDED_PROMOTION_CUTOFF_SETTING, '2026-12-01T00:00:00.000Z');
  const result = await promoteStrandedProposedCandidates({
    db: db as any,
    auditAll: true,
    now: NOW,
    countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL', selectedCountries: [] },
  });
  assert.equal(result.enabled, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.cutoff, '2026-12-01T00:00:00.000Z');
  assert.equal(result.scanned, 2);
  assert.equal(result.eligible, 2);
  assert.equal(result.selected, 0);
  assert.equal(result.promoted, 0);
  assert.equal(result.totalPromoted, 3);
  assert.equal(result.totalLimit, 750);
  assert.equal(result.done, false);
  assert.equal(db.connectCalls, 0, 'audit-all must not check out a transaction client');
  assert.equal(db.logs.every(log => log.conn === 'base'), true);
  assert.equal(db.logs.some(log => log.sql === 'BEGIN' || log.sql === 'COMMIT'), false);
  assert.equal(db.logs.some(log => log.sql.startsWith('INSERT INTO') || log.sql.startsWith('UPDATE ')), false);
  assert.equal(db.rowsQueryParams?.[0], '2026-12-01T00:00:00.000Z');
  assert.equal(db.settings.get(STRANDED_PROMOTION_CUTOFF_SETTING), '2026-12-01T00:00:00.000Z');
  assert.equal(db.settings.has(STRANDED_PROMOTION_LAST_RUN_SETTING), false);
});

test('audit-all still applies same-batch surface screening instead of overstating eligible candidates', async () => {
  const db = new FakePromotionDb();
  db.memoryRows = [
    memoryRow({ id: 201, normalized_query: 'sydney session forex', metadata: { prefix: 'sydney session' }, batch_key: 'ac-batch-1' }),
    memoryRow({ id: 202, normalized_query: 'sydney session forex trading', metadata: { prefix: 'sydney session' }, batch_key: 'ac-batch-2' }),
  ];
  const result = await promoteStrandedProposedCandidates({
    db: db as any,
    auditAll: true,
    now: NOW,
    countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL', selectedCountries: [] },
  });
  assert.equal(result.dryRun, true);
  assert.equal(result.scanned, 2);
  assert.equal(result.eligible, 1, 'the second near-duplicate surface must not inflate eligible');
  assert.equal(result.rejected, 1);
  assert.deepEqual(result.rejectedReasons, { SURFACE_BATCH_DUPLICATE: 1 });
  assert.equal(result.selected, 0);
  assert.equal(result.promoted, 0);
  assert.equal(db.connectCalls, 0);
  assert.equal(db.logs.some(log => log.sql.startsWith('INSERT INTO') || log.sql.startsWith('UPDATE ')), false);
});

test('stranded duplicate history excludes bounded pending PROPOSED rows and the current scan ids', async () => {
  const db = new FakePromotionDb();
  db.memoryHistoryRows = [
    { id: 101, country: 'Australia', query: 'sydney session forex', intent: null, status: 'PROPOSED' },
    { id: 777, country: 'Australia', query: 'melbourne shares trading', intent: null, status: 'ADMITTED' },
  ];
  const indexes = await loadDuplicateHistory(db as any, new Set(['australia']), { excludeMemoryIds: [101] });
  assert.ok(db.memoryHistoryParams);
  const sqlLog = db.logs.find(log =>
    log.sql.includes("status IN ('ADMITTED','REJECTED','DUPLICATE')"))!;
  assert.ok(sqlLog, 'memory history query must exclude pending PROPOSED blockers');
  assert.equal(sqlLog.sql.includes("'PROPOSED'"), false, 'pending rows must not be loaded as duplicate blockers');
  assert.match(sqlLog.sql, /NOT \(id = ANY\(\$2::bigint\[\]\)\)/);
  assert.deepEqual(db.memoryHistoryParams![1], [101]);
  assert.equal(db.memoryHistoryParams![2], STRANDED_DUPLICATE_HISTORY_LIMITS.memory);
  assert.deepEqual(db.memoryHistoryParams![0], ['australia']);
  assert.deepEqual(Object.keys(STRANDED_DUPLICATE_HISTORY_LIMITS).sort(), ['frontier', 'library', 'memory']);

  const index = indexes.get('australia')!;
  assert.equal(classifyAgainstDuplicateIndex(index, 'melbourne shares trading', 'strategy').duplicate, true);
  assert.equal(classifyAgainstDuplicateIndex(index, 'sydney session forex', 'strategy').duplicate, false,
    'pending PROPOSED rows must not block each other');
});

test('stranded country policy screen mirrors supported, excluded, scope, dormant, alias, and direct-target rules', () => {
  const base = {
    vocabCountries: ['Australia', 'Germany', 'Japan'],
    supportedCountries: ['Australia', 'Germany', 'Japan'],
    dormantCountries: ['Japan'],
    excludedCountries: [{ country_name: 'DE', reason: 'alias exclusion' }],
    scope: 'GLOBAL' as const,
    selectedCountries: [] as string[],
  };
  assert.equal(strandedCountryPolicyRejection('Australia', base), null);
  assert.equal(strandedCountryPolicyRejection('Germany', base), 'COUNTRY_EXCLUDED');
  assert.equal(strandedCountryPolicyRejection('Antarctica', base), 'COUNTRY_UNSUPPORTED');
  assert.equal(strandedCountryPolicyRejection('Japan', base), 'COUNTRY_DORMANT');
  assert.equal(strandedCountryPolicyRejection('Australia', { ...base, vocabCountries: ['Germany'] }), 'COUNTRY_UNSUPPORTED');
  assert.equal(strandedCountryPolicyRejection('Australia', {
    ...base,
    excludedCountries: [],
    scope: 'SELECTED_COUNTRIES',
    selectedCountries: ['Germany'],
  }), 'COUNTRY_OUT_OF_SCOPE');
  assert.equal(strandedCountryPolicyRejection('Japan', {
    ...base,
    excludedCountries: [],
    scope: 'SELECTED_COUNTRIES',
    selectedCountries: ['Japan'],
  }), null, 'explicit persistent selection promotes a dormant country');
  assert.equal(strandedCountryPolicyRejection('Japan', {
    ...base,
    excludedCountries: [],
    targetCountry: 'Japan',
  }), null, 'direct target bypasses vocab/scope/dormant but not exclusions');
  assert.equal(strandedCountryPolicyRejection('Australia', {
    ...base,
    excludedCountries: [],
    targetCountry: 'Japan',
  }), 'COUNTRY_OUT_OF_TARGET');
  assert.equal(strandedCountryPolicyRejection('Germany', {
    ...base,
    targetCountry: 'Germany',
  }), 'COUNTRY_EXCLUDED', 'direct target never bypasses hard exclusions (alias-aware)');
  assert.equal(strandedCountryPolicyRejection('Australia', {
    ...base,
    excludedCountries: [],
    selectedCountries: ['Germany'],
  }), null, 'a selected list is ignored while scope is GLOBAL');
});

test('persisted malformed discovery scope settings fail closed instead of widening country eligibility', async () => {
  const db = new FakePromotionDb();
  db.settings.set('query_intelligence_discovery_scope', 'NONSENSE');
  await assert.rejects(
    loadStrandedCountryPolicy(db as any),
    /STRANDED_PROMOTION_SCOPE_MALFORMED/,
  );
  db.settings.set('query_intelligence_discovery_scope', 'SELECTED_COUNTRIES');
  db.settings.set('query_intelligence_selected_countries', 'not-json');
  await assert.rejects(
    loadStrandedCountryPolicy(db as any),
    /STRANDED_PROMOTION_SELECTION_MALFORMED/,
  );
  db.settings.set('query_intelligence_selected_countries', '{"country":"Australia"}');
  await assert.rejects(
    loadStrandedCountryPolicy(db as any),
    /STRANDED_PROMOTION_SELECTION_MALFORMED/,
  );
  db.settings.set('query_intelligence_selected_countries', '[1,"Australia"]');
  await assert.rejects(
    loadStrandedCountryPolicy(db as any),
    /STRANDED_PROMOTION_SELECTION_MALFORMED/,
  );
});

test('stranded scan SQL ranks malformed confidence safely and selects only pre-cutoff, unscreened PROPOSED rows', async () => {
  const db = new FakePromotionDb();
  db.memoryRows = [memoryRow()];
  await promoteStrandedProposedCandidates({
    db: db as any,
    auditAll: true,
    now: NOW,
    totalLimit: 1,
  });
  const scanLog = db.logs.find(log => log.sql.startsWith('WITH ranked AS'))!;
  assert.match(scanLog.sql, /CASE WHEN jsonb_typeof\(m\.metadata->'confidence'\) = 'number' THEN \(m\.metadata->>'confidence'\)::numeric END/);
  assert.match(scanLog.sql, /WHERE m\.status='PROPOSED'/);
  assert.match(scanLog.sql, /AND NOT \(COALESCE\(m\.metadata, '\{\}'::jsonb\) \? 'strandedPromotion'\)/);
  assert.match(scanLog.sql, /AND NOT \(COALESCE\(m\.metadata, '\{\}'::jsonb\) \? 'strandedScreenRejected'\)/);
  assert.match(scanLog.sql, /AND m\.first_seen_at < \$1::timestamptz/);
  assert.equal(scanLog.params[0], NOW.toISOString());
});

test('apply failure rolls back, releases the transaction client, and clears the in-flight guard', async () => {
  const db = new FakePromotionDb();
  db.memoryRows = [memoryRow()];
  db.failOn = 'INSERT INTO frontier_discovery_proposals';
  await assert.rejects(
    promoteStrandedProposedCandidates({
      db: db as any,
      approved: true,
      now: NOW,
      countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL', selectedCountries: [] },
    }),
    /fake failure/,
  );
  assert.equal(db.logs.filter(log => log.sql === 'ROLLBACK').length, 1);
  assert.equal(db.releaseCalls, 1);
  db.failOn = null;
  const retry = await promoteStrandedProposedCandidates({
    db: db as any,
    approved: true,
    now: NOW,
    countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL', selectedCountries: [] },
  });
  assert.equal(retry.promoted, 1, 'a failed run must not leave the module stuck in flight');
});

test('a concurrent in-process apply returns a no-op without opening a second transaction', async () => {
  const first = new FakePromotionDb();
  first.memoryRows = [memoryRow()];
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  first.block = { started: signalStarted, wait: gate };
  const firstRun = promoteStrandedProposedCandidates({
    db: first as any,
    approved: true,
    now: NOW,
    countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL', selectedCountries: [] },
  });
  await started;
  const second = new FakePromotionDb();
  const secondResult = await promoteStrandedProposedCandidates({ db: second as any, approved: true, now: NOW });
  assert.equal(second.connectCalls, 0);
  assert.equal(second.logs.length, 0);
  assert.deepEqual(secondResult, {
    enabled: true,
    dryRun: false,
    batchId: '',
    cutoff: '',
    scanned: 0,
    eligible: 0,
    selected: 0,
    promoted: 0,
    rejected: 0,
    rejectedReasons: {},
    totalPromoted: 0,
    totalLimit: 750,
    done: false,
  });
  release();
  const firstResult = await firstRun;
  assert.equal(firstResult.promoted, 1);
});

test('persisted enabled setting authorizes background promotion without the CLI approval flag', async () => {
  const db = new FakePromotionDb();
  db.memoryRows = [memoryRow()];
  db.settings.set(STRANDED_PROMOTION_ENABLED_SETTING, 'true');
  db.settings.set(STRANDED_PROMOTION_CUTOFF_SETTING, '2026-12-01T00:00:00.000Z');
  db.settings.set(STRANDED_PROMOTION_TOTAL_SETTING, '0');
  const result = await promoteStrandedProposedCandidates({
    db: db as any,
    now: NOW,
    countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL', selectedCountries: [] },
  });
  assert.equal(result.enabled, true);
  assert.equal(result.promoted, 1);
  assert.equal(result.cutoff, '2026-12-01T00:00:00.000Z');
  assert.equal(db.settings.get(STRANDED_PROMOTION_CUTOFF_SETTING), '2026-12-01T00:00:00.000Z');
  assert.equal(db.promotedMemoryCalls.length, 1);
  assert.equal(String(db.promotedMemoryCalls[0].rows[0].id), '101');
  assert.ok(typeof db.promotedMemoryCalls[0].rows[0].dedup_key === 'string' && db.promotedMemoryCalls[0].rows[0].dedup_key.length > 0);
});

test('caller-owned transaction clients keep commit and rollback ownership', async () => {
  const policy = { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL' as const, selectedCountries: [] };
  const makeCallerClient = (db: FakePromotionDb) => {
    const sqlLog: string[] = [];
    let released = 0;
    return {
      sqlLog,
      released: () => released,
      client: {
        query: async (text: string, params?: unknown[]) => {
          sqlLog.push(text.replace(/\s+/g, ' ').trim());
          return db.query(text, params);
        },
        release: () => { released += 1; },
      },
    };
  };

  const successDb = new FakePromotionDb();
  successDb.memoryRows = [memoryRow()];
  const successCaller = makeCallerClient(successDb);
  const result = await promoteStrandedProposedCandidates({
    db: successCaller.client as any,
    approved: true,
    now: NOW,
    countryPolicy: policy,
  });
  assert.equal(result.promoted, 1);
  assert.ok(successCaller.sqlLog.some(sql => sql.includes('pg_advisory_xact_lock')));
  assert.equal(successCaller.sqlLog.some(sql => sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK'), false,
    'a caller-owned transaction must not be begun, committed, or rolled back');
  assert.equal(successDb.connectCalls, 0);
  assert.equal(successCaller.released(), 0);

  const failureDb = new FakePromotionDb();
  failureDb.memoryRows = [memoryRow()];
  failureDb.failOn = 'INSERT INTO frontier_discovery_proposals';
  const failureCaller = makeCallerClient(failureDb);
  await assert.rejects(
    promoteStrandedProposedCandidates({
      db: failureCaller.client as any,
      approved: true,
      now: NOW,
      countryPolicy: policy,
    }),
    /fake failure/,
  );
  assert.equal(failureCaller.sqlLog.some(sql => sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK'), false,
    'a promotion error must not roll back the caller-owned transaction');
  assert.equal(failureCaller.released(), 0);
});

test('promotion summary write failures propagate instead of being silently swallowed', async () => {
  for (const memoryRows of [[], [memoryRow()]]) {
    const db = new FakePromotionDb();
    db.memoryRows = memoryRows;
    db.settings.set(STRANDED_PROMOTION_CUTOFF_SETTING, '2026-12-01T00:00:00.000Z');
    db.settings.set(STRANDED_PROMOTION_TOTAL_SETTING, '0');
    db.failSettingKeys.add(STRANDED_PROMOTION_LAST_RUN_SETTING);
    await assert.rejects(
      promoteStrandedProposedCandidates({
        db: db as any,
        approved: true,
        now: NOW,
        countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL', selectedCountries: [] },
      }),
      /fake setting write failure/,
    );
    assert.equal(db.logs.some(log => log.sql === 'ROLLBACK'), true,
      'a failed summary write must roll back the promotion transaction');
    assert.equal(db.releaseCalls, db.connectCalls, 'transaction connections must always be released');
  }
});


test('scanLimit=1 recovers one pending representative before rejecting its semantic duplicate', async () => {
  const db = new FakePromotionDb();
  const rowA = memoryRow({
    id: 101,
    normalized_query: 'sydney session forex',
    metadata: { prefix: 'sydney session' },
    batch_key: 'ac-batch-1',
  });
  const rowB = memoryRow({
    id: 102,
    normalized_query: 'forex sydney session',
    metadata: { prefix: 'forex sydney' },
    batch_key: 'ac-batch-2',
  });
  db.memoryRows = [rowA, rowB];
  const policy = { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL' as const, selectedCountries: [] };
  const first = await promoteStrandedProposedCandidates({
    db: db as any,
    approved: true,
    scanLimit: 1,
    now: NOW,
    countryPolicy: policy,
  });
  assert.equal(first.scanned, 1);
  assert.equal(first.rejected, 0, 'a pending sibling must not block the representative before persistence');
  assert.equal(first.promoted, 1);
  assert.equal(db.proposals.size, 1);
  assert.equal(db.screenRejectedApplied.length, 0);

  // Simulate the committed state from the first scan: representative marked
  // strandedPromotion, and its frontier proposal now exists as history.
  db.memoryRows = db.memoryRows.map(row => row.id === 101
    ? { ...row, metadata: { ...row.metadata, strandedPromotion: { batchId: first.batchId } } }
    : row);
  db.frontierRows = [{ country: 'Australia', query: 'sydney session forex', intent: 'strategy' }];
  db.screenRejectedApplied = [];
  const second = await promoteStrandedProposedCandidates({
    db: db as any,
    approved: true,
    scanLimit: 1,
    now: NOW,
    countryPolicy: policy,
  });
  assert.equal(second.scanned, 1);
  assert.equal(second.promoted, 0);
  assert.equal(second.rejected, 1);
  assert.deepEqual(second.rejectedReasons, { DUPLICATE_SEMANTIC: 1 });
  assert.deepEqual(db.screenRejectedApplied, ['102']);
});

test('a refreshed memory row is not marked with a stale screening rejection', async () => {
  const db = new FakePromotionDb();
  const staleRow = memoryRow({
    id: 301,
    normalized_query: 'sydney session forex',
    metadata: { prefix: 'sydney session', confidence: 0.4 },
    source: 'LLM',
    batch_key: 'llm-batch-1',
  });
  const freshRow = memoryRow({
    id: 302,
    normalized_query: 'melbourne shares trading',
    metadata: { prefix: 'melbourne shares', confidence: 0.4 },
    source: 'LLM',
    batch_key: 'llm-batch-2',
  });
  db.memoryRows = [staleRow, freshRow];
  db.onBeforeScreenRejected = () => {
    // Normal generation refreshes the first row while it remains PROPOSED;
    // its source/batch/metadata changed after this scan evaluated it.
    db.memoryRows = db.memoryRows.map(row => row.id === 301
      ? {
          ...row,
          source: 'AUTOCOMPLETE',
          batch_key: 'ac-refreshed-batch',
          metadata: { prefix: 'sydney session', confidence: 0.9 },
        }
      : row);
  };
  const result = await promoteStrandedProposedCandidates({
    db: db as any,
    approved: true,
    now: NOW,
    countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL' as const, selectedCountries: [] },
  });
  assert.equal(result.rejected, 2);
  assert.deepEqual(db.screenRejectedApplied, ['302']);
  const refreshed = db.memoryRows.find(row => row.id === 301)!;
  assert.equal(refreshed.metadata.strandedScreenRejected, undefined,
    'the stale screened version must not attach a rejection marker to the refreshed row');
  assert.equal(refreshed.source, 'AUTOCOMPLETE');
  const rejectionUpdate = db.logs.find(log =>
    log.sql.startsWith('UPDATE query_candidate_memory') && log.sql.includes("'strandedScreenRejected'"))!;
  assert.match(rejectionUpdate.sql, /AND m\.status = 'PROPOSED'/);
  assert.match(rejectionUpdate.sql, /AND m\.source IS NOT DISTINCT FROM v\.source/);
  assert.match(rejectionUpdate.sql, /AND m\.mode IS NOT DISTINCT FROM v\.mode/);
  assert.match(rejectionUpdate.sql, /AND m\.batch_key IS NOT DISTINCT FROM v\.batch_key/);
  assert.match(rejectionUpdate.sql, /AND m\.metadata IS NOT DISTINCT FROM v\.metadata/);
});

test('noncanonical stored promotion totals use one canonical rule for admission and increment', async () => {
  for (const rawTotal of ['650.0', ' 650 ', '+650', '0650x']) {
    const db = new FakePromotionDb();
    db.memoryRows = [memoryRow()];
    db.settings.set(STRANDED_PROMOTION_TOTAL_SETTING, rawTotal);
    db.settings.set(STRANDED_PROMOTION_TOTAL_LIMIT_SETTING, '1');
    const result = await promoteStrandedProposedCandidates({
      db: db as any,
      approved: true,
      now: NOW,
      countryPolicy: { vocabCountries: ['Australia'], excludedCountries: [], scope: 'GLOBAL' as const, selectedCountries: [] },
    });
    assert.equal(result.totalPromoted, 1, `${JSON.stringify(rawTotal)} must read as 0, matching the increment rule`);
    assert.equal(result.scanned, 1);
    assert.equal(result.promoted, 1);
    assert.equal(result.done, true);
  }
});
