#!/usr/bin/env tsx
/**
 * End-to-end benchmark for the target architecture (local, no network/DB).
 * 1) Prefilter v3 replay on the historical stratified sample.
 * 2) Gateway fan-out simulations: (a) independent per-attempt model at the
 *    measured ledger rates (Gemini 1733/10042, Groq 517/9684); (b) correlated
 *    per-org quota-window model with ASSUMED conditional success (0.7/0.5
 *    while quota remains) and assumed quotas (300/120 per org per window) —
 *    labeled assumption-driven, not ledger-derived.
 * 3) Synthetic concurrent-load run: fake classifiers + discovery tickers.
 * 4) Qwen accuracy from shadow results + manual verdicts (if present).
 * Live production numbers (flags on) are measured post-deploy via
 * /api/provider-metrics; this harness validates the mechanisms locally.
 */
import { existsSync, readFileSync } from 'node:fs';
import { evaluateSemanticPrefilter, type SemanticPrefilterInput } from '../server/semanticPrefilter';
import { semanticGlobalAttemptBudget, semanticRouteAttemptBudget } from '../server/evidenceEngine/providers/GeminiSemanticProvider';

const BENCH_NOW_MS = Date.parse('2026-12-11T00:00:00Z');

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function loadHistorical(): any[] {
  const sampleArg = process.argv.find(arg => arg.startsWith('--sample='));
  const candidates = [
    sampleArg?.slice('--sample='.length),
    process.env.HISTORICAL_SAMPLE_PATH,
    'historical_sample.json',
    'scripts/fixtures/historical_sample.json',
    '/tmp/opencode/historical_sample_raw.json',
  ].filter((value): value is string => Boolean(value));
  const explicit = sampleArg?.slice('--sample='.length);
  if (explicit && !existsSync(explicit)) {
    throw new Error(`Explicit --sample path does not exist: ${explicit}`);
  }
  const path = candidates.find(candidate => existsSync(candidate));
  if (!path) return [];
  const raw = readFileSync(path, 'utf8');
  try { return JSON.parse(raw); } catch { /* fall through to first-line form */ }
  const line = raw.split('\n').find(entry => entry.trim().startsWith('['));
  return line ? JSON.parse(line) : [];
}

function toInput(row: any): SemanticPrefilterInput {
  return {
    channelName: row.channel_name,
    description: row.about || '',
    videoTitles: row.titles || [],
    videoDescriptions: row.descriptions || [],
    playlistNames: row.playlists || [],
    detectedLanguages: row.languages || [],
    subscriberCount: row.subscribers ?? undefined,
    videoCount: (row.titles || []).length,
    latestUploadAt: row.latest_upload_at || undefined,
    uploadsLast365Days: row.uploads_last_365_days ?? undefined,
  };
}

