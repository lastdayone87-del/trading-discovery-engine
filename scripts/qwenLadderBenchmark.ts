#!/usr/bin/env tsx
/**
 * Ladder vs full-evidence Qwen benchmark (same channels, same criteria).
 * Usage: QWEN_SIDECAR_URL=http://127.0.0.1:8099/v1/chat/completions \
 *        tsx scripts/qwenLadderBenchmark.ts --sample historical.json --limit 24
 * Measures per-arm: input/output tokens, latency (mean/median/p95), tier
 * reached, accuracy vs production labels (proxy), escalations to cloud.
 */
import { existsSync, readFileSync } from 'node:fs';
import { classifyWithQwenSidecar } from '../server/qwenLane/client';
import {
  assessQwenSufficiency,
  buildL0UserText,
  buildL1UserText,
  buildLadderSystemPrompt,
  buildQwenSystemPrompt,
  buildQwenUserText,
  languageGroupOf,
  parseLadderOutput,
  planLadderBio,
  type QwenEvidenceSnapshot,
} from '../server/qwenLane/policy';
import { buildL2aUserText, buildL2bUserText, selectMinimalEvidence } from '../server/qwenLane/ladderEvidence';

function argvValue(flag: string): string | undefined {
  const eq = process.argv.find(arg => arg.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
const sampleArgValue = argvValue('--sample');
const limitArgValue = argvValue('--limit');
const sampleArg = sampleArgValue ? `--sample=${sampleArgValue}` : undefined;
const limit = Math.min(120, Math.max(1, Number(limitArgValue || process.env.QWEN_LADDER_BENCH_LIMIT || '24') || 24));
const candidates = [
  sampleArg?.slice('--sample='.length),
  process.env.HISTORICAL_SAMPLE_PATH,
  'historical_sample.json',
  'scripts/fixtures/historical_sample.json',
  '/tmp/opencode/historical_sample_raw.json',
].filter((v): v is string => Boolean(v));

function loadRows(): any[] {
  const explicit = sampleArg?.slice('--sample='.length);
  if (explicit && !existsSync(explicit)) throw new Error(`Explicit --sample path does not exist: ${explicit}`);
  const path = candidates.find(candidate => existsSync(candidate));
  if (!path) throw new Error(`No historical sample found (tried ${candidates.join(', ')})`);
  const raw = readFileSync(path, 'utf8');
  let rows: any[];
  try { rows = JSON.parse(raw); } catch {
    const line = raw.split('\n').find(entry => entry.trim().startsWith('['));
    if (!line) throw new Error(`Sample is not a JSON array: ${path}`);
    rows = JSON.parse(line);
  }
  // Deterministic balanced pick across production labels.
  const byLabel = new Map<string, any[]>();
  for (const row of rows) {
    const bucket = byLabel.get(row.prod_label) || [];
    bucket.push(row);
    byLabel.set(row.prod_label, bucket);
  }
  const picked: any[] = [];
  const buckets = [...byLabel.values()];
  let exhausted = false;
  while (!exhausted && picked.length < limit) {
    exhausted = true;
    for (const bucket of buckets) {
      const row = bucket.shift();
      if (row) { exhausted = false; picked.push(row); if (picked.length >= limit) break; }
    }
  }
  return picked;
}

function snapshotOf(row: any): QwenEvidenceSnapshot {
  return {
    channelName: row.channel_name,
    description: row.about || '',
    titles: (row.titles || []).slice(0, 12),
    descriptions: (row.descriptions || []).slice(0, 6),
    playlists: row.playlists || [],
    languages: row.languages || [],
  };
}

interface ArmResult {
  channelId: string;
  prodLabel: string;
  status: string | null;
  tierReached: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  escalated: boolean;
}

async function runFull(snapshot: QwenEvidenceSnapshot, prodLabel: string, channelId: string): Promise<ArmResult> {
  const result = await classifyWithQwenSidecar(buildQwenSystemPrompt(), buildQwenUserText(snapshot), { maxTokens: 320 });
  return {
    channelId, prodLabel,
    status: result.parsed?.status || null,
    tierReached: 'L2-full',
    promptTokens: result.promptTokens || 0,
    completionTokens: result.completionTokens || 0,
    latencyMs: result.latencyMs,
    escalated: !result.parsed || result.parsed.status === 'UNCERTAIN',
  };
}

async function runLadder(snapshot: QwenEvidenceSnapshot, prodLabel: string, channelId: string): Promise<ArmResult> {
  let promptTokens = 0;
  let completionTokens = 0;
  let latencyMs = 0;
  let status: string | null = null;
  let tierReached = 'L0';
  const bioOnly: QwenEvidenceSnapshot = { ...snapshot, titles: [], descriptions: [], playlists: [] };
  const plan = planLadderBio(bioOnly);
  if (plan.usable) {
    const result = await classifyWithQwenSidecar(buildLadderSystemPrompt(), buildL0UserText(bioOnly), { maxTokens: 48 });
    promptTokens += result.promptTokens || 0; completionTokens += result.completionTokens || 0; latencyMs += result.latencyMs;
    const parsed = parseLadderOutput(result.raw);
    if (parsed?.verdict === 'TC') return { channelId, prodLabel, status: 'TRADING_CONFIRMED', tierReached, promptTokens, completionTokens, latencyMs, escalated: false };
    if (parsed?.verdict === 'NT') {
      // Bio-only NT is never direct: fall through to L1 evidence, then cloud if unresolved.
    }
  }
  tierReached = 'L1';
  const l1Snapshot: QwenEvidenceSnapshot = { ...snapshot, titles: snapshot.titles.slice(0, 6), descriptions: [], playlists: [] };
  {
    const result = await classifyWithQwenSidecar(buildLadderSystemPrompt(), buildL1UserText(l1Snapshot), { maxTokens: 64 });
    promptTokens += result.promptTokens || 0; completionTokens += result.completionTokens || 0; latencyMs += result.latencyMs;
    const parsed = parseLadderOutput(result.raw);
    if (parsed?.verdict === 'TC') return { channelId, prodLabel, status: 'TRADING_CONFIRMED', tierReached, promptTokens, completionTokens, latencyMs, escalated: false };
    status = parsed?.verdict === 'NT' ? 'NON_TRADING' : null;
  }
  tierReached = 'L2';
  const pick = selectMinimalEvidence(snapshot);
  {
    const result = await classifyWithQwenSidecar(buildLadderSystemPrompt(), buildL2aUserText(snapshot, pick), { maxTokens: 64 });
    promptTokens += result.promptTokens || 0; completionTokens += result.completionTokens || 0; latencyMs += result.latencyMs;
    const parsed = parseLadderOutput(result.raw);
    if (parsed?.verdict === 'TC') return { channelId, prodLabel, status: 'TRADING_CONFIRMED', tierReached: 'L2a', promptTokens, completionTokens, latencyMs, escalated: false };
    if (parsed?.verdict === 'NT') status = 'NON_TRADING';
  }
  if (pick.playlistIndex >= 0) {
    tierReached = 'L2b';
    const result = await classifyWithQwenSidecar(buildLadderSystemPrompt(), buildL2bUserText(snapshot, pick), { maxTokens: 64 });
    promptTokens += result.promptTokens || 0; completionTokens += result.completionTokens || 0; latencyMs += result.latencyMs;
    const parsed = parseLadderOutput(result.raw);
    if (parsed?.verdict === 'TC') return { channelId, prodLabel, status: 'TRADING_CONFIRMED', tierReached, promptTokens, completionTokens, latencyMs, escalated: false };
    if (parsed?.verdict === 'NT') status = 'NON_TRADING';
  }
  return { channelId, prodLabel, status: status ?? 'UNCERTAIN', tierReached, promptTokens, completionTokens, latencyMs, escalated: true };
}

function summarize(label: string, results: ArmResult[]) {
  const lat = results.map(r => r.latencyMs / 1000).sort((a, b) => a - b);
  const median = lat[Math.floor(lat.length / 2)] || 0;
  const p95 = lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))] || 0;
  const withStatus = results.filter(r => r.status);
  const exact = withStatus.filter(r => r.status === r.prodLabel).length;
  const totalSec = results.reduce((sum, r) => sum + r.latencyMs, 0) / 1000;
  return {
    arm: label,
    n: results.length,
    promptTokensMean: Math.round(results.reduce((s, r) => s + r.promptTokens, 0) / Math.max(1, results.length)),
    completionTokensMean: Math.round(results.reduce((s, r) => s + r.completionTokens, 0) / Math.max(1, results.length)),
    latencyMeanS: Number((totalSec / Math.max(1, results.length)).toFixed(1)),
    latencyMedianS: Number(median.toFixed(1)),
    latencyP95S: Number(p95.toFixed(1)),
    classificationsPerHour: totalSec > 0 ? Math.round(results.length / totalSec * 3600) : 0,
    exactVsProdLabel: withStatus.length ? `${exact}/${withStatus.length}` : '0/0',
    wouldEscalateToCloud: results.filter(r => r.escalated).length,
    tierDistribution: results.reduce<Record<string, number>>((acc, r) => { acc[r.tierReached] = (acc[r.tierReached] || 0) + 1; return acc; }, {}),
  };
}

