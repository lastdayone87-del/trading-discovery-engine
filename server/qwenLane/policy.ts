import { createHash } from 'node:crypto';

/**
 * Qwen lane policy (target architecture §3.5/§3.6, capability-first).
 * Pure functions only — no DB, no network — so routing is unit-testable.
 * Qwen's raw numeric confidence is telemetry; structural criteria and
 * per-stratum validated precision decide direct authority.
 */

export const QWEN_PROMPT_VERSION = 'qwen-classify-v4';
export const QWEN_MODEL_VERSION_DEFAULT = 'qwen3-4b-instruct-2507-q4_k_m';

export type QwenDecisionStatus = 'TRADING_CONFIRMED' | 'NON_TRADING' | 'UNCERTAIN';
export type QwenSufficiencyTier = 'rich' | 'medium' | 'sparse';
export type QwenRouteAction = 'DIRECT_TRADING' | 'DIRECT_NON_TRADING' | 'CLOUD' | 'ESCALATE';

export interface QwenEvidenceSnapshot {
  channelName?: string;
  description?: string;
  titles: string[];
  descriptions: string[];
  playlists?: string[];
  pinnedComment?: string;
  languages?: string[];
  subscriberCount?: number;
}

export interface QwenSufficiency {
  sufficient: boolean;
  tier: QwenSufficiencyTier;
  titleCount: number;
  descriptionChars: number;
  /** Items actually rendered (numbered) in the user prompt: titles<=12 + descriptions<=3 + playlists<=8. */
  renderedItemCount: number;
  reasons: string[];
}

export function assessQwenSufficiency(evidence: QwenEvidenceSnapshot): QwenSufficiency {
  const titleCount = (evidence.titles || []).filter(title => String(title || '').trim().length > 0).length;
  const descriptionChars = String(evidence.description || '').trim().length;
  const hasDescriptions = (evidence.descriptions || []).some(text => String(text || '').trim().length > 0);
  const reasons: string[] = [];
  let tier: QwenSufficiencyTier = 'sparse';
  if (titleCount >= 6 && (descriptionChars >= 300 || hasDescriptions)) tier = 'rich';
  else if (titleCount >= 3 || descriptionChars >= 150) tier = 'medium';
  if (tier === 'sparse') reasons.push('INSUFFICIENT_STORED_EVIDENCE');
  const renderedItemCount = Math.min(titleCount, 12)
    + Math.min((evidence.descriptions || []).filter(text => String(text || '').trim().length > 0).length, 3)
    + Math.min((evidence.playlists || []).filter(Boolean).length, 8);
  return { sufficient: tier !== 'sparse', tier, titleCount, descriptionChars, renderedItemCount, reasons };
}

export function languageGroupOf(languages?: string[]): string {
  const codes = [...new Set((languages || []).map(code => String(code || '').toLowerCase().split(/[-_]/)[0]).filter(Boolean))];
  if (codes.length === 0) return 'unknown';
  if (codes.length > 1) return 'mixed';
  return codes[0];
}

const FOCUS_CONTENT_TYPES: Record<string, string> = {
  LIVE_TRADING: 'live_trading',
  TRADING_EDUCATION: 'education',
  MARKET_ANALYSIS: 'analysis_commentary',
  MARKET_NEWS: 'analysis_commentary',
  SIGNALS_COMMUNITY: 'signals_community',
  PLATFORM_BROKER: 'platform',
  INVESTING_EDUCATION: 'investing',
  PERSONAL_FINANCE: 'personal_finance',
  BUSINESS_GENERAL: 'business_general',
  UNRELATED: 'unrelated',
  OTHER: 'other',
};

export function contentTypeOf(primaryFocus?: string | null): string {
  return FOCUS_CONTENT_TYPES[String(primaryFocus || 'OTHER').toUpperCase()] || 'other';
}

export interface QwenParsed {
  status: QwenDecisionStatus;
  primaryFocus: string;
  financeSignals: string[];
  counterSignals: string[];
  citedRefs: number[];
  confidence?: number;
}

function cleanStringArray(value: unknown, limit = 12): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === 'string' && item.trim().length > 0).slice(0, limit).map(item => String(item).slice(0, 80));
}