function fanoutSimulation() {
  const rand = mulberry32(20261211);
  // Correlated quota model: each org has a per-window attempt quota; attempts
  // against an exhausted org fail deterministically until the window resets.
  // (Independent coin flips would overstate success under correlated outages.)
  const runCorrelated = (label: string) => {
    // Production-faithful: one shared global counter consumed sequentially —
    // Gemini routes first (per-provider sub-cap), then Groq with what remains.
    const globalCap = label === 'baseline' ? 12 : semanticGlobalAttemptBudget(process.env);
    const perProviderCap = label === 'baseline' ? 99 : semanticRouteAttemptBudget(process.env);
    const evaluations = 20_000;
    const windowEvaluations = 2_000;
    const geminiQuotaPerOrg = 300;
    const groqQuotaPerOrg = 120;
    let attempts = 0;
    let successes = 0;
    let geminiLeft = new Array(5).fill(geminiQuotaPerOrg);
    let groqLeft = new Array(7).fill(groqQuotaPerOrg);
    for (let i = 0; i < evaluations; i++) {
      if (i > 0 && i % windowEvaluations === 0) {
        geminiLeft = new Array(5).fill(geminiQuotaPerOrg);
        groqLeft = new Array(7).fill(groqQuotaPerOrg);
      }
      let ok = false;
      let spent = 0; let geminiSpent = 0; let groqSpent = 0;
      for (let r = 0; r < 5 && !ok && geminiSpent < perProviderCap && spent < globalCap; r++) {
        attempts++; spent++; geminiSpent++;
        if (geminiLeft[r] > 0) { geminiLeft[r]--; ok = rand() < 0.7; }
      }
      for (let r = 0; r < 7 && !ok && groqSpent < perProviderCap && spent < globalCap; r++) {
        attempts++; spent++; groqSpent++;
        if (groqLeft[r] > 0) { groqLeft[r]--; ok = rand() < 0.5; }
      }
      if (ok) successes++;
    }
    return {
      attemptsPerEvaluation: Number((attempts / evaluations).toFixed(3)),
      attemptsPerSuccess: successes ? Number((attempts / successes).toFixed(3)) : null,
      successRate: Number((successes / evaluations).toFixed(3)),
    };
  };
  const runIndependentMeasured = (globalCap: number, perProviderCap: number) => {
    const evaluations = 50_000;
    let attempts = 0; let successes = 0;
    for (let i = 0; i < evaluations; i++) {
      let ok = false; let spent = 0; let geminiSpent = 0; let groqSpent = 0;
      for (let r = 0; r < 5 && !ok && geminiSpent < perProviderCap && spent < globalCap; r++) { attempts++; spent++; geminiSpent++; ok = rand() < 1733 / 10042; }
      for (let r = 0; r < 7 && !ok && groqSpent < perProviderCap && spent < globalCap; r++) { attempts++; spent++; groqSpent++; ok = rand() < 517 / 9684; }
      if (ok) successes++;
    }
    return {
      attemptsPerEvaluation: Number((attempts / evaluations).toFixed(3)),
      attemptsPerSuccess: successes ? Number((attempts / successes).toFixed(3)) : null,
      successRate: Number((successes / evaluations).toFixed(3)),
    };
  };
  return {
    independent_measured_rates_baseline: runIndependentMeasured(12, 99),
    independent_measured_rates_gateway: runIndependentMeasured(semanticGlobalAttemptBudget(process.env), semanticRouteAttemptBudget(process.env)),
    correlated_baseline_unbounded: runCorrelated('baseline'),
    correlated_gateway_global_cap: runCorrelated('gateway'),
    resolvedCaps: { global: semanticGlobalAttemptBudget(process.env), perProvider: semanticRouteAttemptBudget(process.env) },
    note: 'correlated per-org quota windows; cap converts wasted attempts into attempt-free deferrals that retry after reset (success within a window understates steady-state success)',
  };
}

