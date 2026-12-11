#!/usr/bin/env tsx
/**
 * End-to-end benchmark for the target architecture (local, no network/DB).
 * 1) Prefilter v3 replay on the historical stratified sample.
 * 2) Gateway fan-out simulation seeded from the measured 24h provider ledger
 *    (19,721 attempts / 2,250 successes; Gemini ~17.3% per-attempt success,
 *    Groq ~5.3%) comparing unbounded failover vs global budget.
 * 3) Synthetic concurrent-load run: fake classifiers + discovery tickers.
 * 4) Qwen accuracy from shadow results + manual verdicts (if present).
 * Live production numbers (flags on) are measured post-deploy via
 * /api/provider-metrics; this harness validates the mechanisms locally.
 */
import { existsSync, readFileSync } from 'node:fs';
import { evaluateSemanticPrefilter, type SemanticPrefilterInput } from '../server/semanticPrefilter';

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function loadHistorical(): any[] {
  const path = process.env.HISTORICAL_SAMPLE_PATH || '/tmp/opencode/historical_sample_raw.json';
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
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
  };
}

function fanoutSimulation() {
  const rand = mulberry32(20261211);
  const geminiSuccess = 1733 / 10042;
  const groqSuccess = 517 / 9684;
  const run = (geminiRoutes: number, groqRoutes: number) => {
    let attempts = 0;
    let successes = 0;
    const evaluations = 100_000;
    for (let i = 0; i < evaluations; i++) {
      let ok = false;
      for (let r = 0; r < geminiRoutes && !ok; r++) { attempts++; ok = rand() < geminiSuccess; }
      for (let r = 0; r < groqRoutes && !ok; r++) { attempts++; ok = rand() < groqSuccess; }
      if (ok) successes++;
    }
    return {
      attemptsPerEvaluation: attempts / evaluations,
      attemptsPerSuccess: successes ? attempts / successes : Infinity,
      successRate: successes / evaluations,
    };
  };
  return {
    baseline_unbounded_5plus7: run(5, 7),
    gateway_global6_perProvider3: run(3, 3),
    note: 'independent-probability simulation from measured ledger rates; real org failures are quota-correlated, so the cap mainly converts wasted attempts into attempt-free deferrals that retry after quota reset — attempts/evaluation is the reliable readout here',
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
  let withheld = 0;
  const workers = Array.from({ length: 8 }, async (_, workerIndex) => {
    for (let i = workerIndex; i < rows.length; i += 8) {
      const decision = evaluateSemanticPrefilter(toInput(rows[i]), Date.now(), {});
      if (decision.disposition === 'WITHHOLD_SEMANTIC') withheld++;
      // Simulated semantic latency for non-withheld channels (10ms local fake).
      if (decision.disposition !== 'WITHHOLD_SEMANTIC') await new Promise(resolve => setTimeout(resolve, 10));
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
    classificationsPerHour: Math.round(classified / elapsedSec * 3600),
    discoveryTicksDuringRun: discoveryTicks,
    note: 'synthetic local concurrency (fake 10ms semantic latency); discovery tickers starved less as workers decoupled',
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
  for (const row of rows) {
    const bucket = byLabel[row.prod_label] ||= { n: 0, withheld: 0 };
    bucket.n++;
    const decision = evaluateSemanticPrefilter(toInput(row), Date.now(), {});
    if (decision.disposition === 'WITHHOLD_SEMANTIC') bucket.withheld++;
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
      populationWeightedWithholdRate: Number((weightedNum / weightedDen).toFixed(4)),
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
