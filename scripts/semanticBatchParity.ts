#!/usr/bin/env tsx
/**
 * Semantic batch parity harness (target architecture §3.7).
 *
 * Compares single-call vs batched Gemini semantic labels on a stratified
 * historical sample. Dry-run by default: prints the plan and exits without
 * spending quota. Live mode requires SEMANTIC_BATCH_PARITY_LIVE=true and
 * SEMANTIC_BATCH_PARITY_SAMPLE<=200 (hard cap). Enable batching in
 * production only if exact-label agreement >=98% with no citation leakage.
 */
import { existsSync, readFileSync } from 'node:fs';

const sampleArg = process.argv.find(arg => arg.startsWith('--sample='));
const SAMPLE_CANDIDATES = [
  sampleArg?.slice('--sample='.length),
  process.env.SEMANTIC_BATCH_PARITY_SAMPLE_PATH,
  'historical_sample.json',
  'scripts/fixtures/historical_sample.json',
  '/tmp/opencode/historical_sample_raw.json',
].filter((value): value is string => Boolean(value));
const SAMPLE_PATH = SAMPLE_CANDIDATES.find(candidate => existsSync(candidate)) || SAMPLE_CANDIDATES[0];
const live = String(process.env.SEMANTIC_BATCH_PARITY_LIVE || '').trim().toLowerCase() === 'true';
const sampleCap = Math.min(200, Math.max(1, Number(process.env.SEMANTIC_BATCH_PARITY_SAMPLE || '50') || 50));