async function concurrentSimulation() {
  const rows = loadHistorical().slice(0, 2000);
  let discoveryTicks = 0;
  let stopDiscovery = false;
  const discoveryLoop = async () => {
    while (!stopDiscovery) {
      discoveryTicks++;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  const loops = [discoveryLoop(), discoveryLoop(), discoveryLoop(), discoveryLoop()];
  const started = Date.now();
  let classified = 0;
  let semanticClassified = 0;
  let withheld = 0;
  const workers = Array.from({ length: 8 }, async (_, workerIndex) => {
    for (let i = workerIndex; i < rows.length; i += 8) {
      const decision = evaluateSemanticPrefilter(toInput(rows[i]), BENCH_NOW_MS, {});
      if (decision.disposition === 'WITHHOLD_SEMANTIC') withheld++;
      // Simulated semantic latency for non-withheld channels (10ms local fake).
      if (decision.disposition !== 'WITHHOLD_SEMANTIC') { semanticClassified++; await new Promise(resolve => setTimeout(resolve, 10)); }
      classified++;
    }
  });
  await Promise.all(workers);
  stopDiscovery = true;
  await Promise.all(loops);
  const elapsedSec = (Date.now() - started) / 1000;
  return {
    channels: rows.length,
    classified,
    withheld,
    elapsedSec: Number(elapsedSec.toFixed(2)),
    processedPerHour: Math.round(classified / elapsedSec * 3600),
    semanticClassifiedPerHour: Math.round(semanticClassified / elapsedSec * 3600),
    discoveryTicksDuringRun: discoveryTicks,
    note: 'synthetic local concurrency (fake 10ms semantic latency); discovery tick rate reported raw with no baseline comparison claimed',
  };
}

function qwenAccuracy() {
  const resultsPath = '/tmp/opencode/shadow_results4.jsonl';
  const verdictsPath = '/tmp/opencode/manual_verdicts.json';
  if (!existsSync(resultsPath) || !existsSync(verdictsPath)) return { available: false };
  const verdicts = new Map<string, string>();
  for (const entry of JSON.parse(readFileSync(verdictsPath, 'utf8')) as any[]) {
    verdicts.set(entry.channel_id, entry.manual_label || entry.label || entry.verdict);
  }
  const firstShort = new Map<string, string>();
  for (const line of readFileSync(resultsPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.format === 'SHORT' && rec.status && !firstShort.has(rec.channel_id)) firstShort.set(rec.channel_id, rec.status);
    } catch { /* skip */ }
  }
  let exact = 0;
  let total = 0;
  let tcTrue = 0; let tcPred = 0; let ntTrue = 0; let ntPred = 0;
  for (const [channelId, truth] of verdicts) {
    const predicted = firstShort.get(channelId);
    if (!predicted || !truth) continue;
    total++;
    if (predicted === truth) exact++;
    if (predicted === 'TRADING_CONFIRMED') tcPred++;
    if (truth === 'TRADING_CONFIRMED' && predicted === 'TRADING_CONFIRMED') tcTrue++;
    if (predicted === 'NON_TRADING') ntPred++;
    if (truth === 'NON_TRADING' && predicted === 'NON_TRADING') ntTrue++;
  }
  return {
    available: true,
    total,
    exact,
    exactRate: total ? Number((exact / total).toFixed(3)) : null,
    tradingPrecision: tcPred ? Number((tcTrue / tcPred).toFixed(3)) : null,
    nonTradingPrecision: ntPred ? Number((ntTrue / ntPred).toFixed(3)) : null,
    note: '50-channel manual pilot; 300-channel broad run stopped at 31/300 (OOM), adjudication pending',
  };
}

async function main() {
  const rows = loadHistorical();
  const pop: Record<string, number> = { TRADING_CONFIRMED: 31890, NON_TRADING: 334, UNCERTAIN: 35717, NEEDS_REVIEW: 4214 };
  const labels = Object.keys(pop);
  const byLabel: Record<string, { n: number; withheld: number }> = {};
  const byTier: Record<string, Record<string, { n: number; withheld: number }>> = {
    TIER_A: {}, TIER_B: {}, ABSENCE_STRONG: {}, STALE_OR_LOW: {},
  };
  for (const row of rows) {
    const bucket = byLabel[row.prod_label] ||= { n: 0, withheld: 0 };
    bucket.n++;
    const decision = evaluateSemanticPrefilter(toInput(row), BENCH_NOW_MS, {});
    if (decision.disposition === 'WITHHOLD_SEMANTIC') {
      bucket.withheld++;
      const tier = decision.reasonCodes.includes('PREFILTER_TIER_A') ? 'TIER_A'
        : decision.reasonCodes.includes('PREFILTER_TIER_B') ? 'TIER_B'
        : decision.reasonCodes.includes('PREFILTER_ABSENCE_STRONG') ? 'ABSENCE_STRONG'
        : 'STALE_OR_LOW';
      const tierBucket = byTier[tier][row.prod_label] ||= { n: 0, withheld: 0 };
      tierBucket.withheld++;
    }
    for (const tier of Object.keys(byTier)) {
      const tierBucket = byTier[tier][row.prod_label] ||= { n: 0, withheld: 0 };
      tierBucket.n = byLabel[row.prod_label].n;
    }
  }
  let weightedNum = 0; let weightedDen = 0;
  for (const label of labels) {
    const bucket = byLabel[label];
    if (bucket) { weightedNum += pop[label] * (bucket.withheld / bucket.n); weightedDen += pop[label]; }
  }
  const report = {
    prefilterV3: {
      sample: rows.length,
      byLabel: Object.fromEntries(Object.entries(byLabel).map(([label, b]) => [label, {
        n: b.n, withheld: b.withheld, rate: Number((b.withheld / b.n).toFixed(4)),
      }])),
      populationWeightedWithholdRate: labels.every(label => Boolean(byLabel[label])) ? Number((weightedNum / weightedDen).toFixed(4)) : null,
      missingLabels: labels.filter(label => !byLabel[label]),
      coverageComplete: labels.every(label => Boolean(byLabel[label])),
      byTier: Object.fromEntries(Object.entries(byTier).map(([tier, labels]) => [tier,
        Object.fromEntries(Object.entries(labels).map(([label, b]) => [label, {
          withheld: b.withheld, rateOfLabel: Number((b.withheld / Math.max(1, (byLabel[label]?.n || 1))).toFixed(4)),
        }]))])),
    },
    gatewayFanoutSimulation: fanoutSimulation(),
    concurrentSimulation: await concurrentSimulation(),
    qwenPilot: qwenAccuracy(),
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
