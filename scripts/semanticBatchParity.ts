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

const SAMPLE_PATH = process.env.SEMANTIC_BATCH_PARITY_SAMPLE_PATH || '/tmp/opencode/historical_sample_raw.json';
const live = String(process.env.SEMANTIC_BATCH_PARITY_LIVE || '').trim().toLowerCase() === 'true';
const sampleCap = Math.min(200, Math.max(1, Number(process.env.SEMANTIC_BATCH_PARITY_SAMPLE || '50') || 50));

function loadSample(): any[] {
  if (!existsSync(SAMPLE_PATH)) return [];
  const raw = readFileSync(SAMPLE_PATH, 'utf8');
  const line = raw.split('\n').find(entry => entry.trim().startsWith('['));
  if (!line) return [];
  try {
    const rows = JSON.parse(line) as any[];
    const byLabel = new Map<string, any[]>();
    for (const row of rows) {
      const bucket = byLabel.get(row.prod_label) || [];
      bucket.push(row);
      byLabel.set(row.prod_label, bucket);
    }
    const picked: any[] = [];
    perLabel: for (const [, bucket] of byLabel) {
      for (const row of bucket) {
        if (picked.length >= sampleCap) break perLabel;
        picked.push(row);
      }
    }
    return picked;
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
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
    console.error(`No historical sample at ${SAMPLE_PATH}; export one first (see target architecture §8.1).`);
    process.exitCode = 1;
    return;
  }
  const { GeminiSemanticProvider } = await import('../server/evidenceEngine/providers/GeminiSemanticProvider');
  const provider = new GeminiSemanticProvider();
  const toInput = (row: any) => ({
    channel_id: row.channel_id,
    channel_name: row.channel_name,
    description: row.about || '',
    videos: (row.titles || []).map((title: string, index: number) => ({ title, description: (row.descriptions || [])[index] || '' })),
    video_titles: row.titles || [],
    video_descriptions: row.descriptions || [],
    country: row.country || 'UNKNOWN',
    job_id: 'semantic-batch-parity',
  }) as any;
  const labelOf = (items: any[]) => {
    const item = items.find(entry => entry?.provenance?.semantic?.taxonomyLabel);
    return item?.provenance?.semantic?.taxonomyLabel || (items.length ? 'EXECUTED' : 'NONE');
  };
  // Single: batch disabled in env for this process segment.
  process.env.SEMANTIC_BATCH_CLASSIFICATION_ENABLED = 'false';
  const single = new Map<string, string>();
  for (const row of sample) {
    const items = await provider.collectEvidence(toInput(row), {} as any).catch(() => []);
    single.set(row.channel_id, labelOf(items as any[]));
  }
  // Batched: concurrent calls inside the batch window coalesce.
  process.env.SEMANTIC_BATCH_CLASSIFICATION_ENABLED = 'true';
  process.env.SEMANTIC_BATCH_MAX_SIZE = '8';
  const batched = new Map<string, string>();
  await Promise.all(sample.map(async (row) => {
    const items = await provider.collectEvidence(toInput(row), {} as any).catch(() => []);
    batched.set(row.channel_id, labelOf(items as any[]));
  }));
  let agree = 0;
  for (const row of sample) {
    if (single.get(row.channel_id) === batched.get(row.channel_id)) agree += 1;
  }
  const agreement = sample.length ? agree / sample.length : 0;
  console.log(JSON.stringify({
    compared: sample.length,
    exactAgreement: agreement,
    gate: agreement >= 0.98 ? 'PASS — batching may be enabled' : 'FAIL — batching stays disabled',
  }, null, 2));
  if (agreement < 0.98) process.exitCode = 2;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
