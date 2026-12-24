/**
 * CLI safety regression tests for the stranded-query promotion operator
 * script. Argument validation must fail closed before any database pool is
 * created, dry runs must use the read-only pool, and only explicit --apply may
 * open the operator write pool.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parseStrandedPromotionCliArgs } from '../scripts/strandedQueryPromotionArgs';

const source = readFileSync(new URL('../scripts/strandedQueryPromotion.ts', import.meta.url), 'utf8');

test('stranded promotion CLI rejects dangling options and out-of-range bounds', () => {
  for (const argv of [
    ['--limit'],
    ['--scan-limit'],
    ['--limit', '--dry-run'],
    ['--scan-limit', '--apply'],
  ]) {
    assert.throws(() => parseStrandedPromotionCliArgs(argv), /requires an explicit value/, argv.join(' '));
  }
  for (const argv of [
    ['--limit', '0'],
    ['--limit', '1001'],
    ['--limit', '1.5'],
    ['--limit', 'abc'],
    ['--scan-limit', '0'],
    ['--scan-limit', '100001'],
    ['--scan-limit', 'abc'],
  ]) {
    assert.throws(() => parseStrandedPromotionCliArgs(argv), /must be an integer between/, argv.join(' '));
  }
  assert.throws(
    () => parseStrandedPromotionCliArgs(['--audit-all', '--apply']),
    /--audit-all is read-only and cannot be combined with --apply/,
  );
  for (const argv of [
    ['--apply', '--limt', '1'],
    ['--limit=5'],
    ['--apply', 'extra'],
    ['-x'],
  ]) {
    assert.throws(() => parseStrandedPromotionCliArgs(argv), /Unknown option|Unexpected positional argument/, argv.join(' '));
  }
  assert.throws(
    () => parseStrandedPromotionCliArgs(['--apply', '--limit', '2', '--limit', '3']),
    /must not be provided more than once/,
  );
});

test('stranded promotion CLI parses safe dry-run, audit-all, and explicit apply defaults', () => {
  assert.deepEqual(parseStrandedPromotionCliArgs([]), {
    dryRun: true,
    auditAll: false,
    apply: false,
    totalLimit: undefined,
    scanLimit: undefined,
  });
  assert.deepEqual(parseStrandedPromotionCliArgs(['--dry-run', '--limit', '500', '--scan-limit', '250']), {
    dryRun: true,
    auditAll: false,
    apply: false,
    totalLimit: 500,
    scanLimit: 250,
  });
  assert.deepEqual(parseStrandedPromotionCliArgs(['--audit-all']), {
    dryRun: true,
    auditAll: true,
    apply: false,
    totalLimit: undefined,
    scanLimit: undefined,
  });
  assert.deepEqual(parseStrandedPromotionCliArgs(['--apply', '--limit', '750']), {
    dryRun: false,
    auditAll: false,
    apply: true,
    totalLimit: 750,
    scanLimit: undefined,
  });
  assert.equal(parseStrandedPromotionCliArgs(['--apply', '--dry-run']).apply, false,
    '--dry-run must always override --apply');
});

test('stranded promotion CLI keeps dry-run read-only and gates the write pool on explicit --apply approval', () => {
  assert.match(source, /createOperatorWriteDbPool\('stranded-query-promotion'\)/);
  assert.match(source, /createReadOnlyDbPool\('stranded-query-promotion-audit'\)/);
  assert.match(source, /approved: apply,/);
  assert.match(source, /DRY RUN ONLY\. Re-run with --apply after explicit production approval\./);
  assert.doesNotMatch(source, /\bgetDb\b/);
});
