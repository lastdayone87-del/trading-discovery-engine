/**
 * Read-only stratified live-prevalence sampler & Horvitz-Thompson estimator
 * for determining the permanent CLASSIFIER_V13_TAU_T threshold once enough
 * live incoming admission traffic is audited.
 *
 * SAFETY:
 *   - Pure read-only (`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`) —
 *     never mutates any DB table and evaluates totals + per-stratum samples
 *     from a single consistent snapshot with deterministic ordering.
 *   - Samples the complete admission ledger (`semantic_admission_decisions`
 *     joined to `semantic_admission_candidates`, plus undecided candidate holds)
 *     so local `CLASSIFIER_V13` (`V13_AUTO_T`) and `DETERMINISTIC` admissions
 *     are included alongside cloud semantic verdicts.
 *   - Uses a bounded LIMIT per stratum and a short statement_timeout so it
 *     cannot impact production load.
 *   - Also supports `--offline <audit.jsonl>` mode to compute pi_hat ± 95% CI
 *     and ambiguity bounds from an exported JSONL audit file without any DB.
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

export type AuditLabel = 'T' | 'A' | 'N' | 'AMBIGUOUS';
const ALLOWED_LABELS: ReadonlySet<string> = new Set<AuditLabel>(['T', 'A', 'N', 'AMBIGUOUS']);

export interface AuditedPrevalenceRow {
  channelId: string;
  stratum: string;
  /** Human-audited label under the locked-in policy: 'T' | 'A' | 'N' | 'AMBIGUOUS' */
  label: AuditLabel;
  /** Optional v13 raw pT score at the time of admission for TPR/FPR estimation. */
  v13Score?: number | null;
}

export interface StratifiedEstimateSummary {
  piHat: number;
  se: number;
  ci95: [number, number];
}

