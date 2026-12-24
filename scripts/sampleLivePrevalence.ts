/**
 * Read-only stratified live-prevalence sampler & Horvitz-Thompson estimator
 * for determining the permanent CLASSIFIER_V13_TAU_T threshold once enough
 * live incoming admission traffic is audited.
 *
 * SAFETY:
 *   - Pure read-only (SELECT only) — never mutates any DB table.
 *   - Uses a bounded LIMIT per stratum and a short statement_timeout so it
 *     cannot impact production load.
 *   - Also supports `--offline <audit.jsonl>` mode to compute pi_hat ± 95% CI
 *     from an exported JSONL audit file without any database connection.
 *
 * Usage:
 *   # 1. Compute Horvitz-Thompson π̂_live from a completed human-audit JSONL:
 *   npx tsx scripts/sampleLivePrevalence.ts --offline /path/to/audited_sample.jsonl
 *
 *   # 2. (Only when explicitly approved) pull a stratified read-only sample:
 *   DATABASE_URL=... npx tsx scripts/sampleLivePrevalence.ts --sample-size 400 --days 30 --out sample.jsonl
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export interface StratifiedStratumTotal {
  stratum: string;
  populationN: number;
}

export interface AuditedPrevalenceRow {
  channelId: string;
  stratum: string;
  /** Human-audited label under the locked-in policy: 'T' | 'A' | 'N' | 'AMBIGUOUS' */
  label: 'T' | 'A' | 'N' | 'AMBIGUOUS';
  /** Optional v13 raw pT score at the time of admission for TPR/FPR estimation. */
  v13Score?: number | null;
}

export interface HorvitzThompsonResult {
  totalPopulationN: number;
  auditedNonAmbiguousN: number;
  excludedAmbiguousN: number;
  piHat: number;
  se: number;
  ci95: [number, number];
  byStratum: Array<{
    stratum: string;
    populationN: number;
    weight: number;
    sampleN: number;
    sampleT: number;
    pT: number;
  }>;
  projectedPrecisionAtThreshold?: Array<{
    threshold: number;
    tprHat: number;
    fprHat: number;
    projectedPrecision: number;
    autoTRateHat: number;
  }>;
}

const Z_95 = 1.959963984540054;

/**
 * Pure Horvitz-Thompson stratified prevalence estimator with Neyman/stratified
 * finite-population variance and 95% Wald CI (clamped to [0, 1]).
 */