function loadSample(): any[] {
  if (!existsSync(SAMPLE_PATH)) return [];
  const raw = readFileSync(SAMPLE_PATH, 'utf8');
  try {
    const rows = (JSON.parse(raw.includes('\"channel_id\"') && raw.trim().startsWith('[') ? raw : raw.split('\n').find(entry => entry.trim().startsWith('[')) || '[]')) as any[];
    const byLabel = new Map<string, any[]>();
    for (const row of rows) {
      const bucket = byLabel.get(row.prod_label) || [];
      bucket.push(row);
      byLabel.set(row.prod_label, bucket);
    }
    // Round-robin across label buckets so no single label exhausts the sample.
    const picked: any[] = [];
    const buckets = [...byLabel.values()];
    let exhausted = false;
    while (!exhausted && picked.length < sampleCap) {
      exhausted = true;
      for (const bucket of buckets) {
        const row = bucket.shift();
        if (row) { exhausted = false; picked.push(row); if (picked.length >= sampleCap) break; }
      }
    }
    return picked;
  } catch (error) {
    console.error(`Failed to parse parity sample ${SAMPLE_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

async function main(): Promise<void> {
  if (sampleArg && !existsSync(sampleArg.slice('--sample='.length))) {
    console.error(`Explicit --sample path does not exist: ${sampleArg.slice('--sample='.length)}`);
    process.exitCode = 1;
    return;
  }
  const sample = loadSample();
  console.log(JSON.stringify({
    mode: live ? 'live' : 'dry-run',
    samplePath: SAMPLE_PATH,
    sampleAvailable: sample.length,
    sampleCap,
    batchEnabled: String(process.env.SEMANTIC_BATCH_CLASSIFICATION_ENABLED || 'false'),
    acceptance: 'exact-label agreement >=98% and zero citation leakage, else batching stays disabled',
  }, null, 2));
  if (!live) {
    console.log('Dry-run only: set SEMANTIC_BATCH_PARITY_LIVE=true with a capped sample to spend quota on the comparison.');
    return;
  }
  if (!sample.length) {
    console.error(`No historical sample found (tried ${SAMPLE_CANDIDATES.join(', ')}); export one first and pass --sample=<path>.`);
    process.exitCode = 1;
    return;
  }
  const { GeminiSemanticProvider, defaultClient } = await import('../server/evidenceEngine/providers/GeminiSemanticProvider');
  // Wrap the underlying client to prove batched execution actually happened:
  // record every classify call that carried a batchSize>1 option.
  let batchedRows = 0;
  let batchedCalls = 0;
  let soloFallbackCalls = 0;
  let inBatchedPhase = false;
  const baseClient = defaultClient();
  const countingClient = baseClient ? {
    ...baseClient,
    classify: async (...args: any[]) => {
      const options = args[4] as { batchSize?: number } | undefined;
      if (options?.batchSize && options.batchSize > 1) {
        batchedCalls++;
        batchedRows += options.batchSize;
      } else if (inBatchedPhase) {
        // Per-item fallback singles during the batched phase were NOT served
        // by a batch response, even though they were dispatched with the batch.
        soloFallbackCalls++;
      }
      return (baseClient.classify as any)(...args);
    },
  } : undefined;
  const provider = new GeminiSemanticProvider(countingClient as any);
  const toInput = (row: any) => ({
    channel_id: row.channel_id,
    channel_name: row.channel_name,
    description: row.about || '',
    videos: (row.titles || []).map((title: string, index: number) => ({ title, description: (row.descriptions || [])[index] || '' })),
    video_titles: row.titles || [],
    video_descriptions: row.descriptions || [],
    country: row.country || 'UNKNOWN',
    playlists: (row.playlists || []).map((name: string) => ({ name })),
    job_id: 'semantic-batch-parity',
  }) as any;
  const labelOf = (items: any[]) => {
    const item = items.find(entry => entry?.provenance?.semantic?.taxonomyLabel);
    return item?.provenance?.semantic?.taxonomyLabel || (items.length ? 'EXECUTED' : 'FAILED');
  };
  // Single: batch disabled; result cache disabled so both phases measure live provider behavior.
  process.env.SEMANTIC_RESULT_CACHE_ENABLED = 'false';
  process.env.SEMANTIC_BATCH_CLASSIFICATION_ENABLED = 'false';
  const single = new Map<string, string>();
  for (const row of sample) {
    const items = await provider.collectEvidence(toInput(row), {} as any).catch(error => {
      console.error(`parity single phase failed for ${row.channel_id}:`, error instanceof Error ? error.message : String(error));
      return [] as any[];
    });
    single.set(row.channel_id, labelOf(items as any[]));
  }
  // Batched: concurrent calls inside the batch window coalesce.
  process.env.SEMANTIC_BATCH_CLASSIFICATION_ENABLED = 'true';
  process.env.SEMANTIC_BATCH_MAX_SIZE = '8';
  const batched = new Map<string, string>();
  const batchedItems = new Map<string, any[]>();
  // Bound concurrency to the batch size: launching every row at once would
  // turn provider rate-limit bursts into false parity failures.
  const chunkSize = Math.max(1, Math.min(10, Number(process.env.SEMANTIC_BATCH_MAX_SIZE || '8') || 8));
  inBatchedPhase = true;
  for (let start = 0; start < sample.length; start += chunkSize) {
    const chunk = sample.slice(start, start + chunkSize);
    await Promise.all(chunk.map(async (row) => {
      const items = await provider.collectEvidence(toInput(row), {} as any).catch(error => {
        console.error(`parity batched phase failed for ${row.channel_id}:`, error instanceof Error ? error.message : String(error));
        return [] as any[];
      });
      batched.set(row.channel_id, labelOf(items as any[]));
      batchedItems.set(row.channel_id, items as any[]);
    }));
  }
  // Citation leakage: a batched item must only cite its own channel's
  // documents. Flag any item whose fact/rawMatches reference a sibling
  // sample channel's title, or whose field indices exceed its own evidence.
  let leakageViolations = 0;
  // Leakage is checked on the exact items produced by the scored batched
  // phase above (batchedItems), never on a second batch run.
  const siblingTexts = sample.flatMap(row => [
    ...(row.titles || []).slice(0, 3),
    ...(row.descriptions || []).slice(0, 2).map((text: string) => String(text).slice(0, 1200)),
    ...(row.playlists || []).slice(0, 2),
  ]);
  const ownTextSet = (row: any) => new Set([
    ...(row.titles || []).slice(0, 3),
    ...(row.descriptions || []).slice(0, 2).map((text: string) => String(text).slice(0, 1200)),
    ...(row.playlists || []).slice(0, 2),
  ]);
  for (const row of sample) {
    const ownTitles = ownTextSet(row);
    for (const item of batchedItems.get(row.channel_id) || []) {
      const haystack = [item?.fact || '', ...((item?.rawMatches || []) as string[])].join(' ');
      if (siblingTexts.some(text => text && !ownTitles.has(text) && text.length > 12 && haystack.includes(text))) {
        leakageViolations++;
      }
      const fields = item?.provenance?.fields || [];
      for (const field of fields) {
        const limit = field.field === 'video_title' ? (row.titles || []).length
          : field.field === 'video_description' ? (row.descriptions || []).length
          : field.field === 'playlist_name' || field.field === 'playlist_description' ? (row.playlists || []).length
          : field.field === 'channel_bio' ? 1
          : 0;
        if (typeof field.index === 'number' && field.index >= limit) leakageViolations++;
      }
    }
  }
  let agree = 0;
  let compared = 0;
  let phaseFailures = 0;
  for (const row of sample) {
    const singleLabel = single.get(row.channel_id);
    const batchedLabel = batched.get(row.channel_id);
    if (singleLabel === 'FAILED' || batchedLabel === 'FAILED') { phaseFailures++; continue; }
    compared++;
    if (singleLabel === batchedLabel) agree += 1;
  }
  const agreement = compared ? agree / compared : 0;
  console.log(JSON.stringify({
    sampleSize: sample.length,
    exactAgreement: agreement,
    citationLeakageViolations: leakageViolations,
    compared,
    phaseFailures,
    batchedRows,
    batchedCalls,
    soloFallbackCalls,
    batchedServedRows: Math.max(0, batchedRows - soloFallbackCalls),
    batchedShare: sample.length ? Number((batchedRows / sample.length).toFixed(3)) : 0,
    gate: agreement >= 0.98 && leakageViolations === 0 && phaseFailures === 0 && compared === sample.length && (batchedRows - soloFallbackCalls) >= Math.ceil(sample.length * 0.8) ? 'PASS — batching may be enabled' : 'FAIL — batching stays disabled (agreement, leakage, failures, or batched-share gate failed)',
  }, null, 2));
  if (agreement < 0.98 || leakageViolations > 0 || phaseFailures > 0 || compared !== sample.length || (batchedRows - soloFallbackCalls) < Math.ceil(sample.length * 0.8)) process.exitCode = 2;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