export function parseQwenOutput(raw: string): QwenParsed | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { parsed = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const statusRaw = String(record.status || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  const aliases: Record<string, QwenDecisionStatus> = {
    TRADING_CONFIRMED: 'TRADING_CONFIRMED', TRADING: 'TRADING_CONFIRMED', CONFIRMED: 'TRADING_CONFIRMED',
    NON_TRADING: 'NON_TRADING', NOT_TRADING: 'NON_TRADING', UNRELATED: 'NON_TRADING',
    UNCERTAIN: 'UNCERTAIN', AMBIGUOUS: 'UNCERTAIN',
  };
  const status = aliases[statusRaw];
  if (!status) return null;
  const VALID_FOCUS = new Set(['LIVE_TRADING', 'TRADING_EDUCATION', 'MARKET_ANALYSIS', 'MARKET_NEWS', 'SIGNALS_COMMUNITY', 'PLATFORM_BROKER', 'INVESTING_EDUCATION', 'PERSONAL_FINANCE', 'BUSINESS_GENERAL', 'UNRELATED', 'OTHER']);
  const normalizedFocus = String(record.primaryFocus || record.primary_focus || 'OTHER').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!VALID_FOCUS.has(normalizedFocus)) return null;
  const confidence = Number(record.confidence);
  return {
    status,
    primaryFocus: String(record.primaryFocus || record.primary_focus || 'OTHER').trim().toUpperCase().replace(/[\s-]+/g, '_').slice(0, 48) || 'OTHER',
    financeSignals: cleanStringArray(record.financeSignals || record.finance_signals),
    counterSignals: cleanStringArray(record.counterSignals || record.counter_signals),
    citedRefs: Array.isArray(record.citedRefs || record.cited_refs)
      ? ((record.citedRefs || record.cited_refs) as unknown[]).filter((n): n is number => typeof n === 'number').slice(0, 24)
      : [],
    ...(Number.isFinite(confidence) ? { confidence: Math.max(0, Math.min(100, Math.round(confidence))) } : {}),
  };
}

export interface QwenStratumValidation {
  tcPrecision?: number;
  tcSample?: number;
  ntPrecision?: number;
  ntSample?: number;
}

export type QwenValidationMatrix = Record<string, QwenStratumValidation>;

export function loadQwenValidationMatrix(env: NodeJS.ProcessEnv = process.env): QwenValidationMatrix {
  const raw = String(env.QWEN_VALIDATION_MATRIX_JSON || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as QwenValidationMatrix : {};
  } catch {
    return {};
  }
}

export function stratumKey(input: { languageGroup: string; sufficiencyTier: string; contentType: string }): string {
  return `${input.languageGroup}|${input.sufficiencyTier}|${input.contentType}`;
}

const DIRECT_PRECISION_MIN = 0.95;
const DIRECT_SAMPLE_MIN = 30;

export interface QwenRouteResult {
  action: QwenRouteAction;
  stratumKey: string;
  reasons: string[];
}