export function estimateStratifiedPrevalence(
  strataTotals: StratifiedStratumTotal[],
  rows: AuditedPrevalenceRow[],
  thresholds: number[] = [0.85, 0.90, 0.93, 0.95],
): HorvitzThompsonResult {
  const popMap = new Map<string, number>();
  let totalN = 0;
  for (const s of strataTotals) {
    if (s.populationN <= 0) continue;
    popMap.set(s.stratum, s.populationN);
    totalN += s.populationN;
  }
  if (totalN <= 0) {
    throw new Error('total populationN must be > 0');
  }

  let excludedAmbiguousN = 0;
  const byStratumRows = new Map<string, AuditedPrevalenceRow[]>();
  for (const row of rows) {
    if (!popMap.has(row.stratum)) continue;
    if (row.label === 'AMBIGUOUS') {
      excludedAmbiguousN += 1;
      continue;
    }
    const bucket = byStratumRows.get(row.stratum) || [];
    bucket.push(row);
    byStratumRows.set(row.stratum, bucket);
  }

  let piHat = 0;
  let variance = 0;
  let auditedNonAmbiguousN = 0;
  const byStratum: HorvitzThompsonResult['byStratum'] = [];

  for (const [stratum, N_h] of popMap.entries()) {
    const sample = byStratumRows.get(stratum) || [];
    const n_h = sample.length;
    const W_h = N_h / totalN;
    const tCount = sample.filter((r) => r.label === 'T').length;
    const p_h = n_h > 0 ? tCount / n_h : 0;
    auditedNonAmbiguousN += n_h;
    piHat += W_h * p_h;
    if (n_h > 1) {
      const fpc = Math.max(0, 1 - n_h / N_h);
      variance += W_h * W_h * fpc * (p_h * (1 - p_h)) / (n_h - 1);
    }
    byStratum.push({ stratum, populationN: N_h, weight: W_h, sampleN: n_h, sampleT: tCount, pT: p_h });
  }

  const se = Math.sqrt(Math.max(0, variance));
  const ci95: [number, number] = [Math.max(0, piHat - Z_95 * se), Math.min(1, piHat + Z_95 * se)];

  // Optional stratified TPR / FPR / Bayes precision projection if v13Score is present.
  const scoredRows = rows.filter((r) => r.label !== 'AMBIGUOUS' && typeof r.v13Score === 'number' && Number.isFinite(r.v13Score));
  let projectedPrecisionAtThreshold: HorvitzThompsonResult['projectedPrecisionAtThreshold'];
  if (scoredRows.length >= 20) {
    projectedPrecisionAtThreshold = thresholds.map((threshold) => {
      let tpWeight = 0;
      let fpWeight = 0;
      let posWeight = 0;
      let negWeight = 0;
      for (const [stratum, N_h] of popMap.entries()) {
        const sample = scoredRows.filter((r) => r.stratum === stratum);
        if (!sample.length) continue;
        const unitW = N_h / sample.length;
        for (const r of sample) {
          const pred = (r.v13Score as number) >= threshold;
          if (r.label === 'T') {
            posWeight += unitW;
            if (pred) tpWeight += unitW;
          } else {
            negWeight += unitW;
            if (pred) fpWeight += unitW;
          }
        }
      }
      const tprHat = posWeight > 0 ? tpWeight / posWeight : 0;
      const fprHat = negWeight > 0 ? fpWeight / negWeight : 0;
      const num = piHat * tprHat;
      const den = num + (1 - piHat) * fprHat;
      const projectedPrecision = den > 0 ? num / den : 0;
      const autoTRateHat = (tpWeight + fpWeight) / Math.max(posWeight + negWeight, 1e-9);
      return { threshold, tprHat, fprHat, projectedPrecision, autoTRateHat };
    });
  }

  return {
    totalPopulationN: totalN,
    auditedNonAmbiguousN,
    excludedAmbiguousN,
    piHat,
    se,
    ci95,
    byStratum,
    projectedPrecisionAtThreshold,
  };
}

function getArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function runOffline(path: string): Promise<void> {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const strataMap = new Map<string, number>();
  const rows: AuditedPrevalenceRow[] = [];
  for (const line of lines) {
    const obj = JSON.parse(line);
    if (obj.kind === 'stratum_total') {
      strataMap.set(String(obj.stratum), Number(obj.populationN));
    } else if (obj.channelId && obj.stratum && obj.label) {
      rows.push({
        channelId: String(obj.channelId),
        stratum: String(obj.stratum),
        label: obj.label,
        v13Score: typeof obj.v13Score === 'number' ? obj.v13Score : null,
      });
    }
  }
  const totals = Array.from(strataMap.entries()).map(([stratum, populationN]) => ({ stratum, populationN }));
  const res = estimateStratifiedPrevalence(totals, rows);
  console.log(JSON.stringify(res, null, 2));
}

