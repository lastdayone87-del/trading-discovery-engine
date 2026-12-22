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

function arg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  // A dangling option must never silently fall back to the configured/default
  // bound: that could process more rows than the operator specified.
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${name} requires an explicit value.`);
  }
  return value;
}

export function parseStrandedPromotionCliArgs(argv: string[]): StrandedPromotionCliOptions {
  const dryRunFlag = argv.includes('--dry-run');
  const auditAll = argv.includes('--audit-all');
  const apply = argv.includes('--apply') && !dryRunFlag && !auditAll;
  if (auditAll && argv.includes('--apply')) {
    throw new Error('--audit-all is read-only and cannot be combined with --apply.');
  }
  const rawLimit = arg(argv, '--limit');
  const rawScan = arg(argv, '--scan-limit');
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