export function routeQwenDecision(input: {
  parsed: QwenParsed | null;
  sufficiency: QwenSufficiency;
  languageGroup: string;
  matrix: QwenValidationMatrix;
}): QwenRouteResult {
  const contentType = contentTypeOf(input.parsed?.primaryFocus);
  const key = stratumKey({ languageGroup: input.languageGroup, sufficiencyTier: input.sufficiency.tier, contentType });
  const reasons: string[] = [];
  if (!input.parsed) return { action: 'CLOUD', stratumKey: key, reasons: ['PARSE_FAILURE'] };
  if (!input.sufficiency.sufficient) return { action: 'CLOUD', stratumKey: key, reasons: ['INSUFFICIENT_EVIDENCE'] };
  const { parsed } = input;
  if (parsed.status === 'UNCERTAIN') return { action: 'CLOUD', stratumKey: key, reasons: ['MODEL_UNCERTAIN'] };
  // Uncited verdicts are never terminal: direct decisions need cited evidence
  // refs (within the evidence actually supplied) and matching signal lists.
  const maxPlausibleRef = input.sufficiency.renderedItemCount - 1;
  const hasUsableCitations = parsed.citedRefs.length > 0
    && parsed.citedRefs.every(ref => Number.isInteger(ref) && ref >= 0 && ref <= maxPlausibleRef);
  if (!hasUsableCitations) return { action: 'CLOUD', stratumKey: key, reasons: ['UNCITED_VERDICT'] };
  if (parsed.status === 'TRADING_CONFIRMED' && parsed.financeSignals.length === 0) {
    return { action: 'CLOUD', stratumKey: key, reasons: ['UNCITED_VERDICT'] };
  }
  // A NON_TRADING verdict whose own primary focus is a trading category is a
  // self-cont contradiction: cloud decides.
  if (parsed.status === 'NON_TRADING' && ['LIVE_TRADING', 'TRADING_EDUCATION', 'MARKET_ANALYSIS', 'MARKET_NEWS', 'SIGNALS_COMMUNITY', 'PLATFORM_BROKER', 'INVESTING_EDUCATION'].includes(parsed.primaryFocus)) {
    return { action: 'CLOUD', stratumKey: key, reasons: ['CONFLICTING_SIGNALS'] };
  }
  if (parsed.status === 'NON_TRADING' && parsed.counterSignals.length === 0) {
    return { action: 'CLOUD', stratumKey: key, reasons: ['UNCITED_VERDICT'] };
  }
  // Conflicting signals: counter-evidence at least matching finance evidence.
  if (parsed.status === 'TRADING_CONFIRMED' && parsed.counterSignals.length > 0
    && parsed.counterSignals.length >= Math.max(1, parsed.financeSignals.length)) {
    return { action: 'CLOUD', stratumKey: key, reasons: ['CONFLICTING_SIGNALS'] };
  }
  if (parsed.status === 'TRADING_CONFIRMED' && !['LIVE_TRADING', 'TRADING_EDUCATION', 'MARKET_ANALYSIS', 'MARKET_NEWS', 'SIGNALS_COMMUNITY', 'PLATFORM_BROKER', 'INVESTING_EDUCATION'].includes(parsed.primaryFocus)) {
    return { action: 'CLOUD', stratumKey: key, reasons: ['CONFLICTING_SIGNALS'] };
  }
  const validation = input.matrix[key];
  if (parsed.status === 'TRADING_CONFIRMED') {
    if ((validation?.tcPrecision ?? 0) >= DIRECT_PRECISION_MIN && (validation?.tcSample ?? 0) >= DIRECT_SAMPLE_MIN) {
      return { action: 'DIRECT_TRADING', stratumKey: key, reasons: ['STRATUM_TC_VALIDATED'] };
    }
    return { action: 'CLOUD', stratumKey: key, reasons: ['STRATUM_TC_NOT_VALIDATED'] };
  }
  // NON_TRADING: any finance signal keeps the channel on the cloud path so a
  // real trading channel is never rejected on a borderline local read.
  if (parsed.financeSignals.length > 0) {
    return { action: 'CLOUD', stratumKey: key, reasons: ['CONFLICTING_SIGNALS'] };
  }
  if ((validation?.ntPrecision ?? 0) >= DIRECT_PRECISION_MIN && (validation?.ntSample ?? 0) >= DIRECT_SAMPLE_MIN) {
    return { action: 'DIRECT_NON_TRADING', stratumKey: key, reasons: ['STRATUM_NT_VALIDATED'] };
  }
  return { action: 'CLOUD', stratumKey: key, reasons: ['STRATUM_NT_NOT_VALIDATED'] };
}

