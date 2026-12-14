import { readFileSync } from 'node:fs';
import { getDb } from '../db';
import {
  claimNextJob,
  enqueueClassificationJobAtomic,
  getJobByIdempotencyKey,
  completeJob,
  enqueueJob,
  failJob,
  heartbeatJob,
  rescheduleJob,
  type DurableJob,
} from '../dbCore';
import { buildClassificationJobPayload } from '../classificationDecoupling';
import { NARROW_FINANCE_SIGNALS, UNRELATED_DOMAIN_SIGNALS } from '../semanticPrefilter';
import type { DiscoverySource } from '../../src/types';
import type { DiscoveredChannelRaw } from '../youtube';
import { classifyWithQwenSidecar } from './client';
import {
  assessQwenSufficiency,
  buildL0UserText,
  buildL1UserText,
  buildLadderSystemPrompt,
  ladderStratumKey,
  loadQwenLadderMatrix,
  lookupLadderValidation,
  parseLadderOutput,
  planLadderBio,
  routeLadderDecision,
  QWEN_LADDER_PROMPT_VERSION,
  type LadderTier,
  buildQwenSystemPrompt,
  buildQwenUserText,
  contentTypeOf,
  languageGroupOf,
  loadQwenValidationMatrix,
  qwenCpuGate,
  qwenEvidenceChecksum,
  routeQwenDecision,
  QWEN_MODEL_VERSION_DEFAULT,
  QWEN_PROMPT_VERSION,
  type QwenEvidenceSnapshot,
  type QwenParsed,
  type QwenRouteAction,
} from './policy';
import { buildL2aUserText, buildL2bUserText, selectMinimalEvidence } from './ladderEvidence';

export const QWEN_CLASSIFY_JOB_TYPE = 'QWEN_CLASSIFY_CHANNEL';
export const QWEN_CLASSIFY_PRIORITY = 8;

export interface QwenResultRecord {
  channelId: string;
  jobId?: string;
  evidenceChecksum: string;
  modelVersion: string;
  promptVersion: string;
  status: string;
  primaryFocus?: string | null;
  financeSignals: string[];
  counterSignals: string[];
  citedRefs: number[];
  rawConfidence?: number;
  sufficiencyTier: string;
  languageGroup: string;
  contentType: string;
  stratumKey: string;
  routeAction: QwenRouteAction;
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  loadAtCall?: number;
}

export function dominantScriptLanguage(texts: string[]): string | undefined {
  const sample = texts.join(' ').slice(0, 4000);
  const ranges: Array<[string, RegExp]> = [
    ['ar', /[\u0600-\u06FF]/u], ['ru', /[\u0400-\u04FF]/u], ['zh', /[\u4E00-\u9FFF]/u],
    ['ja', /[\u3040-\u30FF]/u], ['ko', /[\uAC00-\uD7AF]/u], ['th', /[\u0E00-\u0E7F]/u],
    ['he', /[\u0590-\u05FF]/u], ['el', /[\u0370-\u03FF]/u], ['hi', /[\u0900-\u097F]/u],
  ];
  let bestCode: string | undefined;
  let bestCount = 0;
  for (const [code, pattern] of ranges) {
    const count = (sample.match(new RegExp(pattern.source, 'gu')) || []).length;
    if (count > bestCount) { bestCount = count; bestCode = code; }
  }
  const latinCount = (sample.match(/[A-Za-z]/g) || []).length;
  void latinCount;
  return bestCode;
}

export async function loadQwenEvidence(channelId: string): Promise<QwenEvidenceSnapshot | null> {
  const db = await getDb();
  const channel = await db.query(
    `SELECT channel_name, country FROM channels WHERE channel_id=$1`,
    [channelId],
  );
  if (!channel.rowCount) return null;
  const docs = await db.query(
    `SELECT document_type, normalized_text, language, source_entity_id, observed_at, id FROM (
       SELECT document_type, normalized_text, language, source_entity_id, observed_at, id,
              ROW_NUMBER() OVER (PARTITION BY document_type ORDER BY observed_at DESC NULLS LAST, id) AS rn
       FROM evidence_documents
       WHERE channel_id=$1 AND length(coalesce(normalized_text,'')) > 0
         AND document_type IN ('CHANNEL_ABOUT','VIDEO_TITLE','VIDEO_DESCRIPTION','PLAYLIST_TITLE','PLAYLIST_DESCRIPTION','PINNED_COMMENT')
     ) ranked WHERE rn <= 24 ORDER BY document_type, observed_at DESC NULLS LAST, id`,
    [channelId],
  );
  const byType = (type: string) => docs.rows.filter((row: any) => row.document_type === type);
  const titlesRows = byType('VIDEO_TITLE').slice(0, 12);
  const descriptionsByEntity = new Map<string, string>();
  for (const row of byType('VIDEO_DESCRIPTION')) {
    if (row.source_entity_id && !descriptionsByEntity.has(String(row.source_entity_id))) descriptionsByEntity.set(String(row.source_entity_id), String(row.normalized_text));
  }
  // Pair descriptions to their own video by source_entity_id; unpaired
  // descriptions append afterwards so title index i always matches
  // description index i for the same video when linkage exists.
  // If every video shares one source_entity_id (creator-level key), entity
  // pairing is meaningless: fall back to independent recency-ordered lists.
  const distinctTitleEntities = new Set(
    titlesRows.map((row: any) => row.source_entity_id ? String(row.source_entity_id) : '').filter(Boolean),
  ).size;
  const useEntityPairing = distinctTitleEntities > 1;
  const pairedDescriptions: string[] = [];
  const usedEntities = new Set<string>();
  for (const title of titlesRows) {
    const entity = title.source_entity_id ? String(title.source_entity_id) : '';
    const description = useEntityPairing && entity ? descriptionsByEntity.get(entity) : undefined;
    if (description) { pairedDescriptions.push(description); usedEntities.add(entity); }
  }
  const seenDescriptionTexts = new Set(pairedDescriptions);
  for (const row of byType('VIDEO_DESCRIPTION')) {
    const entity = row.source_entity_id ? String(row.source_entity_id) : '';
    const text = String(row.normalized_text);
    if ((!entity || !usedEntities.has(entity)) && !seenDescriptionTexts.has(text)) {
      pairedDescriptions.push(text);
      seenDescriptionTexts.add(text);
    }
    if (pairedDescriptions.length >= 12) break;
  }
  const titles = titlesRows.map((row: any) => String(row.normalized_text));
  const languages = [...new Set(docs.rows.map((row: any) => row.language).filter(Boolean))];
  if (!languages.length) {
    const inferred = dominantScriptLanguage([channel.rows[0].channel_name, ...titles]);
    if (inferred) languages.push(inferred);
  }
  return {
    channelName: channel.rows[0].channel_name,
    description: byType('CHANNEL_ABOUT')[0]?.normalized_text || '',
    titles,
    descriptions: pairedDescriptions.slice(0, 6),
    playlists: [...byType('PLAYLIST_TITLE'), ...byType('PLAYLIST_DESCRIPTION')].map((row: any) => String(row.normalized_text)),
    pinnedComment: byType('PINNED_COMMENT')[0]?.normalized_text,
    languages,
  };
}

