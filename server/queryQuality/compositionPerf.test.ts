import assert from 'node:assert/strict';
import test from 'node:test';
import {
  admitQueryCandidate,
  buildQueryCandidate,
  createSemanticQueryCache,
  evaluateQueryComposition,
  isSemanticDuplicate,
  normalizeCompositionTerm,
  queryCompositionTokens,
  revalidateAdmission,
  selectionHistoryFor,
  semanticQueryKey,
  type SelectionHistoryRecord,
} from './composition';
import { admitQueryRecord, revalidateQueryRecordAdmission } from './admission';

// Uncached brute-force reference matching the pre-optimization implementation.
function refTokens(query: string): string[] {
  return normalizeCompositionTerm(query).split(/\s+/u).filter(Boolean);
}

function refSemanticQueryKey(query: string): string {
  return [...new Set(refTokens(query).map(token => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')))]
    .filter(Boolean)
    .sort()
    .join(' ');
}

function refJaccard(a: string, b: string): number {
  const left = new Set(refTokens(a));
  const right = new Set(refTokens(b));
  if (!left.size && !right.size) return 1;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection++;
  return intersection / (left.size + right.size - intersection);
}

function refIsSemanticDuplicate(
  query: string,
  history: Array<{ query: string; country: string; aliasOf?: string }>,
  country?: string,
): boolean {
  const key = refSemanticQueryKey(query);
  return history.some(item => {
    if (country && item.country !== country) return false;
    const other = refSemanticQueryKey(item.aliasOf || item.query);
    return other === key || refJaccard(key, other) >= 0.8;
  });
}

function refSelectionHistoryFor(
  query: SelectionHistoryRecord,
  all: SelectionHistoryRecord[],
): Array<{ query: string; country: string; aliasOf?: string }> {
  const history: Array<{ query: string; country: string; aliasOf?: string }> = [];
  for (const other of all) {
    if (other.id === query.id) continue;
    const entry = {
      query: other.query,
      country: other.country,
      ...(other.aliasOf ? { aliasOf: other.aliasOf } : {}),
    };
    if (other.id > query.id && refIsSemanticDuplicate(query.query, [entry], query.country)) continue;
    history.push(entry);
  }
  return history;
}

const UNICODE_SAMPLES = [
  'DAX  day   trading!',
  'trading day DAX',
  'ＤＡＸ\u00a0\tday trading',
  'ﬁ trading setup',
  'Σ.',
  'σ.',
  'ς.',
  'ΑΒΣ.',
  'İstanbul borsa teknik analiz',
  'İ',
  'I',
  'ß',
  'ẞ',
  'café!',
  'cafe\u0301',
  '한국어 트레이딩 분석',
  '東京株式トレード',
  'تحليل فني للأسهم',
  'शेयर बाजार विश्लेषण',
  'Трейдер технический анализ',
  '...---...',
  '   ',
  '',
  'a!! b?? c::',
  'es/nq futures!',
  'x\u0301.',
  'α\u0345.',
];

test('semanticQueryKey matches reference across Unicode, NFKC, punctuation, and .map() invocation', () => {
  for (const sample of UNICODE_SAMPLES) {
    assert.equal(semanticQueryKey(sample), refSemanticQueryKey(sample), `mismatch for ${JSON.stringify(sample)}`);
  }
  // Must stay single-arg safe when passed directly to Array.prototype.map.
  assert.deepEqual(UNICODE_SAMPLES.map(semanticQueryKey), UNICODE_SAMPLES.map(refSemanticQueryKey));
  // queryCompositionTokens remains unaffected and returns fresh arrays.
  const t1 = queryCompositionTokens('DAX  day   trading');
  const t2 = queryCompositionTokens('DAX  day   trading');
  assert.deepEqual(t1, ['dax', 'day', 'trading']);
  t1.push('mutated');
  assert.deepEqual(t2, ['dax', 'day', 'trading']);
});

test('isSemanticDuplicate preserves exact Jaccard threshold, empty pairs, aliasOf, and country rules', () => {
  const cache = createSemanticQueryCache();
  const cases: Array<{
    label: string;
    query: string;
    history: Array<{ query: string; country: string; aliasOf?: string }>;
    country?: string;
    expected: boolean;
  }> = [
    { label: 'exact reorder', query: 'trading day DAX', history: [{ query: 'DAX day trading', country: 'Germany' }], country: 'Germany', expected: true },
    { label: '4/5 = 0.8 duplicate', query: 'a b c d', history: [{ query: 'a b c d e', country: 'Germany' }], country: 'Germany', expected: true },
    { label: '3/4 = 0.75 not duplicate', query: 'a b c', history: [{ query: 'a b c d', country: 'Germany' }], country: 'Germany', expected: false },
    { label: '8/10 = 0.8 duplicate', query: 't1 t2 t3 t4 t5 t6 t7 t8', history: [{ query: 't1 t2 t3 t4 t5 t6 t7 t8 t9 t10', country: 'Germany' }], country: 'Germany', expected: true },
    { label: '7/9 = 0.777 not duplicate', query: 't1 t2 t3 t4 t5 t6 t7', history: [{ query: 't1 t2 t3 t4 t5 t6 t7 t8 t9', country: 'Germany' }], country: 'Germany', expected: false },
    { label: 'short-circuit min/max < 0.8', query: 'dax live', history: [{ query: 'dax live trading setup daily', country: 'Germany' }], country: 'Germany', expected: false },
    { label: 'empty vs punctuation-only', query: '...', history: [{ query: '   ', country: 'Germany' }], country: 'Germany', expected: true },
    { label: 'empty vs non-empty', query: '', history: [{ query: 'dax trading', country: 'Germany' }], country: 'Germany', expected: false },
    { label: 'different country ignored', query: 'DAX day trading', history: [{ query: 'DAX day trading', country: 'France' }], country: 'Germany', expected: false },
    { label: 'empty country string compares all', query: 'DAX day trading', history: [{ query: 'DAX day trading', country: 'France' }], country: '', expected: true },
    { label: 'omitted country compares all', query: 'DAX day trading', history: [{ query: 'DAX day trading', country: 'France' }], expected: true },
    { label: 'aliasOf overrides query', query: 'DAX day trading', history: [{ query: 'unrelated label', aliasOf: 'trading day dax', country: 'Germany' }], country: 'Germany', expected: true },
    { label: 'empty aliasOf falls back to query', query: 'DAX day trading', history: [{ query: 'trading day dax', aliasOf: '', country: 'Germany' }], country: 'Germany', expected: true },
    { label: 'NFKC fullwidth match', query: 'ＤＡＸ day trading', history: [{ query: 'dax! day trading...', country: 'Germany' }], country: 'Germany', expected: true },
  ];

  for (const c of cases) {
    assert.equal(refIsSemanticDuplicate(c.query, c.history, c.country), c.expected, `reference mismatch: ${c.label}`);
    assert.equal(isSemanticDuplicate(c.query, c.history, c.country), c.expected, `uncached mismatch: ${c.label}`);
    assert.equal(isSemanticDuplicate(c.query, c.history, c.country, cache), c.expected, `cached mismatch: ${c.label}`);
  }
});

test('selectionHistoryFor matches reference exactly with and without shared cache', () => {
  const rows: SelectionHistoryRecord[] = [
    { id: 1, query: 'DAX day trading', country: 'Germany' },
    { id: 2, query: 'trading  day DAX!', country: 'Germany' },
    { id: 3, query: 'alias label', country: 'Germany', aliasOf: 'DAX day trading' },
    { id: 4, query: 'DAX day trading', country: 'France' },
    { id: 5, query: 'DAX day trading live', country: 'Germany' },
    { id: 6, query: 'a b c d e', country: '' },
    { id: 7, query: 'a b c d', country: 'Spain' },
    { id: 8, query: '...', country: 'Germany' },
    { id: 9, query: '   ', country: 'Germany' },
  ];
  const reversed = [...rows].reverse();
  const cache = createSemanticQueryCache();

  for (const dataset of [rows, reversed]) {
    for (const row of dataset) {
      const expected = refSelectionHistoryFor(row, dataset);
      assert.deepEqual(selectionHistoryFor(row, dataset), expected, `default mismatch id=${row.id}`);
      assert.deepEqual(selectionHistoryFor(row, dataset, cache), expected, `cached mismatch id=${row.id}`);
    }
  }
});

test('module cache handles >2048 eviction and >256-char bypass without drift', () => {
  for (let i = 0; i < 2150; i++) {
    const q = `unique_token_${i} trading strategy ${i % 10}`;
    assert.equal(semanticQueryKey(q), refSemanticQueryKey(q));
  }
  const firstAgain = 'unique_token_0 trading strategy 0';
  assert.equal(semanticQueryKey(firstAgain), refSemanticQueryKey(firstAgain));

  const longA = Array.from({ length: 80 }, (_, idx) => `tok${idx}`).join(' ');
  const longB = Array.from({ length: 80 }, (_, idx) => `tok${79 - idx}`).join(' ');
  assert.ok(longA.length > 256);
  assert.equal(semanticQueryKey(longA), refSemanticQueryKey(longA));
  assert.equal(isSemanticDuplicate(longA, [{ query: longB, country: 'Germany' }], 'Germany'), true);
});

test('evaluateQueryComposition, admitQueryCandidate, revalidateAdmission, and record admission match with semanticCache', () => {
  const candidate = buildQueryCandidate({
    query: 'DAX  day   trading',
    country: 'Germany',
    atoms: [
      { term: 'DAX', type: 'INSTRUMENT', role: 'ANCHOR', provenance: 'CURATED' },
      { term: 'day trading', type: 'TERMINOLOGY', role: 'MODIFIER', provenance: 'CURATED' },
    ],
    source: 'CURATED',
    relation: 'METHOD_INSTRUMENT',
  });
  const history = [{ query: 'trading day dax', country: 'Germany' }];
  const cache = createSemanticQueryCache();
  const now = '2027-01-02T12:00:00.000Z';

  assert.deepEqual(
    evaluateQueryComposition(candidate, { history, semanticCache: cache, now }),
    evaluateQueryComposition(candidate, { history, now }),
  );
  const dupAdmissionCached = admitQueryCandidate(candidate, { history, semanticCache: cache, now });
  const dupAdmissionUncached = admitQueryCandidate(candidate, { history, now });
  assert.deepEqual(dupAdmissionCached, dupAdmissionUncached);
  assert.ok(dupAdmissionCached.reasonCodes.includes('SEMANTIC_DUPLICATE'));

  // Revalidation without history must still fail closed on stored SEMANTIC_DUPLICATE.
  const preserved = revalidateAdmission(dupAdmissionCached, candidate, { semanticCache: cache, now });
  assert.equal(preserved.eligible, false);
  assert.ok(preserved.reasonCodes.includes('SEMANTIC_DUPLICATE'));

  // Record-level admission & revalidation behave identically with shared cache.
  const record = {
    id: 10,
    query: 'DAX day trading',
    country: 'Germany',
    primary_term: 'DAX',
    intent: 'strategy',
    generation_metadata: {
      atoms: candidate.atoms,
      retrievalSpecificity: { policyVersion: 'test-v1' },
    },
  };
  assert.deepEqual(
    admitQueryRecord(record, { history, semanticCache: cache, now }),
    admitQueryRecord(record, { history, now }),
  );
  assert.deepEqual(
    revalidateQueryRecordAdmission(record, { history, semanticCache: cache, now }),
    revalidateQueryRecordAdmission(record, { history, now }),
  );
});
