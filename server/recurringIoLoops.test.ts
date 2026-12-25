import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.dirname(fileURLToPath(import.meta.url));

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

test('recordQueryArmOutcome collapses page observation scans, skips unchanged summary work, and preserves PRODUCTIVE cleanup', () => {
  const src = fs.readFileSync(path.join(serverDir, 'queryDiscoveryArms.ts'), 'utf8');
  const start = src.indexOf('export async function recordQueryArmOutcome');
  const end = src.indexOf('export async function reconcileQueryArmOutcomes', start);
  const body = src.slice(start, end);

  assert.match(body, /\), pages AS \(/);
  assert.match(body, /COUNT\(\*\) FILTER \(WHERE p\.novelty IS NOT NULL\)::int AS pages_with_novelty/);
  assert.match(body, /COALESCE\(SUM\(p\.raw_result_count\),0\)::int AS results_explored/);
  assert.match(body, /FROM run CROSS JOIN pages/);
  assert.match(body, /AS arm_summary_status/);
  assert.match(body, /if \(!contributionChanged && previous\?\.arm_summary_status != null\)/);
  assert.match(body, /previous\.arm_summary_status === 'PRODUCTIVE'/);
  assert.match(body, /novelty_cooldown_until=NULL, novelty_state='PRODUCTIVE'/);
});

test('reconcileQueryArmOutcomes enforces 30-min cadence for mutable/unmeasured runs, global-seen exclusion, and 6-hour backstop', () => {
  const src = fs.readFileSync(path.join(serverDir, 'queryDiscoveryArms.ts'), 'utf8');
  const start = src.indexOf('export async function reconcileQueryArmOutcomes');
  const body = src.slice(start);

  assert.match(body, /LEFT JOIN query_discovery_arms a/);
  assert.match(body, /r\.query_run_id IS NULL/);
  assert.match(body, /r\.last_checked_at < qr\.completed_at/);
  assert.match(body, /r\.last_checked_at < now\(\)-interval '6 hours'/);
  assert.match(body, /r\.last_checked_at < now\(\)-interval '30 minutes'\s+AND \(\s+r\.novelty_observed = false\s+OR \(r\.novelty_observed = true AND a\.query_id IS NULL\)/);
  assert.match(body, /qr\.completed_at > now\(\)-interval '60 minutes'/);
  assert.match(body, /r\.fresh_confirmed > 0/);
  assert.match(body, /r\.quota_units <> GREATEST\(0, COALESCE\(qr\.quota_used, 0\)\)/);
  assert.match(body, /cs\.funnel_outcome='TRADING_CONFIRMED'/);
  assert.match(body, /cs\.country_outcome IN \('CONFIRMED','LIKELY'\)/);
  assert.match(body, /FROM channels c\s+WHERE c\.channel_id=cs\.channel_id/);
  assert.match(body, /FROM channel_sightings prior\s+WHERE prior\.channel_id=cs\.channel_id/);
});
