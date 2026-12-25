import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const serverDir = path.dirname(new URL(import.meta.url).pathname);

test('reconcileStaleClassificationSightings uses single-pass materialized Hash Anti Join with per-kind limits', () => {
  const src = fs.readFileSync(path.join(serverDir, 'dbCore.ts'), 'utf8');
  const start = src.indexOf('export async function reconcileStaleClassificationSightings');
  assert.ok(start >= 0, 'function must exist');
  const end = src.indexOf('\nexport ', start + 1);
  const body = src.slice(start, end >= 0 ? end : undefined);

  assert.match(body, /WITH active_jobs AS MATERIALIZED/i);
  assert.match(body, /j\.payload->>'channelId' IS NOT NULL/i);
  assert.match(body, /pending_sightings AS MATERIALIZED/i);
  assert.match(body, /ROW_NUMBER\(\) OVER \(PARTITION BY kind ORDER BY observed_at, id\)/i);
  assert.match(body, /WHERE rn <= \$1::int/i);
  assert.match(body, /updated_stale AS/i);
  assert.match(body, /updated_orphans AS/i);
  assert.match(body, /c\.scan_status <> 'CLASSIFICATION_PENDING'/i);
  assert.match(body, /ps\.observed_at < now\(\)-interval '5 minutes'/i);
});

test('recordQueryArmOutcome collapses page observation scans and skips unchanged summary work', () => {
  const src = fs.readFileSync(path.join(serverDir, 'queryDiscoveryArms.ts'), 'utf8');
  const start = src.indexOf('export async function recordQueryArmOutcome');
  const end = src.indexOf('export async function reconcileQueryArmOutcomes', start);
  const body = src.slice(start, end);

  assert.match(body, /\), pages AS \(/);
  assert.match(body, /COUNT\(\*\) FILTER \(WHERE p\.novelty IS NOT NULL\)::int AS pages_with_novelty/);
  assert.match(body, /COALESCE\(SUM\(p\.raw_result_count\),0\)::int AS results_explored/);
  assert.match(body, /FROM run CROSS JOIN pages/);
  assert.match(body, /AS has_arm_summary/);
  assert.match(body, /if \(!contributionChanged && previous\?\.has_arm_summary === true\) return;/);
});

test('reconcileQueryArmOutcomes preserves 30-min cadence for mutable runs and 6-hour backstop for settled runs', () => {
  const src = fs.readFileSync(path.join(serverDir, 'queryDiscoveryArms.ts'), 'utf8');
  const start = src.indexOf('export async function reconcileQueryArmOutcomes');
  const body = src.slice(start);

  assert.match(body, /LEFT JOIN query_discovery_arms a/);
  assert.match(body, /r\.query_run_id IS NULL/);
  assert.match(body, /r\.novelty_observed = false/);
  assert.match(body, /r\.last_checked_at < qr\.completed_at/);
  assert.match(body, /a\.query_id IS NULL/);
  assert.match(body, /r\.last_checked_at < now\(\)-interval '6 hours'/);
  assert.match(body, /r\.last_checked_at < now\(\)-interval '30 minutes'/);
  assert.match(body, /qr\.completed_at > now\(\)-interval '60 minutes'/);
  assert.match(body, /r\.fresh_confirmed > 0/);
  assert.match(body, /r\.quota_units <> GREATEST\(0, COALESCE\(qr\.quota_used, 0\)\)/);
  assert.match(body, /cs\.funnel_outcome='TRADING_CONFIRMED'/);
  assert.match(body, /cs\.country_outcome IN \('CONFIRMED','LIKELY'\)/);
});