export async function recordQwenResult(record: QwenResultRecord): Promise<string | null> {
  const db = await getDb();
  const inserted = await db.query(
    `INSERT INTO qwen_classification_results
       (channel_id, job_id, evidence_checksum, model_version, prompt_version, status,
        primary_focus, finance_signals, counter_signals, cited_refs, raw_confidence,
        sufficiency_tier, language_group, content_type, stratum_key, route_action,
        latency_ms, prompt_tokens, completion_tokens, load_at_call)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [
      record.channelId, record.jobId || null, record.evidenceChecksum, record.modelVersion,
      record.promptVersion, record.status, record.primaryFocus || null,
      JSON.stringify(record.financeSignals), JSON.stringify(record.counterSignals),
      JSON.stringify(record.citedRefs), record.rawConfidence ?? null,
      record.sufficiencyTier, record.languageGroup, record.contentType, record.stratumKey,
      record.routeAction, record.latencyMs ?? null, record.promptTokens ?? null,
      record.completionTokens ?? null, record.loadAtCall ?? null,
    ],
  );
  return inserted.rows[0]?.id || null;
}

export interface QwenDirectDecisionRow {
  status: 'TRADING_CONFIRMED' | 'NON_TRADING';
  stratumKey: string;
  modelVersion: string;
  promptVersion: string;
  parsed: QwenParsed;
}

export interface LatestQwenResultRow {
  status: string;
  stratum_key: string;
  model_version: string;
  prompt_version: string;
  evidence_checksum: string;
  route_action: string;
  primary_focus: string | null;
  finance_signals: string[];
  counter_signals: string[];
  cited_refs: number[];
  raw_confidence: number | null;
}

/** Fetch the latest Qwen result row once for candidate matching. */
export async function getLatestQwenResultRow(channelId: string): Promise<LatestQwenResultRow | null> {
  const db = await getDb();
  const res = await db.query(
    `SELECT status, stratum_key, model_version, prompt_version, evidence_checksum, route_action,
            primary_focus, finance_signals, counter_signals, cited_refs, raw_confidence
     FROM qwen_classification_results
     WHERE channel_id=$1
     ORDER BY created_at DESC LIMIT 1`,
    [channelId],
  );
  return res.rows?.[0] || null;
}

/** Match a pre-fetched latest row against per-tier lookup candidates (no extra DB hits). */
export function directDecisionFromRow(
  row: LatestQwenResultRow | null,
  candidates: DirectLookupCandidate[],
): QwenDirectDecisionRow | null {
  if (!row) return null;
  if (row.route_action !== 'DIRECT_TRADING' && row.route_action !== 'DIRECT_NON_TRADING') return null;
  for (const candidate of candidates) {
    if (!validateDirectQwenRow(row, candidate)) continue;
    return {
      status: row.status as 'TRADING_CONFIRMED' | 'NON_TRADING',
      stratumKey: row.stratum_key,
      modelVersion: row.model_version,
      promptVersion: row.prompt_version,
      parsed: {
        status: row.status as 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN',
        primaryFocus: row.primary_focus || 'OTHER',
        financeSignals: Array.isArray(row.finance_signals) ? row.finance_signals : [],
        counterSignals: Array.isArray(row.counter_signals) ? row.counter_signals : [],
        citedRefs: Array.isArray(row.cited_refs) ? row.cited_refs : [],
        ...(row.raw_confidence != null ? { confidence: Number(row.raw_confidence) } : {}),
      },
    };
  }
  return null;
}

/** Latest validated direct decision for a channel (pipeline seam, flag-gated by caller). */
export interface FindDirectQwenOptions {
  evidenceChecksum?: string;
  modelVersion?: string;
  promptVersion?: string;
  matrix?: ReturnType<typeof loadQwenValidationMatrix>;
}

export interface DirectQwenRowLike {
  status: string;
  stratum_key: string;
  model_version: string;
  prompt_version: string;
  evidence_checksum: string;
}

/** Pure staleness/version/matrix validation for a stored direct decision row. */
export function validateDirectQwenRow(row: DirectQwenRowLike, options: FindDirectQwenOptions = {}): boolean {
  const modelVersion = options.modelVersion || process.env.QWEN_MODEL_VERSION || QWEN_MODEL_VERSION_DEFAULT;
  const promptVersion = options.promptVersion || QWEN_PROMPT_VERSION;
  if (options.evidenceChecksum && row.evidence_checksum !== options.evidenceChecksum) return false;
  if (row.model_version !== modelVersion || row.prompt_version !== promptVersion) return false;
  const matrix = options.matrix ?? loadQwenValidationMatrix();
  const validation = row.stratum_key.startsWith('ladder:')
    ? lookupLadderValidation(matrix, row.stratum_key, {
      allowWildcard: row.status === 'TRADING_CONFIRMED' && row.stratum_key.startsWith('ladder:L0|'),
    })
    : matrix[row.stratum_key];
  const precision = row.status === 'TRADING_CONFIRMED' ? validation?.tcPrecision : validation?.ntPrecision;
  const sample = row.status === 'TRADING_CONFIRMED' ? validation?.tcSample : validation?.ntSample;
  return (precision ?? 0) >= 0.95 && (sample ?? 0) >= 30;
}

/**
 * Latest direct decision, revalidated against the caller's current evidence
 * checksum (REQUIRED — a decision is never applied without a checksum match),
 * model/prompt versions and the live validation matrix. Any mismatch returns
 * null so a stale or revoked-stratum verdict can never be applied.
 */
export interface DirectLookupCandidate {
  evidenceChecksum: string;
  promptVersion: string;
  matrix: ReturnType<typeof loadQwenValidationMatrix>;
}

/**
 * Per-tier canonical checksums computed from the LIVE candidate snapshot, so
 * a stored verdict only applies when the live content still matches the
 * content that tier actually classified (canonical = order/normalization
 * insensitive, but content changes alter the hash).
 */
export function buildDirectLookupCandidates(live: QwenEvidenceSnapshot): DirectLookupCandidate[] {
  const ladderMatrix = loadQwenLadderMatrix();
  const fullMatrix = loadQwenValidationMatrix();
  const l0: QwenEvidenceSnapshot = { ...live, titles: [], descriptions: [], playlists: [] };
  const l1: QwenEvidenceSnapshot = { ...live, titles: (live.titles || []).slice(0, 6), descriptions: [], playlists: [] };
  const l2: QwenEvidenceSnapshot = {
    ...live,
    titles: (live.titles || []).slice(0, 6),
    descriptions: (live.descriptions || []).slice(0, 3),
    playlists: (live.playlists || []).slice(0, 4),
  };
  const candidates: DirectLookupCandidate[] = [
    { evidenceChecksum: qwenEvidenceChecksum(l0), promptVersion: QWEN_LADDER_PROMPT_VERSION, matrix: ladderMatrix },
    { evidenceChecksum: qwenEvidenceChecksum(l1), promptVersion: QWEN_LADDER_PROMPT_VERSION, matrix: ladderMatrix },
    { evidenceChecksum: qwenEvidenceChecksum(l2), promptVersion: QWEN_LADDER_PROMPT_VERSION, matrix: ladderMatrix },
    { evidenceChecksum: qwenEvidenceChecksum(live), promptVersion: QWEN_PROMPT_VERSION, matrix: fullMatrix },
  ];
  // Ladder worker records L2a/L2b verdicts against SELECTED-single-evidence
  // snapshots (one description, optionally one playlist — see
  // processQwenLadderJob stepSnapshot). Reconstruct those exact variants so
  // validated L2a/L2b rows can match at either seam.
  const l2Evidence: QwenEvidenceSnapshot = {
    ...live,
    titles: (live.titles || []).slice(0, 6),
    descriptions: (live.descriptions || []).slice(0, 3),
    playlists: (live.playlists || []).slice(0, 4),
  };
  const pick = selectMinimalEvidence(l2Evidence);
  const selectedDescription = pick.videoIndex >= 0 ? l2Evidence.descriptions?.[pick.videoIndex] : undefined;
  const selectedPlaylist = pick.playlistIndex >= 0 ? l2Evidence.playlists?.[pick.playlistIndex] : undefined;
  candidates.push({
    evidenceChecksum: qwenEvidenceChecksum({
      ...l2Evidence,
      descriptions: selectedDescription ? [selectedDescription] : [],
      playlists: [],
    }),
    promptVersion: QWEN_LADDER_PROMPT_VERSION,
    matrix: ladderMatrix,
  });
  candidates.push({
    evidenceChecksum: qwenEvidenceChecksum({
      ...l2Evidence,
      descriptions: selectedDescription ? [selectedDescription] : [],
      playlists: selectedPlaylist ? [selectedPlaylist] : [],
    }),
    promptVersion: QWEN_LADDER_PROMPT_VERSION,
    matrix: ladderMatrix,
  });
  return candidates;
}

export async function findDirectQwenDecision(
  channelId: string,
  options: FindDirectQwenOptions = {},
): Promise<QwenDirectDecisionRow | null> {
  if (!options.evidenceChecksum) return null;
  const db = await getDb();
  const res = await db.query(
    `SELECT status, stratum_key, model_version, prompt_version, evidence_checksum, route_action,
            primary_focus, finance_signals, counter_signals, cited_refs, raw_confidence
     FROM qwen_classification_results
     WHERE channel_id=$1
     ORDER BY created_at DESC LIMIT 1`,
    [channelId],
  );
  if (!res.rowCount) return null;
  const row = res.rows[0];
  // A newer CLOUD/UNCERTAIN row supersedes any older direct verdict.
  if (row.route_action !== 'DIRECT_TRADING' && row.route_action !== 'DIRECT_NON_TRADING') return null;
  if (!validateDirectQwenRow(row, options)) return null;
  return {
    status: row.status,
    stratumKey: row.stratum_key,
    modelVersion: row.model_version,
    promptVersion: row.prompt_version,
    parsed: {
      status: row.status,
      primaryFocus: row.primary_focus || 'OTHER',
      financeSignals: Array.isArray(row.finance_signals) ? row.finance_signals : [],
      counterSignals: Array.isArray(row.counter_signals) ? row.counter_signals : [],
      citedRefs: Array.isArray(row.cited_refs) ? row.cited_refs : [],
      ...(row.raw_confidence != null ? { confidence: Number(row.raw_confidence) } : {}),
    },
  };
}

export interface QwenProcessDeps {
  loadEvidence?: typeof loadQwenEvidence;
  classify?: (evidence: QwenEvidenceSnapshot) => Promise<{ parsed: QwenParsed | null; latencyMs: number; promptTokens?: number; completionTokens?: number }>;
  record?: (record: QwenResultRecord) => Promise<unknown>;
  matrix?: ReturnType<typeof loadQwenValidationMatrix>;
  loadAtCall?: number;
}

/** L0 snapshot: channel name + bio ONLY. No video/playlist retrieval happens here. */
export async function loadQwenBioSnapshot(channelId: string): Promise<QwenEvidenceSnapshot | null> {
  const db = await getDb();
  const channel = await db.query(`SELECT channel_name FROM channels WHERE channel_id=$1`, [channelId]);
  if (!channel.rowCount) return null;
  const docs = await db.query(
    `SELECT normalized_text, language FROM evidence_documents
     WHERE channel_id=$1 AND document_type='CHANNEL_ABOUT' AND length(coalesce(normalized_text,'')) > 0
     ORDER BY observed_at DESC NULLS LAST, id LIMIT 1`,
    [channelId],
  );
  return {
    channelName: channel.rows[0].channel_name,
    description: docs.rows[0]?.normalized_text || '',
    titles: [],
    descriptions: [],
    languages: docs.rows[0]?.language ? [docs.rows[0].language] : [],
  };
}

/** L1 titles only: latest 6 VIDEO_TITLE documents, nothing else fetched. */
export async function loadQwenTitles(channelId: string): Promise<string[]> {
  const db = await getDb();
  const docs = await db.query(
    `SELECT normalized_text FROM evidence_documents
     WHERE channel_id=$1 AND document_type='VIDEO_TITLE' AND length(coalesce(normalized_text,'')) > 0
     ORDER BY observed_at DESC NULLS LAST, id LIMIT 6`,
    [channelId],
  );
  return docs.rows.map((row: any) => String(row.normalized_text));
}

export interface QwenLadderDeps {
  loadBio?: typeof loadQwenBioSnapshot;
  loadTitles?: typeof loadQwenTitles;
  loadFull?: typeof loadQwenEvidence;
  loadMinimal?: (channelId: string) => Promise<QwenEvidenceSnapshot | null>;
  classifyText?: (systemPrompt: string, userText: string, maxTokens: number) => Promise<{ raw: string; latencyMs: number; promptTokens?: number; completionTokens?: number }>;
  classifyFull?: QwenProcessDeps['classify'];
  record?: (record: QwenResultRecord) => Promise<unknown>;
  ladderMatrix?: ReturnType<typeof loadQwenLadderMatrix>;
  fullMatrix?: ReturnType<typeof loadQwenValidationMatrix>;
  loadAtCall?: number;
}

function ladderRecordBase(
  channelId: string,
  jobId: string | undefined,
  evidence: QwenEvidenceSnapshot,
  tier: LadderTier,
  deps: QwenLadderDeps,
): Omit<QwenResultRecord, 'status' | 'routeAction' | 'stratumKey' | 'financeSignals' | 'counterSignals' | 'citedRefs'> {
  const sufficiency = assessQwenSufficiency(evidence);
  return {
    channelId,
    jobId,
    evidenceChecksum: qwenEvidenceChecksum(evidence),
    modelVersion: process.env.QWEN_MODEL_VERSION || QWEN_MODEL_VERSION_DEFAULT,
    promptVersion: QWEN_LADDER_PROMPT_VERSION,
    sufficiencyTier: sufficiency.tier,
    languageGroup: languageGroupOf(evidence.languages),
    contentType: 'other',
    loadAtCall: deps.loadAtCall,
  };
}

/**
 * Evidence ladder experiment (flag QWEN_EVIDENCE_LADDER_ENABLED): L0 bio ->
 * L1 titles -> L2 full. Escalation is decided structurally BEFORE each
 * retrieval step, so decisive bios never trigger title/playlist fetches.
 * Records keep the tier in stratum_key (ladder:L0|lang|tier) and never mix
 * with the full-evidence baseline validation results.
 */
/** Bounded minimal snapshot for L2: bio + <=6 titles + <=3 descriptions + <=4 playlists. */
export async function loadQwenMinimalEvidence(channelId: string): Promise<QwenEvidenceSnapshot | null> {
  const db = await getDb();
  const channel = await db.query(`SELECT channel_name FROM channels WHERE channel_id=$1`, [channelId]);
  if (!channel.rowCount) return null;
  const docs = await db.query(
    `SELECT document_type, normalized_text, language, observed_at, id, source_entity_id FROM (
       SELECT document_type, normalized_text, language, observed_at, id, source_entity_id,
              ROW_NUMBER() OVER (PARTITION BY document_type ORDER BY observed_at DESC NULLS LAST, id) AS rn
       FROM evidence_documents
       WHERE channel_id=$1 AND length(coalesce(normalized_text,'')) > 0
         AND document_type IN ('CHANNEL_ABOUT','VIDEO_TITLE','VIDEO_DESCRIPTION','PLAYLIST_TITLE')
     ) ranked WHERE rn <= 6 ORDER BY document_type, observed_at DESC NULLS LAST, id`,
    [channelId],
  );
  const byType = (type: string) => docs.rows.filter((row: any) => row.document_type === type).map((row: any) => String(row.normalized_text));
  const titleRows = docs.rows.filter((row: any) => row.document_type === 'VIDEO_TITLE').slice(0, 6);
  const descriptionsByEntity = new Map<string, string>();
  for (const row of docs.rows.filter((row: any) => row.document_type === 'VIDEO_DESCRIPTION')) {
    const entity = row.source_entity_id ? String(row.source_entity_id) : '';
    if (entity && !descriptionsByEntity.has(entity)) descriptionsByEntity.set(entity, String(row.normalized_text));
  }
  const distinctTitleEntities = new Set(titleRows.map((row: any) => row.source_entity_id ? String(row.source_entity_id) : '').filter(Boolean)).size;
  const pairedDescriptions: string[] = [];
  if (distinctTitleEntities > 1) {
    for (const title of titleRows) {
      const description = title.source_entity_id ? descriptionsByEntity.get(String(title.source_entity_id)) : undefined;
      if (description) pairedDescriptions.push(description);
      if (pairedDescriptions.length >= 3) break;
    }
  }
  for (const text of byType('VIDEO_DESCRIPTION')) {
    if (pairedDescriptions.length >= 3) break;
    if (!pairedDescriptions.includes(text)) pairedDescriptions.push(text);
  }
  return {
    channelName: channel.rows[0].channel_name,
    description: byType('CHANNEL_ABOUT')[0] || '',
    titles: titleRows.map((row: any) => String(row.normalized_text)),
    descriptions: pairedDescriptions.slice(0, 3),
    playlists: byType('PLAYLIST_TITLE').slice(0, 4),
    languages: [...new Set(docs.rows.map((row: any) => row.language).filter(Boolean))],
  };
}

function ladderStructuralSignals(evidence: QwenEvidenceSnapshot): { hasNarrowSignal: boolean; hasUnrelatedSignal: boolean } {
  const text = [evidence.channelName, evidence.description, ...(evidence.titles || []), ...(evidence.playlists || [])].filter(Boolean).join(' ');
  return {
    hasNarrowSignal: NARROW_FINANCE_SIGNALS.some(([, pattern]) => pattern.test(text)),
    hasUnrelatedSignal: UNRELATED_DOMAIN_SIGNALS.some(([, pattern]) => pattern.test(text)),
  };
}

export async function processQwenLadderJob(
  job: Pick<DurableJob, 'id' | 'payload' | 'attempts'>,
  deps: QwenLadderDeps = {},
): Promise<{ action: QwenRouteAction; tierReached: LadderTier; stratumKey: string; reasons: string[] }> {
  const channelId = String((job.payload as any)?.channelId || '');
  if (!channelId) throw new Error('QWEN_JOB_CHANNEL_ID_REQUIRED');
  const loadBio = deps.loadBio ?? loadQwenBioSnapshot;
  const loadTitles = deps.loadTitles ?? loadQwenTitles;
  const loadFull = deps.loadFull ?? loadQwenEvidence;
  const record = deps.record ?? recordQwenResult;
  const ladderMatrix = deps.ladderMatrix ?? loadQwenLadderMatrix();
  const classifyText = deps.classifyText ?? (async (systemPrompt: string, userText: string, maxTokens: number) => {
    const result = await classifyWithQwenSidecar(systemPrompt, userText, { maxTokens });
    return { raw: result.raw, latencyMs: result.latencyMs, promptTokens: result.promptTokens, completionTokens: result.completionTokens };
  });

  const bioSnapshot = await loadBio(channelId);
  if (!bioSnapshot) {
    await record({
      channelId, jobId: job.id, evidenceChecksum: 'none',
      modelVersion: process.env.QWEN_MODEL_VERSION || QWEN_MODEL_VERSION_DEFAULT,
      promptVersion: QWEN_LADDER_PROMPT_VERSION, status: 'UNCERTAIN',
      financeSignals: [], counterSignals: [], citedRefs: [],
      sufficiencyTier: 'sparse', languageGroup: 'unknown', contentType: 'other',
      stratumKey: 'ladder:L0|unknown|sparse', routeAction: 'CLOUD', loadAtCall: deps.loadAtCall,
    });
    return { action: 'CLOUD', tierReached: 'L0', stratumKey: 'ladder:L0|unknown|sparse', reasons: ['NO_EVIDENCE'] };
  }

  const plan = planLadderBio(bioSnapshot);
  let currentSnapshot: QwenEvidenceSnapshot = bioSnapshot;
  let tierReached: LadderTier = 'L0';

  if (plan.usable) {
    const sufficiency = assessQwenSufficiency(bioSnapshot);
    const languageGroup = languageGroupOf(bioSnapshot.languages);
    const result = await classifyText(buildLadderSystemPrompt(), buildL0UserText(bioSnapshot), 48);
    const parsed = parseLadderOutput(result.raw);
    const route = routeLadderDecision({
      tier: 'L0', parsed,
      languageGroup, sufficiencyTier: sufficiency.tier, matrix: ladderMatrix,
      ...ladderStructuralSignals(bioSnapshot),
    });
    // routeLadderDecision expects QwenParsed shape; verdict mapping above keeps
    // signals/citations honest for the minimal contract (signals are the refs).
    await record({
      ...ladderRecordBase(channelId, job.id, bioSnapshot, 'L0', deps),
      status: parsed?.verdict === 'TC' ? 'TRADING_CONFIRMED' : parsed?.verdict === 'NT' ? 'NON_TRADING' : 'UNCERTAIN',
      primaryFocus: null,
      financeSignals: parsed?.verdict === 'TC' ? parsed.signals : [],
      counterSignals: parsed?.verdict === 'NT' ? parsed.signals : [],
      citedRefs: [],
      stratumKey: route.stratumKey,
      routeAction: route.action === 'ESCALATE' ? 'ESCALATE' as QwenRouteAction : route.action,
      latencyMs: result.latencyMs, promptTokens: result.promptTokens, completionTokens: result.completionTokens,
    });
    if (route.action === 'DIRECT_TRADING') {
      return { action: 'DIRECT_TRADING', tierReached: 'L0', stratumKey: route.stratumKey, reasons: route.reasons };
    }
    // Unvalidated/uncertain/NT at L0: escalate evidence, do not finalize.
  }

  // L1: titles only, fetched only now that L0 proved insufficient. L1 TC never
  // finalizes (policy gate) — this tier only ever escalates onward.
  tierReached = 'L1';
  const titles = await loadTitles(channelId);
  currentSnapshot = { ...bioSnapshot, titles };
  {
    const sufficiency = assessQwenSufficiency(currentSnapshot);
    const languageGroup = languageGroupOf(currentSnapshot.languages);
    const result = await classifyText(buildLadderSystemPrompt(), buildL1UserText(currentSnapshot), 64);
    const parsed = parseLadderOutput(result.raw);
    const route = routeLadderDecision({
      tier: 'L1', parsed,
      languageGroup, sufficiencyTier: sufficiency.tier, matrix: ladderMatrix,
      ...ladderStructuralSignals(currentSnapshot),
    });
    await record({
      ...ladderRecordBase(channelId, job.id, currentSnapshot, 'L1', deps),
      status: parsed?.verdict === 'TC' ? 'TRADING_CONFIRMED' : parsed?.verdict === 'NT' ? 'NON_TRADING' : 'UNCERTAIN',
      primaryFocus: null,
      financeSignals: parsed?.verdict === 'TC' ? parsed.signals : [],
      counterSignals: parsed?.verdict === 'NT' ? parsed.signals : [],
      citedRefs: [],
      stratumKey: route.stratumKey,
      routeAction: route.action === 'ESCALATE' ? 'ESCALATE' as QwenRouteAction : route.action,
      latencyMs: result.latencyMs, promptTokens: result.promptTokens, completionTokens: result.completionTokens,
    });
    if (route.action === 'DIRECT_TRADING') {
      return { action: 'DIRECT_TRADING', tierReached: 'L1', stratumKey: route.stratumKey, reasons: route.reasons };
    }
  }

  // L2: MINIMAL selective evidence — never the full projection. L2a adds the
  // single most informative video (title+description); L2b adds the single
  // most informative playlist only if L2a still cannot resolve. If neither
  // resolves, the verdict is UNCERTAIN and the cloud path decides.
  tierReached = 'L2a';
  const loadMinimal = deps.loadMinimal ?? loadQwenMinimalEvidence;
  const minimalSnapshot = await loadMinimal(channelId).catch(() => null);
  const l2Evidence = minimalSnapshot ?? currentSnapshot;
  const pick = selectMinimalEvidence(l2Evidence);
  const l2Steps: Array<{ label: 'L2a' | 'L2b'; text: string }> = [
    { label: 'L2a', text: buildL2aUserText(l2Evidence, pick) },
  ];
  if (pick.playlistIndex >= 0) l2Steps.push({ label: 'L2b', text: buildL2bUserText(l2Evidence, pick) });
  let finalRoute: ReturnType<typeof routeLadderDecision> | null = null;
  for (const step of l2Steps) {
    const sufficiency = assessQwenSufficiency(l2Evidence);
    const languageGroup = languageGroupOf(l2Evidence.languages);
    const result = await classifyText(buildLadderSystemPrompt(), step.text, 64);
    const parsed = parseLadderOutput(result.raw);
    tierReached = step.label;
    const route = routeLadderDecision({
      tier: step.label, parsed,
      languageGroup, sufficiencyTier: sufficiency.tier, matrix: ladderMatrix,
      ...ladderStructuralSignals(l2Evidence),
    });
    const stepSnapshot: QwenEvidenceSnapshot = step.label === 'L2a'
      ? { ...l2Evidence, descriptions: pick.videoIndex >= 0 && l2Evidence.descriptions?.[pick.videoIndex] ? [l2Evidence.descriptions[pick.videoIndex]] : [], playlists: [] }
      : { ...l2Evidence, descriptions: pick.videoIndex >= 0 && l2Evidence.descriptions?.[pick.videoIndex] ? [l2Evidence.descriptions[pick.videoIndex]] : [], playlists: pick.playlistIndex >= 0 && l2Evidence.playlists?.[pick.playlistIndex] ? [l2Evidence.playlists[pick.playlistIndex]] : [] };
    await record({
      ...ladderRecordBase(channelId, job.id, l2Evidence, step.label, deps),
      evidenceChecksum: qwenEvidenceChecksum(stepSnapshot),
      status: parsed?.verdict === 'TC' ? 'TRADING_CONFIRMED' : parsed?.verdict === 'NT' ? 'NON_TRADING' : 'UNCERTAIN',
      primaryFocus: null,
      financeSignals: parsed?.verdict === 'TC' ? parsed.signals : [],
      counterSignals: parsed?.verdict === 'NT' ? parsed.signals : [],
      citedRefs: [],
      stratumKey: route.stratumKey,
      routeAction: route.action === 'ESCALATE' ? 'ESCALATE' as QwenRouteAction : route.action,
      latencyMs: result.latencyMs, promptTokens: result.promptTokens, completionTokens: result.completionTokens,
    });
    finalRoute = route;
    if (route.action === 'DIRECT_TRADING' || route.action === 'DIRECT_NON_TRADING') {
      return { action: route.action, tierReached, stratumKey: route.stratumKey, reasons: [...route.reasons, step.label] };
    }
  }
  return {
    action: 'CLOUD',
    tierReached,
    stratumKey: finalRoute?.stratumKey || ladderStratumKey(tierReached, languageGroupOf(l2Evidence.languages), assessQwenSufficiency(l2Evidence).tier),
    reasons: finalRoute?.reasons || ['L2_UNRESOLVED'],
  };
}

export async function processQwenClassifyJob(
  job: Pick<DurableJob, 'id' | 'payload' | 'attempts'>,
  deps: QwenProcessDeps = {},
): Promise<{ action: QwenRouteAction; stratumKey: string; reasons: string[] }> {
  const channelId = String((job.payload as any)?.channelId || '');
  if (!channelId) throw new Error('QWEN_JOB_CHANNEL_ID_REQUIRED');
  const loadEvidence = deps.loadEvidence ?? loadQwenEvidence;
  const record = deps.record ?? recordQwenResult;
  const evidence = await loadEvidence(channelId);
  const base = {
    channelId,
    jobId: job.id,
    evidenceChecksum: evidence ? qwenEvidenceChecksum(evidence) : 'none',
    modelVersion: process.env.QWEN_MODEL_VERSION || QWEN_MODEL_VERSION_DEFAULT,
    promptVersion: QWEN_PROMPT_VERSION,
    sufficiencyTier: 'sparse',
    languageGroup: 'unknown',
    contentType: 'other',
    loadAtCall: deps.loadAtCall,
  } as Omit<QwenResultRecord, 'status' | 'routeAction' | 'stratumKey' | 'financeSignals' | 'counterSignals' | 'citedRefs'>;
  if (!evidence) {
    await record({
      ...base, status: 'UNCERTAIN', financeSignals: [], counterSignals: [], citedRefs: [],
      stratumKey: 'unknown|sparse|other', routeAction: 'CLOUD',
    });
    return { action: 'CLOUD', stratumKey: 'unknown|sparse|other', reasons: ['NO_EVIDENCE'] };
  }
  const sufficiency = assessQwenSufficiency(evidence);
  const languageGroup = languageGroupOf(evidence.languages);
  const classify = deps.classify ?? (async (snapshot: QwenEvidenceSnapshot) => {
    const result = await classifyWithQwenSidecar(buildQwenSystemPrompt(), buildQwenUserText(snapshot));
    return { parsed: result.parsed, latencyMs: result.latencyMs, promptTokens: result.promptTokens, completionTokens: result.completionTokens };
  });
  const classified = await classify(evidence);
  const route = routeQwenDecision({
    parsed: classified.parsed,
    sufficiency,
    languageGroup,
    matrix: deps.matrix ?? loadQwenValidationMatrix(),
  });
  await record({
    ...base,
    status: classified.parsed?.status || 'UNCERTAIN',
    primaryFocus: classified.parsed?.primaryFocus || null,
    financeSignals: classified.parsed?.financeSignals || [],
    counterSignals: classified.parsed?.counterSignals || [],
    citedRefs: classified.parsed?.citedRefs || [],
    rawConfidence: classified.parsed?.confidence,
    sufficiencyTier: sufficiency.tier,
    languageGroup,
    contentType: contentTypeOf(classified.parsed?.primaryFocus),
    stratumKey: route.stratumKey,
    routeAction: route.action,
    latencyMs: classified.latencyMs,
    promptTokens: classified.promptTokens,
    completionTokens: classified.completionTokens,
  });
  return route;
}

function readLoad1(): number {
  try {
    const first = readFileSync('/proc/loadavg', 'utf8').split(/\s+/)[0];
    const parsed = Number(first);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

async function discoveryPendingCount(): Promise<number> {
  const db = await getDb();
  const res = await db.query(
    `SELECT count(*)::int AS n FROM jobs
     WHERE status='PENDING' AND type IN ('SEARCH_YOUTUBE','VERIFY_CHANNEL_ADMISSION')`,
  );
  return Number(res.rows[0]?.n || 0);
}

let qwenLaneStopped = false;

export function stopQwenLane(): void {
  qwenLaneStopped = true;
}

async function sidecarHealthy(): Promise<boolean> {
  const base = (process.env.QWEN_SIDECAR_URL || 'http://127.0.0.1:8099/v1/chat/completions').replace(/\/v1\/chat\/completions$/, '');
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch(`${base}/health`, { signal: controller.signal });
      return response.ok;
    } finally { clearTimeout(timer); }
  } catch {
    return false;
  }
}

export function startQwenLane(): boolean {
  // Production policy: Qwen inference never runs on the VPS. The local lane
  // requires BOTH QWEN_LANE_ENABLED=true and the explicit local opt-in
  // QWEN_LOCAL_LANE_ENABLED=true (dev/test only); Lightning is the only
  // Qwen worker in production (remote claim path below the API).
  if (String(process.env.QWEN_LOCAL_LANE_DISABLED || '').trim().toLowerCase() === 'true') {
    console.log('[QwenLane] local lane explicitly disabled (QWEN_LOCAL_LANE_DISABLED=true); skipping in-process claiming.');
    return false;
  }
  if (String(process.env.QWEN_LANE_ENABLED || '').trim().toLowerCase() !== 'true') return false;
  // In-process claiming additionally requires the explicit local opt-in;
  // production runs remote-only (Lightning) with the local lane off.
  if (String(process.env.QWEN_LOCAL_LANE_ENABLED || '').trim().toLowerCase() !== 'true') {
    console.log('[QwenLane] local lane opt-in not set (QWEN_LOCAL_LANE_ENABLED); skipping in-process claiming.');
    return false;
  }
  if (String(process.env.QWEN_REMOTE_WORKER_ENABLED || '').trim().toLowerCase() === 'true') {
    console.log('[QwenLane] remote worker enabled; in-process claiming disabled (jobs flow through /api/qwen-worker).');
    return false;
  }
  const workerId = `qwen-lane-${process.pid}`;
  const tick = async (): Promise<void> => {
    if (qwenLaneStopped) return;
    try {
      const gate = qwenCpuGate({ load1: readLoad1(), discoveryPending: await discoveryPendingCount() });
      if (!gate.allow) {
        console.log(`[QwenLane] CPU gate deferred claim: ${gate.reasons.join(',')}`);
      } else if (!(await sidecarHealthy())) {
        console.log('[QwenLane] sidecar unhealthy; deferring claim.');
      } else {
        const job = await claimNextJob(workerId, [QWEN_CLASSIFY_JOB_TYPE]);
        if (job) {
          const heartbeat = setInterval(() => { heartbeatJob(job.id, workerId).catch(() => undefined); }, 60_000);
          try {
            const routed = String(process.env.QWEN_EVIDENCE_LADDER_ENABLED || '').trim().toLowerCase() === 'true'
              ? await processQwenLadderJob(job, { loadAtCall: readLoad1() })
              : await processQwenClassifyJob(job, { loadAtCall: readLoad1() });
            // Active mode: durable governed-classification handoff BEFORE
            // completing the local job. The pipeline seam applies validated
            // direct decisions; CLOUD routes run the normal cloud classifier.
            if (String(process.env.QWEN_DIRECT_APPLY_ENABLED || '').trim().toLowerCase() === 'true') {
              const handoffId = await enqueueQwenCloudHandoff(String((job.payload as any)?.channelId || ''), job.id);
              if (!handoffId) throw new Error('QWEN_HANDOFF_UNAVAILABLE: handoff enqueue returned no job');
            }
            void routed;
            await completeJob(job.id);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/QWEN_HANDOFF_UNAVAILABLE/i.test(message)) {
              // Missing recorded scope is not retryable on a 60s cadence:
              // park the local job for an hour instead of completing it.
              await rescheduleJob(job.id, new Date(Date.now() + 3_600_000).toISOString(), `QWEN_HANDOFF_UNAVAILABLE: ${message.slice(0, 200)}`, { workerId }).catch(() => undefined);
            } else if (/QWEN_SIDECAR_HTTP_5|QWEN_SIDECAR_UNAVAILABLE|QWEN_REQUEST_TIMEOUT|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(message)) {
              // Sidecar unavailable/stalled: park attempt-free for a minute
              // instead of burning the job's retry budget or failing it.
              await rescheduleJob(job.id, new Date(Date.now() + 60_000).toISOString(), `QWEN_SIDECAR_UNAVAILABLE: ${message.slice(0, 200)}`, { workerId }).catch(() => undefined);
            } else {
              await failJob(job.id, error).catch(() => undefined);
            }
          } finally {
            clearInterval(heartbeat);
          }
        }
      }
    } catch (error) {
      console.warn('[QwenLane] tick failed:', error instanceof Error ? error.message : String(error));
    }
    if (!qwenLaneStopped) setTimeout(() => { void tick(); }, 5000).unref?.();
  };
  void tick();
  return true;
}

export interface QwenHandoffDeps {
  loadChannelRow?: (channelId: string) => Promise<any | null>;
  loadTargetCountry?: (channelId: string) => Promise<string>;
  loadSnapshot?: (channelId: string) => Promise<QwenEvidenceSnapshot | null>;
  enqueueAtomic?: (channelId: string, payload: any, opts: any) => Promise<any | null>;
}

export async function enqueueQwenCloudHandoff(
  channelId: string,
  qwenJobId?: string,
  deps: QwenHandoffDeps = {},
): Promise<string | null> {
  if (!channelId) return null;
  const loadChannelRow = deps.loadChannelRow ?? (async (id: string) => {
    const db = await getDb();
    const res = await db.query(
      `SELECT channel_id, channel_name, youtube_url, country, country_status,
              discovery_source, quota_origin, subscriber_count, channel_thumbnail_url
       FROM channels WHERE channel_id=$1`,
      [id],
    );
    return res.rowCount ? res.rows[0] : null;
  });
  const loadTargetCountry = deps.loadTargetCountry ?? (async (id: string) => {
    const db = await getDb();
    const sighting = await db.query(
      `SELECT metadata->>'targetCountry' AS target_country
       FROM channel_sightings
       WHERE channel_id=$1 AND metadata->>'targetCountry' IS NOT NULL
       ORDER BY observed_at DESC LIMIT 1`,
      [id],
    );
    return String(sighting.rows[0]?.target_country || '').trim();
  });
  const loadSnapshot = deps.loadSnapshot ?? loadQwenEvidence;
  const enqueueAtomic = deps.enqueueAtomic ?? enqueueClassificationJobAtomic;
  const row = await loadChannelRow(channelId);
  if (!row) throw new Error(`QWEN_HANDOFF_UNAVAILABLE: channel ${channelId} not found`);
  // targetCountry is retrieval scope, never creator evidence: reconstruct it
  // from the latest sighting, exactly like discord-evidence reclassification.
  // Without a recorded target we cannot safely reconstruct the scope.
  const targetCountry = String(await loadTargetCountry(channelId) || '').trim();
  if (!targetCountry) throw new Error(`QWEN_HANDOFF_UNAVAILABLE: no recorded target country for ${channelId}`);
  // The cloud classifier must see the same evidence Qwen classified: build the
  // candidate from the stored snapshot (forceExtraction does not supply titles).
  const snapshot = await loadSnapshot(channelId).catch(error => {
    throw new Error(`QWEN_HANDOFF_UNAVAILABLE: evidence snapshot load failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  const candidate = {
    channelId: String(row.channel_id),
    channelName: String(row.channel_name || ''),
    youtubeUrl: String(row.youtube_url || ''),
    description: snapshot?.description || '',
    videoTitles: snapshot?.titles || [],
    videoDescriptions: snapshot?.descriptions || [],
    channelLinks: [],
    subscriberCount: row.subscriber_count ?? undefined,
    channelThumbnailUrl: row.channel_thumbnail_url || undefined,
    enrichmentStage: 1,
  } as DiscoveredChannelRaw;
  const payload = buildClassificationJobPayload({
    candidate,
    targetCountry,
    source: (row.discovery_source || 'qwen-lane') as DiscoverySource,
    queryScopeKey: `qwen:${channelId}`,
    discoveryJobId: `qwen-handoff:${channelId}`,
    quotaOrigin: row.quota_origin === 'PROBE' ? 'PROBE' : 'NORMAL',
    forceExtraction: false,
    forceClassification: true,
  });
  const day = new Date().toISOString().slice(0, 10);
  // Unique per Qwen job: a same-day ordinary classification (or a completed
  // handoff from an earlier attempt of this same job) must not suppress the
  // forced reclassification this handoff exists to run.
  const baseKey = `qwen-handoff-classify:${channelId}:${day}:${qwenJobId || 'manual'}`;
  let queued = await enqueueAtomic(channelId, payload, {
    priority: 21,
    maxAttempts: 4,
    idempotencyKey: baseKey,
    preventReopen: true,
  });
  // enqueueClassificationJobAtomic returns null when a classification job is
  // already pending/processing for this channel: the handoff is satisfied.
  if (!queued) return 'already-queued';
  if (queued.status === 'FAILED') {
    // A terminal FAILED job is not a satisfied handoff: retry once under a
    // fresh key so the cloud classification actually runs.
    console.warn(`[QwenLane] handoff job ${queued.id} for ${channelId} is FAILED; retrying with a fresh key.`);
    queued = await enqueueAtomic(channelId, payload, {
      priority: 21,
      maxAttempts: 4,
      idempotencyKey: `${baseKey}:retry-${Date.now()}`,
      preventReopen: true,
    });
    if (!queued) return 'already-queued';
  }
  if (queued.status === 'COMPLETED') {
    console.warn(`[QwenLane] handoff for ${channelId} returned completed job ${queued.id}; treating as already classified for this Qwen job.`);
    return 'already-queued';
  }
  return queued.id;
}

export async function enqueueQwenClassification(
  channelId: string,
  reason = 'parked_projection',
  deps: {
    hasActiveGlmJob?: (channelId: string) => Promise<boolean>;
    enqueue?: typeof enqueueJob;
  } = {},
): Promise<string | null> {
  const day = new Date().toISOString().slice(0, 10);
  const idempotencyKey = `qwen-classify:${channelId}:${day}`;
  const existing = await getJobByIdempotencyKey(idempotencyKey).catch(() => null);
  if (existing) return null;
  // Single-owner park loop, FAIL CLOSED: the GLM-activity check and the
  // enqueue run under the shared advisory lock on ONE held connection.
  // Any lock/check failure returns null (a later sweep retries) — never a
  // best-effort enqueue that could pair with an active GLM job.
  const injected = Boolean(deps.hasActiveGlmJob || deps.enqueue);
  let lockClient: any = null;
  try {
    if (!injected) {
      lockClient = await getDb().then((db) => db.connect()).catch(() => null);
      if (!lockClient) return null;
      await lockClient.query(`SELECT pg_advisory_lock(hashtext('glm_classify_pending_cap'))`);
    }
    const hasActiveGlmJob = deps.hasActiveGlmJob || (async (id: string) => {
      const res = await lockClient.query(
        `SELECT 1 FROM jobs WHERE type='GLM_CLASSIFY_CHANNEL' AND status IN ('PENDING','PROCESSING') AND payload->>'channelId'=$1 LIMIT 1`,
        [id],
      );
      return res.rowCount > 0;
    });
    if (await hasActiveGlmJob(channelId)) return null;
    const job = await (deps.enqueue || enqueueJob)(QWEN_CLASSIFY_JOB_TYPE, { channelId, reason }, {
      priority: QWEN_CLASSIFY_PRIORITY,
      maxAttempts: 2,
      idempotencyKey,
      preventReopen: true,
      ...(lockClient ? { clientOverride: lockClient } : {}),
    });
    return job?.id || null;
  } catch {
    return null;
  } finally {
    if (lockClient) {
      await lockClient.query(`SELECT pg_advisory_unlock(hashtext('glm_classify_pending_cap'))`).catch(() => undefined);
      lockClient.release();
    }
  }
}
