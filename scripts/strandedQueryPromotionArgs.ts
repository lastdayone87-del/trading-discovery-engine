/**
 * Pure CLI argument validation for the stranded-query promotion operator
 * command. Kept dependency-free so tests can verify fail-closed parsing
 * without importing server/database modules.
 */
export interface StrandedPromotionCliOptions {
  dryRun: boolean;
  auditAll: boolean;
  apply: boolean;
  totalLimit?: number;
  scanLimit?: number;
}

const FLAG_OPTIONS = new Set(['--dry-run', '--audit-all', '--apply']);
const VALUE_OPTIONS = new Set(['--limit', '--scan-limit']);

export function parseStrandedPromotionCliArgs(argv: string[]): StrandedPromotionCliOptions {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (FLAG_OPTIONS.has(token)) {
      flags.add(token);
      continue;
    }
    if (VALUE_OPTIONS.has(token)) {
      const value = argv[index + 1];
      // A dangling option must never silently fall back to the configured/
      // default bound: that could process more rows than the operator
      // specified.
      if (value === undefined || value.startsWith('--') || value.startsWith('-')) {
        throw new Error(`${token} requires an explicit value.`);
      }
      if (values.has(token)) {
        throw new Error(`${token} must not be provided more than once.`);
      }
      values.set(token, value);
      index += 1;
      continue;
    }
    if (token.startsWith('-')) {
      throw new Error(`Unknown option: ${token}`);
    }
    throw new Error(`Unexpected positional argument: ${token}`);
  }

  const dryRunFlag = flags.has('--dry-run');
  const auditAll = flags.has('--audit-all');
  const apply = flags.has('--apply') && !dryRunFlag && !auditAll;
  if (auditAll && flags.has('--apply')) {
    throw new Error('--audit-all is read-only and cannot be combined with --apply.');
  }
  const rawLimit = values.get('--limit');
  const rawScan = values.get('--scan-limit');
  const totalLimit = rawLimit === undefined ? undefined : Number(rawLimit);
  const scanLimit = rawScan === undefined ? undefined : Number(rawScan);
  if (totalLimit !== undefined && (!Number.isInteger(totalLimit) || totalLimit < 1 || totalLimit > 1000)) {
    throw new Error('--limit must be an integer between 1 and 1000.');
  }
  if (scanLimit !== undefined && (!Number.isInteger(scanLimit) || scanLimit < 1 || scanLimit > 100000)) {
    throw new Error('--scan-limit must be an integer between 1 and 100000.');
  }
  return { dryRun: !apply, auditAll, apply, totalLimit, scanLimit };
}