export function buildQwenSystemPrompt(): string {
  return [
    'You classify a YouTube creator\'s PRIMARY focus. Judge topic focus only — never quality, ethics, or whether content is good advice.',
    'TRADING_CONFIRMED means the primary focus is trading or investing markets: instruments, exchanges, chart/market analysis, execution, trading education, platforms/brokers, or trading community — in ANY language or script. Titles and bio in any language count equally; finance terms in any language are evidence.',
    'Market commentary, market news and trade reviews/roasts by a trader about markets or their own trades are trading-relevant. General commentary/news that merely mentions money, business or celebrities is not.',
    'NON_TRADING means the primary focus is unrelated (gaming, cooking, music, beauty, sports, travel, general education, religion, automotive, comedy) or consumer finance with no market-instrument focus (budgeting, debt payoff, credit cards, savings tips, make-money-online).',
    'Scam warnings or signal-quality criticism do not change topic focus by themselves.',
    'If the evidence is genuinely insufficient or signals conflict, output UNCERTAIN. Never guess.',
    'Raw confidence is not used for decisions; rely on the cited signals.',
    'Reply with ONE JSON object only: {"status":"TRADING_CONFIRMED|NON_TRADING|UNCERTAIN","primaryFocus":"LIVE_TRADING|TRADING_EDUCATION|MARKET_ANALYSIS|MARKET_NEWS|SIGNALS_COMMUNITY|PLATFORM_BROKER|INVESTING_EDUCATION|PERSONAL_FINANCE|BUSINESS_GENERAL|UNRELATED|OTHER","financeSignals":["..."],"counterSignals":["..."],"citedRefs":[0],"confidence":0}',
  ].join('\n');
}

