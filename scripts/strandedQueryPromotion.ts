import { promoteStrandedProposedCandidates } from '../server/strandedQueryPromotion';
import { createOperatorWriteDbPool, createReadOnlyDbPool } from '../server/dbCore';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const dryRunFlag = process.argv.includes('--dry-run');
  const auditAll = process.argv.includes('--audit-all');
  const apply = process.argv.includes('--apply') && !dryRunFlag && !auditAll;
  if (auditAll && process.argv.includes('--apply')) {
    throw new Error('--audit-all is read-only and cannot be combined with --apply.');
  }
  const rawLimit = arg('--limit');
  const rawScan = arg('--scan-limit');
  const totalLimit = rawLimit === undefined ? undefined : Number(rawLimit);
  const scanLimit = rawScan === undefined ? undefined : Number(rawScan);
  if (totalLimit !== undefined && (!Number.isInteger(totalLimit) || totalLimit < 1 || totalLimit > 1000)) {
    throw new Error('--limit must be an integer between 1 and 1000.');
  }
  if (scanLimit !== undefined && (!Number.isInteger(scanLimit) || scanLimit < 1 || scanLimit > 100000)) {
    throw new Error('--scan-limit must be an integer between 1 and 100000.');
  }
  // Dry runs are strictly read-only: use the operator read-only pool so this
  // command can audit production without running migrations or writing.
  const db = apply
    ? createOperatorWriteDbPool('stranded-query-promotion')
    : createReadOnlyDbPool('stranded-query-promotion-audit');
  try {
    const result = await promoteStrandedProposedCandidates({
      dryRun: !apply,
      auditAll,
      totalLimit,
      scanLimit,
      db,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!apply) {
      console.error('DRY RUN ONLY. Re-run with --apply after explicit production approval.');
    }
  } finally {
    await db.end().catch(() => undefined);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