async function runReadOnlySample(): Promise<void> {
  const days = Math.max(1, Math.min(90, Number(getArg('--days') || 30)));
  const totalSample = Math.max(50, Math.min(1000, Number(getArg('--sample-size') || 400)));
  const outPath = getArg('--out');
  const dsn = process.env.DATABASE_URL;
  if (!dsn) {
    throw new Error('DATABASE_URL is required for --sample mode (or pass --offline <audit.jsonl>).');
  }
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: dsn, max: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '15000'");
    const totalsRes = await client.query(
      `WITH latest AS (
         SELECT DISTINCT ON (channel_id) channel_id, COALESCE(decision, 'UNKNOWN') AS stratum
           FROM unified_admission_evaluations
          WHERE created_at >= NOW() - ($1::int || ' days')::interval
          ORDER BY channel_id, created_at DESC
       )
       SELECT stratum, COUNT(*)::text AS cnt FROM latest GROUP BY 1 ORDER BY 1`,
      [days],
    );
    const strataTotals = (totalsRes.rows as Array<{ stratum: string; cnt: string }>).map((r) => ({ stratum: r.stratum, populationN: Number(r.cnt) }));
    const popN = strataTotals.reduce((s, r) => s + r.populationN, 0);
    if (!popN) {
      throw new Error(`No rows found in unified_admission_evaluations over the last ${days} days.`);
    }

    const allocArg = getArg('--allocation');
    const customAlloc = new Map<string, number>();
    if (allocArg) {
      for (const pair of allocArg.split(',')) {
        const [k, v] = pair.split(':').map((s) => s.trim());
        const n = Number(v);
        if (k && Number.isInteger(n) && n > 0) customAlloc.set(k, n);
      }
    }

    const lines: string[] = [];
    for (const s of strataTotals) {
      lines.push(JSON.stringify({ kind: 'stratum_total', stratum: s.stratum, populationN: s.populationN }));
      // Use explicit Neyman/balanced allocation when provided; otherwise proportional with floor of 20.
      const take = customAlloc.has(s.stratum)
        ? Math.min(s.populationN, customAlloc.get(s.stratum) as number)
        : Math.max(Math.min(20, s.populationN), Math.round((s.populationN / popN) * totalSample));
      const samp = await client.query(
        `WITH latest AS (
           SELECT DISTINCT ON (channel_id)
                  channel_id,
                  COALESCE(decision, 'UNKNOWN') AS decision,
                  decision_source,
                  model,
                  probability,
                  created_at,
                  evidence_snapshot
             FROM unified_admission_evaluations
            WHERE created_at >= NOW() - ($1::int || ' days')::interval
            ORDER BY channel_id, created_at DESC
         )
         SELECT channel_id, decision, decision_source, model, probability, created_at,
                evidence_snapshot->>'channelName' AS channel_name,
                LEFT(COALESCE(evidence_snapshot->>'description', ''), 350) AS bio_excerpt,
                evidence_snapshot->'videos' AS videos_json,
                evidence_snapshot->'links' AS links_json
           FROM latest
          WHERE decision = $2
          ORDER BY md5(channel_id || ':v13-live-audit-2026-12-24')
          LIMIT $3`,
        [days, s.stratum, take],
      );
      for (const row of samp.rows as Array<{
        channel_id: string;
        decision: string;
        decision_source: string | null;
        model: string | null;
        probability: string | number | null;
        created_at: string;
        channel_name: string | null;
        bio_excerpt: string | null;
        videos_json: unknown;
        links_json: unknown;
      }>) {
        lines.push(
          JSON.stringify({
            kind: 'sample_row',
            channelId: row.channel_id,
            channelName: row.channel_name || '',
            stratum: row.decision,
            decisionSource: row.decision_source || null,
            upstreamModel: row.model || null,
            upstreamProbability: row.probability === null ? null : Number(row.probability),
            evaluatedAt: row.created_at,
            bioExcerpt: row.bio_excerpt || '',
            videos: row.videos_json || [],
            links: row.links_json || [],
            v13Score: null, // Optional: fill via offline v13 scoring for stratified TPR/FPR projection
            label: null, // Fill in during human audit: 'T' | 'A' | 'N' | 'AMBIGUOUS'
          }),
        );
      }
    }
    await client.query('ROLLBACK');
    const output = lines.join('\n') + '\n';
    if (outPath) {
      writeFileSync(outPath, output, 'utf8');
      console.log(`Wrote ${lines.length} lines to ${outPath} (read-only snapshot; fill in "label" and run --offline).`);
    } else {
      process.stdout.write(output);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const offline = getArg('--offline');
  (offline ? runOffline(offline) : runReadOnlySample()).catch((err) => {
    console.error('[sampleLivePrevalence] error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