export function truncate(value: string, limit: number): string {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function buildQwenUserText(evidence: QwenEvidenceSnapshot): string {
  const lines: string[] = [];
  if (evidence.channelName) lines.push(`Channel: ${truncate(evidence.channelName, 200)}`);
  if (evidence.description) lines.push(`About: ${truncate(evidence.description, 1000)}`);
  const titles = (evidence.titles || []).filter(Boolean).slice(0, 12);
  const descriptions = (evidence.descriptions || []).filter(Boolean).slice(0, 3);
  const playlists = (evidence.playlists || []).filter(Boolean).slice(0, 8);
  // Continuous indexing across lists so citedRefs unambiguously address one
  // rendered item (titles first, then descriptions, then playlists).
  let nextRef = 0;
  if (titles.length) lines.push(`Recent video titles:\n${titles.map(title => `${nextRef++}: ${truncate(title, 200)}`).join('\n')}`);
  if (descriptions.length) lines.push(`Video descriptions:\n${descriptions.map(text => `${nextRef++}: ${truncate(text, 300)}`).join('\n')}`);
  if (playlists.length) lines.push(`Playlists:\n${playlists.map(title => `${nextRef++}: ${truncate(title, 120)}`).join('\n')}`);
  if (evidence.pinnedComment) lines.push(`Pinned comment: ${truncate(evidence.pinnedComment, 500)}`);
  const joined = lines.join('\n');
  // Hard overall cap: worst-case builder output stays inside the sidecar
  // context (3072 tokens ≈ 6000+ chars for CJK/Arabic scripts).
  return joined.length > 6000 ? joined.slice(0, 6000) : joined;
}

export function snapshotFromRawInput(input: {
  channel_name?: string; description?: string; country?: string;
  video_titles?: string[]; video_descriptions?: string[];
  videos?: Array<{ title?: string; description?: string }>;
  playlists?: Array<{ name?: string; description?: string }> | string[];
  pinned_comment?: string; detected_languages?: Array<{ language: string }>;
  external_links?: string[];
}): QwenEvidenceSnapshot {
  const titles = (input.video_titles?.length ? input.video_titles : (input.videos || []).map(video => video.title || '')).filter(Boolean);
  const descriptions = (input.video_descriptions?.length ? input.video_descriptions : (input.videos || []).map(video => video.description || '')).filter(Boolean);
  const playlists = (input.playlists || []).map(playlist => typeof playlist === 'string' ? playlist : (playlist.name || playlist.description || '')).filter(Boolean);
  return {
    channelName: input.channel_name,
    description: input.description || '',
    titles,
    descriptions,
    playlists,
    pinnedComment: input.pinned_comment,
    languages: (input.detected_languages || []).map(language => language.language).filter(Boolean),
  };
}

function canonicalContent(value: string): string {
  return String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function canonicalSet(values?: string[]): string[] {
  // Multiset (duplicates preserved, order sorted): removing a duplicate
  // title changes evidence sufficiency, so it must change the checksum.
  return (values || []).map(canonicalContent).filter(Boolean).sort();
}

/**
 * Canonical content checksum: order- and normalization-insensitive, so the
 * DB-loaded snapshot (worker) and the live candidate snapshot (pipeline)
 * produce the same checksum iff they carry the same channel content, even
 * when ordering or whitespace/unicode normalization differ between sources.
 */
export function qwenEvidenceChecksum(evidence: QwenEvidenceSnapshot): string {
  const languages = [...new Set((evidence.languages || []).map(code => String(code || '').toLowerCase().split(/[-_]/)[0]).filter(Boolean))].sort();
  return createHash('sha256').update(JSON.stringify({
    channelName: canonicalContent(evidence.channelName || ''),
    description: canonicalContent(evidence.description || ''),
    titles: canonicalSet(evidence.titles),
    descriptions: canonicalSet(evidence.descriptions),
    playlists: canonicalSet(evidence.playlists),
    pinnedComment: canonicalContent(evidence.pinnedComment || ''),
    languages,
  })).digest('hex');
}

export interface QwenCpuState { load1: number; discoveryPending: number }

export function qwenCpuGate(state: QwenCpuState, env: NodeJS.ProcessEnv = process.env): { allow: boolean; reasons: string[] } {
  const parsedLoad = Number(env.QWEN_MAX_LOAD1);
  const maxLoad = Number.isFinite(parsedLoad) && parsedLoad > 0 ? parsedLoad : 16;
  const parsedDiscovery = Number(env.QWEN_MAX_DISCOVERY_PENDING);
  const maxDiscovery = Number.isFinite(parsedDiscovery) && parsedDiscovery > 0 ? parsedDiscovery : 2000;
  const reasons: string[] = [];
  if (Number.isFinite(maxLoad) && state.load1 > maxLoad) reasons.push(`LOAD_${state.load1.toFixed(2)}_ABOVE_${maxLoad}`);
  if (Number.isFinite(maxDiscovery) && state.discoveryPending > maxDiscovery) reasons.push(`DISCOVERY_PENDING_${state.discoveryPending}_ABOVE_${maxDiscovery}`);
  return { allow: reasons.length === 0, reasons };
}

/* ------------------------------------------------------------------ *
 * Evidence ladder (L0 bio -> L1 titles -> L2 full), flag-gated.
 * Separate experimental path: the full-evidence baseline above is
 * unchanged when QWEN_EVIDENCE_LADDER_ENABLED is not enabled.
 * ------------------------------------------------------------------ */
import { NARROW_FINANCE_SIGNALS, UNRELATED_DOMAIN_SIGNALS } from '../semanticPrefilter';

export const QWEN_LADDER_PROMPT_VERSION = 'qwen-ladder-v1';
export type LadderTier = 'L0' | 'L1' | 'L2a' | 'L2b';
export type LadderVerdict = 'TC' | 'NT' | 'U';

export interface LadderBioPlan {
  usable: boolean;
  reasons: string[];
  hasNarrowSignal: boolean;
  hasUnrelatedSignal: boolean;
}

/**
 * L0 usability: a bio is usable when it is substantial (>=100 chars with no
 * signal, or >=40 chars) or itself decisive ("I'm a stock trader." is short
 * but unambiguous). Short/generic/conflicting bios plan straight to L1 —
 * BEFORE any title/playlist retrieval.
 */
export function planLadderBio(snapshot: Pick<QwenEvidenceSnapshot, 'channelName' | 'description'>): LadderBioPlan {
  const text = `${snapshot.channelName || ''} ${snapshot.description || ''}`;
  const hasNarrowSignal = NARROW_FINANCE_SIGNALS.some(([, pattern]) => pattern.test(text));
  const hasUnrelatedSignal = UNRELATED_DOMAIN_SIGNALS.some(([, pattern]) => pattern.test(text));
  const reasons: string[] = [];
  if (String(snapshot.description || '').trim().length < 40 && !hasNarrowSignal && !hasUnrelatedSignal) {
    reasons.push('BIO_TOO_SHORT');
  }
  if (!hasNarrowSignal && !hasUnrelatedSignal && String(snapshot.description || '').trim().length < 100) {
    reasons.push('BIO_LOW_INFORMATION');
  }
  if (hasNarrowSignal && hasUnrelatedSignal) reasons.push('BIO_CONFLICTING');
  const usable = reasons.length === 0 && (String(snapshot.description || '').trim().length >= 40 || hasNarrowSignal || hasUnrelatedSignal);
  if (!usable && !reasons.length) reasons.push('BIO_INSUFFICIENT');
  return { usable, reasons, hasNarrowSignal, hasUnrelatedSignal };
}

export function buildLadderSystemPrompt(): string {
  return 'Classify the creator\'s primary focus. Topic only, any language. Market trading/investing focus = T. Unrelated or consumer-finance-only focus = N. If evidence is insufficient or conflicting reply U. Never guess. JSON only: {"v":"T|N|U","s":"<signals, max 3 short words>"}';
}

export function buildL0UserText(snapshot: QwenEvidenceSnapshot): string {
  const lines: string[] = [];
  if (snapshot.channelName) lines.push(`Channel: ${truncate(snapshot.channelName, 120)}`);
  if (snapshot.description) lines.push(`Bio: ${truncate(snapshot.description, 300)}`);
  return lines.join('\n');
}

export function buildL1UserText(snapshot: QwenEvidenceSnapshot): string {
  const lines: string[] = [];
  if (snapshot.channelName) lines.push(`Channel: ${truncate(snapshot.channelName, 120)}`);
  if (snapshot.description) lines.push(`Bio: ${truncate(snapshot.description, 300)}`);
  const titles = (snapshot.titles || []).filter(Boolean).slice(0, 6);
  if (titles.length) lines.push(`Titles:\n${titles.map((title, index) => `${index}: ${truncate(title, 160)}`).join('\n')}`);
  return lines.join('\n');
}

export interface LadderParsed {
  verdict: LadderVerdict;
  signals: string[];
}

export function parseLadderOutput(raw: string): LadderParsed | null {
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { parsed = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const rawVerdict = String(record.v ?? record.verdict ?? record.status ?? '').trim().toUpperCase();
  const aliases: Record<string, LadderVerdict> = {
    T: 'TC', TC: 'TC', TRADING_CONFIRMED: 'TC', TRADING: 'TC',
    N: 'NT', NT: 'NT', NON_TRADING: 'NT', UNRELATED: 'NT',
    U: 'U', UNCERTAIN: 'U', AMBIGUOUS: 'U',
  };
  const verdict = aliases[rawVerdict];
  if (!verdict) return null;
  const rawSignals = record.s ?? record.signals;
  let signals: string[] = [];
  if (typeof rawSignals === 'string') {
    signals = rawSignals.split(/[,;|]/).map(item => item.trim().toLowerCase()).filter(Boolean).slice(0, 3);
  } else if (Array.isArray(rawSignals)) {
    signals = rawSignals.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map(item => item.trim().toLowerCase()).slice(0, 3);
  }
  return { verdict, signals };
}

export function ladderStratumKey(tier: LadderTier, languageGroup: string, sufficiencyTier: string): string {
  return `ladder:${tier}|${languageGroup}|${sufficiencyTier}`;
}

/**
 * Ladder matrix lookup: exact stratum first, then (only when the caller
 * passes ``allowWildcard``) single/double wildcard fallbacks
 * (``ladder:L0|en|*``, ``ladder:L0|*|medium``, ``ladder:L0|*|*``). The only
 * wildcard-authorized route is pooled L0 TC (operator-approved); NT and
 * other tiers are exact-stratum only, and sparse sufficiency never matches
 * a wildcard. Exact entries always win.
 */
export function lookupLadderValidation(
  matrix: QwenValidationMatrix,
  key: string,
  options: { allowWildcard?: boolean } = {},
): QwenStratumValidation | undefined {
  if (matrix[key]) return matrix[key];
  if (!options.allowWildcard) return undefined;
  const parts = key.split('|');
  if (parts.length !== 3 || !parts[0].startsWith('ladder:')) return undefined;
  const [tierPart, languageGroup, sufficiencyTier] = parts;
  // Sparse evidence was excluded from validation: pooled entries never
  // authorize sparse strata.
  if (sufficiencyTier === 'sparse') return undefined;
  return matrix[`${tierPart}|${languageGroup}|*`]
    || matrix[`${tierPart}|*|${sufficiencyTier}`]
    || matrix[`${tierPart}|*|*`];
}

export interface LadderRouteResult {
  action: 'DIRECT_TRADING' | 'DIRECT_NON_TRADING' | 'ESCALATE';
  stratumKey: string;
  reasons: string[];
}

/**
 * L0/L1 routing. Direct authority is per-tier validation: L0 NT is NEVER
 * direct (bio-only non-trading stays cloud-routed until its own stratum
 * validates), and no tier is direct without >=95% precision on >=30 samples
 * in the ladder validation matrix for that exact stratum.
 */
export function routeLadderDecision(input: {
  tier: LadderTier;
  parsed: LadderParsed | null;
  languageGroup: string;
  sufficiencyTier: string;
  matrix: QwenValidationMatrix;
  /** Deterministic narrow-signal presence in this tier's evidence text. */
  hasNarrowSignal?: boolean;
  hasUnrelatedSignal?: boolean;
}): LadderRouteResult {
  const key = ladderStratumKey(input.tier, input.languageGroup, input.sufficiencyTier);
  if (!input.parsed) return { action: 'ESCALATE', stratumKey: key, reasons: ['PARSE_FAILURE'] };
  if (input.parsed.verdict === 'U') return { action: 'ESCALATE', stratumKey: key, reasons: ['MODEL_UNCERTAIN'] };
  // L1 (titles-only) never finalizes TC — stated once, here, before any
  // matrix lookup (paired validation: L1 TC precision 11/14).
  if (input.tier === 'L1' && input.parsed.verdict === 'TC') {
    return { action: 'ESCALATE', stratumKey: key, reasons: ['L1_TC_NEVER_DIRECT'] };
  }
  if (input.parsed.verdict === 'NT') {
    // Bio/title-only NT is never direct. At L2 (one selective video, then one
    // playlist) NT may be direct only when that L2 stratum itself validates.
    if (input.tier === 'L2a' || input.tier === 'L2b') {
      const validation = lookupLadderValidation(input.matrix, key);
      if ((validation?.ntPrecision ?? 0) >= DIRECT_PRECISION_MIN && (validation?.ntSample ?? 0) >= DIRECT_SAMPLE_MIN
        && input.parsed.signals.length > 0) {
        return { action: 'DIRECT_NON_TRADING', stratumKey: key, reasons: ['STRATUM_NT_VALIDATED'] };
      }
    }
    return { action: 'ESCALATE', stratumKey: key, reasons: ['NT_NEVER_DIRECT_FROM_LADDER_TIER'] };
  }
  if (input.parsed.signals.length === 0) return { action: 'ESCALATE', stratumKey: key, reasons: ['UNCITED_VERDICT'] };
  // Structural gate: model TC alone is never enough at L0/L1 — the tier
  // evidence itself must carry a narrow trading signal and no unrelated cue.
  // (Adjudicated failures: multi-topic and generic bios overcalled TC.)
  if (input.parsed.verdict === 'TC' && (input.hasNarrowSignal !== true || input.hasUnrelatedSignal === true)) {
    return { action: 'ESCALATE', stratumKey: key, reasons: ['STRUCTURAL_SIGNAL_MISSING'] };
  }
  const validation = lookupLadderValidation(input.matrix, key, { allowWildcard: input.tier === 'L0' });
  if ((validation?.tcPrecision ?? 0) >= DIRECT_PRECISION_MIN && (validation?.tcSample ?? 0) >= DIRECT_SAMPLE_MIN) {
    return { action: 'DIRECT_TRADING', stratumKey: key, reasons: ['STRATUM_TC_VALIDATED'] };
  }
  return { action: 'ESCALATE', stratumKey: key, reasons: ['STRATUM_TC_NOT_VALIDATED'] };
}

export function loadQwenLadderMatrix(env: NodeJS.ProcessEnv = process.env): QwenValidationMatrix {
  const raw = String(env.QWEN_LADDER_VALIDATION_MATRIX_JSON || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as QwenValidationMatrix : {};
  } catch {
    return {};
  }
}