export interface HorvitzThompsonResult {
  totalPopulationN: number;
  auditedNonAmbiguousN: number;
  excludedAmbiguousN: number;
  /** Ambiguous-excluded stratified estimate (assuming resolved mix within stratum). */
  piHat: number;
  se: number;
  ci95: [number, number];
  /** Full-population conservative bounds treating all AMBIGUOUS rows as non-T or T. */
  bounds: {
    ambAsNonT: StratifiedEstimateSummary;
    ambAsT: StratifiedEstimateSummary;
  };
  byStratum: Array<{
    stratum: string;
    populationN: number;
    weight: number;
    sampleTotalN: number;
    sampleN: number;
    sampleAmbiguous: number;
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
  projectionUnavailableReason?: string;
}

const Z_95 = 1.959963984540054;

function computeStratifiedRate(
  popMap: Map<string, number>,
  totalN: number,
  bucketFn: (stratum: string) => { n: number; t: number },
  allowSingleWithPopGtOne = false,
): StratifiedEstimateSummary {
  let piHat = 0;
  let variance = 0;
  for (const [stratum, N_h] of popMap.entries()) {
    const { n: n_h, t: tCount } = bucketFn(stratum);
    if (n_h === 0) {
      throw new Error(`STRATUM_UNAUDITED: stratum "${stratum}" (N=${N_h}) has 0 audited rows.`);
    }
    if (n_h === 1 && N_h > 1 && !allowSingleWithPopGtOne) {
      throw new Error(`STRATUM_UNDERSAMPLED: stratum "${stratum}" (N=${N_h}) requires at least 2 audited rows for variance estimation.`);
    }
    const W_h = N_h / totalN;
    const p_h = tCount / n_h;
    piHat += W_h * p_h;
    if (n_h > 1) {
      const fpc = Math.max(0, 1 - n_h / N_h);
      variance += W_h * W_h * fpc * (p_h * (1 - p_h)) / (n_h - 1);
    }
  }
  const se = Math.sqrt(Math.max(0, variance));
  return {
    piHat,
    se,
    ci95: [Math.max(0, piHat - Z_95 * se), Math.min(1, piHat + Z_95 * se)],
  };
}

function assertValidAuditLabel(raw: unknown, context: string): asserts raw is AuditLabel {
  if (typeof raw !== 'string' || !ALLOWED_LABELS.has(raw)) {
    throw new Error(`INVALID_AUDIT_LABEL (${context}): expected one of T, A, N, AMBIGUOUS; got ${JSON.stringify(raw)}`);
  }
}

/**
 * Pure Horvitz-Thompson stratified prevalence estimator with Neyman/stratified
 * finite-population variance, 95% Wald CI (clamped to [0, 1]), fail-closed
 * validation for invalid/missing/unaudited strata, and explicit ambiguity bounds.
 */
export function estimateStratifiedPrevalence(
  strataTotals: StratifiedStratumTotal[],
  rows: AuditedPrevalenceRow[],
  thresholds: number[] = [0.85, 0.90, 0.93, 0.95],
): HorvitzThompsonResult {
  const popMap = new Map<string, number>();
  let totalN = 0;
  for (const s of strataTotals) {
    if (!Number.isFinite(s.populationN) || s.populationN < 0) {
      throw new Error(`INVALID_POPULATION_N: stratum "${s.stratum}" has populationN=${s.populationN}`);
    }
    if (s.populationN === 0) continue;
    popMap.set(s.stratum, s.populationN);
    totalN += s.populationN;
  }
  if (totalN <= 0) {
    throw new Error('total populationN must be > 0');
  }

  let excludedAmbiguousN = 0;
  const resolvedByStratum = new Map<string, AuditedPrevalenceRow[]>();
  const allByStratum = new Map<string, AuditedPrevalenceRow[]>();
  for (const row of rows) {
    assertValidAuditLabel(row.label, row.channelId);
    if (!popMap.has(row.stratum)) continue;
    const allBucket = allByStratum.get(row.stratum) || [];
    allBucket.push(row);
    allByStratum.set(row.stratum, allBucket);
    if (row.label === 'AMBIGUOUS') {
      excludedAmbiguousN += 1;
      continue;
    }
    const resBucket = resolvedByStratum.get(row.stratum) || [];
    resBucket.push(row);
    resolvedByStratum.set(row.stratum, resBucket);
  }

  // Fail closed when any populated stratum has zero resolved rows (or <2 when N_h > 1).
  const ambExcluded = computeStratifiedRate(popMap, totalN, (stratum) => {
    const sample = resolvedByStratum.get(stratum) || [];
    return { n: sample.length, t: sample.filter((r) => r.label === 'T').length };
  });

  // Explicit full-population ambiguity bounds (no silent extrapolation of AMBIGUOUS).
  const ambAsNonT = computeStratifiedRate(popMap, totalN, (stratum) => {
    const sample = allByStratum.get(stratum) || [];
    return { n: sample.length, t: sample.filter((r) => r.label === 'T').length };
  });
  const ambAsT = computeStratifiedRate(popMap, totalN, (stratum) => {
    const sample = allByStratum.get(stratum) || [];
    return { n: sample.length, t: sample.filter((r) => r.label === 'T' || r.label === 'AMBIGUOUS').length };
  });

  let auditedNonAmbiguousN = 0;
  const byStratum: HorvitzThompsonResult['byStratum'] = [];
  for (const [stratum, N_h] of popMap.entries()) {
    const allSample = allByStratum.get(stratum) || [];
    const sample = resolvedByStratum.get(stratum) || [];
    const n_h = sample.length;
    const W_h = N_h / totalN;
    const tCount = sample.filter((r) => r.label === 'T').length;
    const ambCount = allSample.length - n_h;
    auditedNonAmbiguousN += n_h;
    byStratum.push({
      stratum,
      populationN: N_h,
      weight: W_h,
      sampleTotalN: allSample.length,
      sampleN: n_h,
      sampleAmbiguous: ambCount,
      sampleT: tCount,
      pT: tCount / n_h,
    });
  }

  // Optional stratified TPR / FPR / Bayes precision projection ONLY when every
  // populated stratum has scored non-ambiguous rows and both classes exist.
  const scoredByStratum = new Map<string, AuditedPrevalenceRow[]>();
  let totalScored = 0;
  for (const [stratum] of popMap.entries()) {
    const sample = (resolvedByStratum.get(stratum) || []).filter(
      (r) => typeof r.v13Score === 'number' && Number.isFinite(r.v13Score),
    );
    scoredByStratum.set(stratum, sample);
    totalScored += sample.length;
  }

  let projectedPrecisionAtThreshold: HorvitzThompsonResult['projectedPrecisionAtThreshold'];
  let projectionUnavailableReason: string | undefined;
  const missingScoredStrata = [...popMap.keys()].filter((s) => (scoredByStratum.get(s) || []).length === 0);
  if (totalScored < 20) {
    projectionUnavailableReason = totalScored > 0
      ? `INSUFFICIENT_SCORED_ROWS (${totalScored} < 20)`
      : undefined;
  } else if (missingScoredStrata.length > 0) {
    projectionUnavailableReason = `MISSING_SCORED_STRATA: ${missingScoredStrata.join(', ')}`;
  } else {
    let posWeightCheck = 0;
    let negWeightCheck = 0;
    for (const [stratum, N_h] of popMap.entries()) {
      const sample = scoredByStratum.get(stratum) || [];
      const unitW = N_h / sample.length;
      for (const r of sample) {
        if (r.label === 'T') posWeightCheck += unitW;
        else negWeightCheck += unitW;
      }
    }
    if (posWeightCheck <= 0 || negWeightCheck <= 0) {
      projectionUnavailableReason = 'MISSING_CLASS_DENOMINATOR';
    } else {
      projectedPrecisionAtThreshold = thresholds.map((threshold) => {
        let tpWeight = 0;
        let fpWeight = 0;
        let posWeight = 0;
        let negWeight = 0;
        for (const [stratum, N_h] of popMap.entries()) {
          const sample = scoredByStratum.get(stratum) || [];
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
        const tprHat = tpWeight / posWeight;
        const fprHat = fpWeight / negWeight;
        const num = ambExcluded.piHat * tprHat;
        const den = num + (1 - ambExcluded.piHat) * fprHat;
        const projectedPrecision = den > 0 ? num / den : 0;
        const autoTRateHat = (tpWeight + fpWeight) / (posWeight + negWeight);
        return { threshold, tprHat, fprHat, projectedPrecision, autoTRateHat };
      });
    }
  }

  return {
    totalPopulationN: totalN,
    auditedNonAmbiguousN,
    excludedAmbiguousN,
    piHat: ambExcluded.piHat,
    se: ambExcluded.se,
    ci95: ambExcluded.ci95,
    bounds: { ambAsNonT, ambAsT },
    byStratum,
    projectedPrecisionAtThreshold,
    ...(projectionUnavailableReason ? { projectionUnavailableReason } : {}),
  };
}

function getArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

export function parseOfflineAuditJsonl(contents: string): {
  strataTotals: StratifiedStratumTotal[];
  rows: AuditedPrevalenceRow[];
} {
  const lines = contents.split(/\r?\n/).filter((l) => l.trim());
  const strataMap = new Map<string, number>();
  const rows: AuditedPrevalenceRow[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const obj = JSON.parse(lines[i]);
    if (obj.kind === 'stratum_total') {
      strataMap.set(String(obj.stratum), Number(obj.populationN));
      continue;
    }
    if (obj.channelId && obj.stratum) {
      assertValidAuditLabel(obj.label, `line ${i + 1} (${obj.channelId})`);
      rows.push({
        channelId: String(obj.channelId),
        stratum: String(obj.stratum),
        label: obj.label,
        v13Score: typeof obj.v13Score === 'number' && Number.isFinite(obj.v13Score) ? obj.v13Score : null,
      });
    }
  }
  const strataTotals = Array.from(strataMap.entries()).map(([stratum, populationN]) => ({ stratum, populationN }));
  return { strataTotals, rows };
}

async function runOffline(path: string): Promise<void> {
  const { strataTotals, rows } = parseOfflineAuditJsonl(readFileSync(path, 'utf8'));
  const res = estimateStratifiedPrevalence(strataTotals, rows);
  console.log(JSON.stringify(res, null, 2));
}

// Unified admission ledger covering ALL admission paths:
//   - Local CLASSIFIER_V13 (V13_AUTO_T) & DETERMINISTIC fast-passes
//   - Qwen, GLM, Gemini Decision 2, Glyph, legacy semantic decisions
//   - Undecided candidate holds (PENDING/WAITING_EVIDENCE/PROVIDER_DEFERRED/EXPIRED_MISSING_EVIDENCE)
export const LATEST_ADMISSION_CTE = `
  WITH ledger AS (
    SELECT
      d.id AS record_id,
      d.channel_id,
      COALESCE(d.decision, 'UNKNOWN') AS decision,
      CASE
        WHEN d.decision_key LIKE '%:HUMAN:%' THEN 'HUMAN'
        WHEN d.decision_key LIKE '%:DETERMINISTIC_AMBIGUOUS:%'
          OR d.semantic_output->>'model' = 'deterministic-first-v1' THEN 'DETERMINISTIC'
        WHEN LOWER(COALESCE(d.semantic_output->>'provider', '')) = 'gemini_decision2' THEN 'GEMINI_DECISION_2'
        WHEN LOWER(COALESCE(d.semantic_output->>'provider', '')) = 'glyph_cluster' THEN 'GLYPH_CLUSTER'
        WHEN LOWER(COALESCE(d.semantic_output->>'provider', '')) = 'glm_cascade' THEN 'GLM'
        WHEN COALESCE(d.semantic_output->>'model', '') LIKE 'classifier-v13%' THEN 'CLASSIFIER_V13'
        WHEN COALESCE(d.semantic_output->>'model', '') = 'classifier-v12' THEN 'CLASSIFIER_V12'
        WHEN LOWER(COALESCE(d.semantic_output->>'model', '')) LIKE 'qwen%' THEN 'QWEN'
        ELSE 'SEMANTIC'
      END AS decision_source,
      d.semantic_output->>'model' AS model,
      NULLIF(d.semantic_output->>'tradingFocus', '')::numeric / 100.0 AS probability,
      d.created_at,
      c.evidence_snapshot
    FROM semantic_admission_decisions d
    LEFT JOIN semantic_admission_candidates c ON c.id = d.candidate_id
    WHERE d.created_at >= NOW() - ($1::int || ' days')::interval
    UNION ALL
    SELECT
      c.id AS record_id,
      c.channel_id,
      'HOLD_' || COALESCE(c.status, 'UNKNOWN') AS decision,
      'HOLD' AS decision_source,
      c.semantic_model AS model,
      NULL::numeric AS probability,
      c.created_at,
      c.evidence_snapshot
    FROM semantic_admission_candidates c
    WHERE c.created_at >= NOW() - ($1::int || ' days')::interval
      AND c.status IN ('PENDING', 'WAITING_EVIDENCE', 'PROVIDER_DEFERRED', 'EXPIRED_MISSING_EVIDENCE', 'NEEDS_REVIEW')
      AND NOT EXISTS (
        SELECT 1 FROM semantic_admission_decisions d2
        WHERE d2.candidate_id = c.id
      )
  ),
  latest AS (
    SELECT DISTINCT ON (channel_id)
      record_id,
      channel_id,
      decision,
      decision_source,
      model,
      probability,
      created_at,
      evidence_snapshot
    FROM ledger
    ORDER BY channel_id, created_at DESC, record_id DESC
  )
`;

export function hasUsableSampleEvidence(row: {
  channelName?: string;
  description?: string;
  videos?: Array<{ title?: string; description?: string }>;
  links?: string[];
}): boolean {
  if (String(row.channelName || '').trim()) return true;
  if (String(row.description || '').trim()) return true;
  if ((row.links || []).some((l) => String(l || '').trim())) return true;
  return (row.videos || []).some((v) => String(v?.title || '').trim() || String(v?.description || '').trim());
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
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '15000'");
    const totalsRes = await client.query(
      `${LATEST_ADMISSION_CTE}
       SELECT decision AS stratum, COUNT(*)::text AS cnt
         FROM latest
        GROUP BY 1
        ORDER BY 1`,
      [days],
    );
    const strataTotals = (totalsRes.rows as Array<{ stratum: string; cnt: string }>).map((r) => ({
      stratum: r.stratum,
      populationN: Number(r.cnt),
    }));
    const popN = strataTotals.reduce((s, r) => s + r.populationN, 0);
    if (!popN) {
      throw new Error(`No rows found in semantic_admission_decisions/candidates over the last ${days} days.`);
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
    const sampledRows: Array<{
      kind: 'sample_row';
      channelId: string;
      channelName: string;
      stratum: string;
      decisionSource: string | null;
      upstreamModel: string | null;
      upstreamProbability: number | null;
      evaluatedAt: string;
      description: string;
      bioExcerpt: string;
      videos: Array<{ title?: string; description?: string }>;
      links: string[];
      v13Score: number | null;
      label: AuditLabel | null;
    }> = [];
    for (const s of strataTotals) {
      lines.push(JSON.stringify({ kind: 'stratum_total', stratum: s.stratum, populationN: s.populationN }));
      const take = customAlloc.has(s.stratum)
        ? Math.min(s.populationN, customAlloc.get(s.stratum) as number)
        : Math.max(Math.min(20, s.populationN), Math.round((s.populationN / popN) * totalSample));
      const samp = await client.query(
        `${LATEST_ADMISSION_CTE}
         SELECT channel_id, decision, decision_source, model, probability, created_at,
                evidence_snapshot->>'channelName' AS channel_name,
                COALESCE(evidence_snapshot->>'description', '') AS description,
                LEFT(COALESCE(evidence_snapshot->>'description', ''), 600) AS bio_excerpt,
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
        description: string | null;
        bio_excerpt: string | null;
        videos_json: unknown;
        links_json: unknown;
      }>) {
        sampledRows.push({
          kind: 'sample_row',
          channelId: row.channel_id,
          channelName: row.channel_name || '',
          stratum: row.decision,
          decisionSource: row.decision_source || null,
          upstreamModel: row.model || null,
          upstreamProbability: row.probability === null ? null : Number(row.probability),
          evaluatedAt: row.created_at,
          description: row.description || '',
          bioExcerpt: row.bio_excerpt || '',
          videos: Array.isArray(row.videos_json) ? row.videos_json : [],
          links: Array.isArray(row.links_json) ? row.links_json : [],
          v13Score: null,
          label: null, // Fill in during human audit: 'T' | 'A' | 'N' | 'AMBIGUOUS'
        });
      }
    }
    await client.query('ROLLBACK');

    // Score every sampled row with usable evidence across ALL strata
    // (ADMIT/REJECT/UNCERTAIN/HOLD) locally with v13 outside the DB transaction
    // so TPR/FPR/precision projections are unbiased; empty rows keep v13Score=null.
    const skipScoring = process.argv.includes('--no-score-v13');
    if (!skipScoring && sampledRows.length > 0) {
      const { hasLocalClassifierV13Model, scoreClassifierV13Snapshot } = await import('../server/classifierV13/scorer');
      if (hasLocalClassifierV13Model()) {
        for (const r of sampledRows) {
          if (!hasUsableSampleEvidence(r)) continue;
          const scored = await scoreClassifierV13Snapshot(
            {
              channelName: r.channelName,
              description: r.description,
              titles: r.videos.map((v) => String(v?.title || '')),
              descriptions: r.videos.map((v) => String(v?.description || '')),
              playlists: [],
              languages: [],
            },
            r.links,
          );
          r.v13Score = Number(scored.pT);
        }
      } else {
        console.warn('[sampleLivePrevalence] model.int8.onnx not present locally; v13Score left null (fetch model or score offline before threshold projection).');
      }
    }
    for (const r of sampledRows) lines.push(JSON.stringify(r));
    const output = lines.join('\n') + '\n';
    if (outPath) {
      writeFileSync(outPath, output, 'utf8');
      console.log(`Wrote ${lines.length} lines to ${outPath} (read-only repeatable-read snapshot; fill in "label" and run --offline).`);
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