async function main() {
  const rows = loadRows();
  const full: ArmResult[] = [];
  const ladder: ArmResult[] = [];
  for (const row of rows) {
    const snapshot = snapshotOf(row);
    full.push(await runFull(snapshot, row.prod_label, row.channel_id).catch(() => ({
      channelId: row.channel_id, prodLabel: row.prod_label, status: null, tierReached: 'L2-full',
      promptTokens: 0, completionTokens: 0, latencyMs: 0, escalated: true,
    })));
    ladder.push(await runLadder(snapshot, row.prod_label, row.channel_id).catch(() => ({
      channelId: row.channel_id, prodLabel: row.prod_label, status: null, tierReached: 'ERROR',
      promptTokens: 0, completionTokens: 0, latencyMs: 0, escalated: true,
    })));
    console.log(`${row.channel_id} prod=${row.prod_label} full=${full[full.length - 1].status} ladder=${ladder[ladder.length - 1].status}@${ladder[ladder.length - 1].tierReached}`);
  }
  console.log(JSON.stringify({
    sample: rows.length,
    note: 'accuracy vs production labels is a proxy (UNCERTAIN/NEEDS_REVIEW are not ground truth); identical channels/criteria across arms',
    full: summarize('full-evidence', full),
    ladder: summarize('L0-L2-ladder', ladder),
  }, null, 2));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
