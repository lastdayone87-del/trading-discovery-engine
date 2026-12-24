import { promoteStrandedProposedCandidates } from '../server/strandedQueryPromotion';
import { createOperatorWriteDbPool, createReadOnlyDbPool } from '../server/dbCore';
import { parseStrandedPromotionCliArgs } from './strandedQueryPromotionArgs';

async function main() {
  const options = parseStrandedPromotionCliArgs(process.argv.slice(2));
  const { apply, auditAll, totalLimit, scanLimit } = options;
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
      // `--apply` is the explicit operator approval. The autonomous background
      // caller never passes this flag and still requires the persisted
      // stranded_candidate_promotion_enabled=true setting.
      approved: apply,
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
