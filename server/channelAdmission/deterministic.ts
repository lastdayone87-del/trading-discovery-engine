import type { RawChannelInput } from '../evidenceEngine';
import { verifyChannelTradingRelevance } from '../evidenceEngine';
import { MULTILINGUAL_CLASSIFICATION_PACKS } from '../evidenceEngine/multilingualClassificationPacks';
import type { VerificationDecision } from '../evidenceEngine/types';
import { resolveClassificationRouting } from '../classificationRouting/deterministicFirst';
import { hasTradingAnchor } from './policy';
import type { AdmissionEvidence, SemanticCitation, SemanticJudgment } from './types';
import { hasMeaningfulCreatorText } from '../evidenceEngine/creatorText';

export interface DeterministicAdmissionResult {
  outcome: 'PASS' | 'REJECT' | 'AMBIGUOUS';
  route: string | null;
  confidence: number;
  reasonCodes: string[];
  citations: SemanticCitation[];
  judgment?: SemanticJudgment;
  priority: number;
}

const REJECT_DOMAINS: Array<{ domain: string; pattern: RegExp }> = [
  { domain: 'COOKING', pattern: /\b(?:cook(?:ing)?|recipe|baking|bake|bread|food|kitchen|chef|meal|dessert|pastry|sourdough|pasta|rice|sauce)\b/iu },
  { domain: 'HOME_DESIGN', pattern: /\b(?:architecture|architect|interior design|home design|house tour|garden|decoration|decor|townhouse|furniture|renovation)\b/iu },
  { domain: 'AI_RESEARCH', pattern: /\b(?:artificial intelligence|ai research|machine learning|deep learning|neural network|physicist|science|scientist|quantum|robot|simulation|technology|tech review|unboxing)\b/iu },
  { domain: 'GAMING_GAMBLING', pattern: /\b(?:gaming|gameplay|fortnite|minecraft|roulette|casino|betting|poker|blackjack|slot|gambling|esports)\b/iu },
  { domain: 'ANIME_ENTERTAINMENT', pattern: /\b(?:anime|manga|manhwa|recap|movie|film|music|song|dance|vlog|prank|celebrity|trailer)\b/iu },
  { domain: 'AUTOMOTIVE', pattern: /\b(?:car|cars|vehicle|ev|tire|tires|engine|motorsport|automotive|truck|suv)\b/iu },
  { domain: 'CHILDREN_LEARNING', pattern: /\b(?:toddler|baby|nursery rhymes|kids learning|preschool|children.s songs)\b/iu },
];

/**
 * A rejection is allowed only when no strong trading/finance context exists
 * anywhere in the creator evidence. This guard intentionally includes finance
 * and investing terms so finance-adjacent channels are never deterministically
 * rejected.
 */
const TRADING_FINANCE_GUARD = /\b(?:technical\s*analysis|price\s*action|market\s*analysis|market\s*structure|order\s*flow|volume\s*profile|risk\s*management|trade\s*setup|trade\s*journal|trade\s*analysis|trading\s*analysis|back\s*test|backtest|live\s*trad(?:e|ing)|day\s*trad(?:e|ing)|swing\s*trad(?:e|ing)|scalp(?:ing)?|prop\s*firm|funded\s*trader|trading\s*(?:strategy|education|signals?|course|system)|stock\s*(?:market|trading)|share\s*market|equity\s*market|forex(?:\s*(?:trading|market))?|futures?\s*(?:trading|market)|options?\s*(?:trading|market)|crypto\s*trading|bitcoin|btc|ethereum|eth|nasdaq|s&p\s*500|sp500|xauusd|xagusd|eurusd|gbpusd|usdjpy|audusd|usdcad|usdchf|nzdusd|nifty|bank\s*nifty|sensex|dax|cac\s*40|ftse\s*100|nikkei|trader|trading|invest(?:ing|or|ment)?|portfolio|dividend|etf|bourse|finance|financial|wealth|broker|equity|commodit(?:y|ies)|market\s*(?:update|recap|outlook|forecast|crash|news|commentary)|chart\s*analysis|support\s*and\s*resistance|candlestick|moving\s*average|rsi|macd|fibonacci|elliott|wyckoff|pnl|p\s*&\s*l)\b/iu;

const FINANCE_ADJACENT_EVIDENCE = /\b(?:personal finance|invest(?:ing|ment|or|ments)|investir|investissement|etf|dividend|portfolio|retirement|broker|bank(?:ing)?\s+(?:account|app|apps|tips|finance|savings|loan|loans|card|cards|services?)|retail banking|investment banking|money\s+(?:management|tips|mindset|moves|advice)|business\s+(?:news|finance|strategy|ideas|money)|budgeting|budget\s+(?:tips|plan|money)|savings account|wealth|stock market|stock investing|stock trading|stocks and shares|stock portfolio|equity market|equities|bond market|government bonds?|corporate bonds?|treasury bonds?|bond (?:fund|etf|yield)|index fund|mutual fund|real estate|mortgage|insurance|income tax|tax return|tax filing|tax planning|tax bracket|tax refund|bourse|courtier|épargne|assurance[- ]vie|scpi|patrimoine|finances personnelles|inversi[oó]n|bolsa|corredor|ahorro|jubilaci[oó]n|finanzas personales|investieren|b[oö]rse|sparen|altersvorsorge|finanzen)\b/iu;

/**
 * Active trading evidence is execution/analysis language, not merely the
 * existence of a market or an investment. Finance-adjacent creators may use
 * stock-market vocabulary without being trading creators, so a fast-pass
 * requires at least one of these anchors (English patterns + shared
 * multilingual classification packs).
 */
const ACTIVE_TRADING_EVIDENCE = /\b(?:live[\s-]+trad(?:e|ing)|day[\s-]+trad(?:e|ing)|swing[\s-]+trad(?:e|ing)|scalp(?:er|ing)?|intraday|price action|technical analysis|market structure|order[\s-]*flow|order block|fair value gap|fvg|volume profile|support and resistance|risk management|stop[\s-]*loss|take[\s-]*profit|r\s*:\s*r|r\/r|risk[\s-]+to[\s-]+reward|lot\s+size|trade[\s-]+(?:setup|recap|idea|execution|journal|plan|breakdown)|trading\s+(?:strategy|education|course|system|journal|psychology|bot|ea)|stock\s+trading|crypto\s+trading|liquidity[\s-]*(?:pool|sweep)|macd|break\s+of\s+structure|change\s+of\s+character|back[\s-]*test(?:ing)?|backtest(?:ing)?|paper\s+trad(?:e|ing)|tape\s+reading|bookmap|futures?\s*(?:trading|analysis|market|setup)|forex\s*(?:trading|analysis|strategy)|nifty\s*(?:analysis|trading|view|setup|outlook|forecast)|bank\s*nifty|sensex\s*(?:analysis|trading|view)|nas100|us30|us100|us500|spx500|dxy|nq\s*(?:futures|analysis|trading|setup)|gold\s*(?:trading|analysis|forecast|setup)|bitcoin\s*(?:trading|analysis)|btc\s*(?:trading|analysis)|ethereum\s*(?:trading|analysis)|xauusd|xagusd|eurusd|gbpusd|usdjpy|audusd|usdcad|usdchf|nzdusd|candlestick|fibonacci|elliott(?:\s+wave)?|wyckoff|vwap|footprint|chart[\s-]+(?:analysis|setup|pattern|breakdown)|(?:ict|smc)\s+(?:trading|concepts?|model|strategy|trader|analysis)|smart\s+money(?:\s+concepts?)?|prop[\s-]*firm|funded\s+(?:account|challenge|trader)|mt4|mt5|metatrader|tradingview|ninjatrader|tradovate|ftmo|topstep|apex\s+trader)\b/iu;

const LATIN_ONLY_TERM_RE = /^[a-z0-9\s'’./-]+$/i;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type ActiveTermMatcher = { kind: 'regex'; regex: RegExp } | { kind: 'substring'; term: string };

const MULTILINGUAL_ACTIVE_MATCHERS: ActiveTermMatcher[] = [...new Set(
  Object.values(MULTILINGUAL_CLASSIFICATION_PACKS)
    .flatMap(pack => [...pack.executionTerms, ...pack.educationalTerms])
    .map(term => term.trim().toLocaleLowerCase('und'))
    .filter(term => term.length >= 2),
)].map(term => (
  LATIN_ONLY_TERM_RE.test(term)
    ? { kind: 'regex', regex: new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(term)}(?![\\p{L}\\p{N}_])`, 'iu') }
    : { kind: 'substring', term }
));

const RAW_URL_RE = /(?:https?:\/\/|www\.)\S+/giu;
const EMAIL_RE = /\b[\w.+-]+@[\w.-]+\.\w+\b/giu;
const HASHTAG_RE = /#[^\s#]+/gu;
// Strip only explicit disclaimer clauses/phrases so period-less single-line bios
// containing "NFA", "DYOR", or "educational purposes only" keep surrounding text.
const DISCLAIMER_NOISE_RE = /(?:(?:disclaimer|risk\s*warning|avertissement\s+(?:sur\s+les\s+)?risques|risikohinweis|aviso\s+de\s+riesgo)\s*:\s*[^.;!?\n]{0,120}(?:[.;!?]|$)|(?:免责声明|免責事項|إخلاء\s+المسؤولية|تحذير\s+المخاطر)\s*[:：]?\s*[^。.;!?\n]{0,80}(?:[。.;!?]|$)|\bnot\s+financial\s+advice\b|\bnfa\b|\bdyor\b|\b(?:for\s+)?educational\s+purposes?\s+only\b|\bfor\s+informational\s+purposes(?:\s+only)?\b|\btrading\s+(?:involves?|carries?)\s+(?:significant\s+|substantial\s+|high\s+)?risk(?:\s+of\s+(?:loss|losing\s+money))?\b|\bpast\s+performance\s+(?:is\s+not|does\s+not)(?:\s+(?:indicative|a\s+guarantee)\s+of\s+future\s+results?)?\b|ceci\s+n['’]est\s+pas\s+un\s+conseil(?:\s+financier)?|keine\s+anlageberatung|no\s+es\s+asesor[ií]a\s+financiera|投資は自己責任)/giu;
const COMMERCIAL_BIO_CUE_RE = /\b(?:official\s+(?:youtube\s+)?channel|regulated\s+\w*\s*broker|raw\s+spreads?|1:\d{2,4}\s+leverage|high\s+leverage|trading\s+leverage|up\s+to\s+\d+x\s+leverage|margin\s+and\s+leverage|deposit\s+bonus|discount\s+code|use\s+code|affiliate|af_siteid|funding\s+up\s+to|prop\s*firm\s+reviews?|broker(?:age)?|signal\s+provider|vip\s+(?:group|signals?|telegram)|free\s+signals?|guaranteed\s+profit|no\s+loss|zero\s+loss|flipping\s+\$?\d+|telegram\s+(?:channel|group|vip|signals?)|whatsapp\s+(?:group|vip|signals?|channel)|join\s+(?:our\s+)?(?:free\s+)?(?:telegram|whatsapp))\b|t\.me\/|wa\.me\//iu;

/**
 * Strip hashtags, URLs, emails, and multilingual disclaimer/risk-warning blocks
 * for lexical matching only. Raw URLs and commercial bio cues remain intact
 * on `AdmissionEvidence` and via `extractRawUrlDomainsAndCommercialCues`.
 */
export function stripLexicalNoise(value: string): string {
  return String(value || '')
    .replace(RAW_URL_RE, ' ')
    .replace(EMAIL_RE, ' ')
    .replace(HASHTAG_RE, ' ')
    .replace(DISCLAIMER_NOISE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Preserve raw URL domains and commercial bio cues before lexical stripping so
 * downstream classifiers (e.g., v13) retain broker/affiliate/vendor signals.
 */
export function extractRawUrlDomainsAndCommercialCues(evidence: {
  channelName?: string;
  description?: string;
  links?: string[];
}): { urlDomains: string[]; hasCommercialBioCue: boolean; commercialCueMatches: string[] } {
  const rawBio = `${evidence.channelName || ''}\n${evidence.description || ''}`;
  const urlCandidates = [
    ...(evidence.links || []),
    ...(rawBio.match(RAW_URL_RE) || []),
  ];
  const domains = new Set<string>();
  for (const raw of urlCandidates) {
    try {
      const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      const host = new URL(normalized).hostname.toLowerCase().replace(/^www\./, '');
      if (host && host.includes('.')) domains.add(host);
    } catch {
      // Ignore malformed URLs in creator text.
    }
  }
  const cueMatches = rawBio.match(new RegExp(COMMERCIAL_BIO_CUE_RE.source, 'giu')) || [];
  return {
    urlDomains: [...domains],
    hasCommercialBioCue: cueMatches.length > 0,
    commercialCueMatches: [...new Set(cueMatches.map(m => m.toLowerCase()))],
  };
}

export function hasActiveTradingEvidence(text: string): boolean {
  const cleaned = stripLexicalNoise(text);
  if (!cleaned) return false;
  if (ACTIVE_TRADING_EVIDENCE.test(cleaned)) return true;
  const lowered = cleaned.toLocaleLowerCase('und');
  return MULTILINGUAL_ACTIVE_MATCHERS.some(matcher => (
    matcher.kind === 'regex' ? matcher.regex.test(cleaned) : lowered.includes(matcher.term)
  ));
}

export function isFinanceAdjacentWithoutActiveTrading(text: string): boolean {
  const financeText = String(text || '')
    .replace(RAW_URL_RE, ' ')
    .replace(EMAIL_RE, ' ')
    .replace(HASHTAG_RE, ' ');
  return FINANCE_ADJACENT_EVIDENCE.test(financeText) && !hasActiveTradingEvidence(text);
}

/**
 * Channel-level finance-adjacent guard: when finance-adjacent vocabulary appears
 * anywhere in cleaned channel evidence (including playlists), do not let a single
 * stray active-trading mention in the bio or one video clear the deferral. Require
 * substantive active-trading evidence across recent videos (or unambiguous bio
 * evidence when no videos exist).
 */
export function hasChannelFinanceAdjacentWithoutDecisiveActiveTrading(evidence: AdmissionEvidence): boolean {
  const playlistText = (evidence.playlists || [])
    .flatMap(playlist => [playlist.name, playlist.description || ''])
    .join('\n');
  const fullEvidenceText = `${evidence.channelName}\n${evidence.description}\n${evidence.links.join('\n')}\n${playlistText}\n${evidence.videos.map(video => `${video.title}\n${video.description}`).join('\n')}`;
  const cleaned = stripLexicalNoise(fullEvidenceText);
  if (!FINANCE_ADJACENT_EVIDENCE.test(cleaned)) return false;
  if (evidence.videos.length === 0) {
    return !hasActiveTradingEvidence(`${evidence.channelName}\n${evidence.description}`);
  }
  const { strongCount, strongShare } = videoStrongTradingShare(evidence);
  return strongCount < 2 || strongShare < 0.35;
}

export function evidenceToInput(
  evidence: AdmissionEvidence,
  attribution?: { jobId?: string; runId?: string },
): RawChannelInput {
  return {
    channel_id: evidence.channelId,
    // Observability-only: admission jobs previously left provider ledger rows
    // unattributed (no job_id), hiding most inline semantic spend.
    ...(attribution?.jobId ? { job_id: attribution.jobId } : {}),
    ...(attribution?.runId ? { run_id: attribution.runId } : {}),
    channel_name: evidence.channelName,
    description: evidence.description,
    // The target country is retrieval context, not creator evidence. Using it
    // as the creator country would apply the wrong regional knowledge pack.
    country: evidence.country || 'UNKNOWN',
    external_links: evidence.links,
    videos: evidence.videos.map(video => ({
      title: video.title,
      description: video.description,
      published_at: video.publishedAt,
    })),
    video_titles: evidence.videos.map(video => video.title),
    video_descriptions: evidence.videos.map(video => video.description),
    videoDescriptionsAuthoritative: true,
    playlists: evidence.playlists,
    detected_languages: evidence.declaredLanguage
      ? [{ language: evidence.declaredLanguage }]
      : undefined,
    enrichment_stage: evidence.evidenceStage || 1,
    channelBioAuthoritative: evidence.evidenceCoverage === 'COMPLETE' && Boolean(evidence.description),
    topic_details: evidence.topics,
  };
}

function citationFieldText(
  evidence: AdmissionEvidence,
  field: string,
  index?: number,
): string | null {
  switch (field) {
    case 'channel_bio':
      return evidence.description || '';
    case 'channel_title':
      return evidence.channelName || '';
    case 'video_title':
      return typeof index === 'number' ? evidence.videos[index]?.title ?? null : null;
    case 'video_description':
      return typeof index === 'number' ? evidence.videos[index]?.description ?? null : null;
    case 'playlist_name':
      return typeof index === 'number' ? (evidence.playlists || [])[index]?.name ?? null : null;
    case 'playlist_description':
      return typeof index === 'number' ? (evidence.playlists || [])[index]?.description ?? null : null;
    case 'external_link_domain':
    case 'external_link_label':
      return typeof index === 'number' ? evidence.links[index] ?? null : (evidence.links[0] ?? null);
    default:
      return null;
  }
}

function exactQuote(text: string, term: string): string | null {
  if (!text || !term) return null;
  const index = text.toLocaleLowerCase().indexOf(term.toLocaleLowerCase());
  return index >= 0 ? text.slice(index, index + term.length) : null;
}

function citationTerms(matchedTerm: string): string[] {
  return matchedTerm
    .split(/[,;]/)
    .map(term => term.trim())
    .filter(term => term.length >= 4 && !/^\d|videos?\s+matching|\bterms?\b$/iu.test(term));
}

function citationFromEvidenceItem(
  evidence: AdmissionEvidence,
  item: VerificationDecision['positiveEvidence'][number],
): SemanticCitation | null {
  const terms = citationTerms(String(item.provenance?.matchedTerm || ''));
  if (!terms.length && !item.provenance?.semantic) return null;
  for (const fieldRef of item.provenance?.fields || []) {
    if (fieldRef.field === 'external_link_domain' || fieldRef.field === 'external_link_label') {
      for (const link of evidence.links) {
        for (const term of terms) {
          const quote = exactQuote(link, term);
          if (quote) return { field: 'link', quote, supports: 'TRADING' };
        }
      }
      if (item.provenance?.semantic) {
        const link = typeof fieldRef.index === 'number' ? evidence.links[fieldRef.index] : evidence.links[0];
        if (link) return { field: 'link', index: fieldRef.index, quote: link.slice(0, 240), supports: 'TRADING' };
      }
      continue;
    }
    const text = citationFieldText(evidence, fieldRef.field, fieldRef.index);
    if (text == null) continue;
    for (const term of terms) {
      const quote = exactQuote(text, term);
      if (!quote) continue;
      const field = fieldRef.field === 'channel_bio' ? 'bio'
        : fieldRef.field === 'channel_title' ? 'channel_name'
          : fieldRef.field as SemanticCitation['field'];
      return { field, index: fieldRef.index, quote, supports: 'TRADING' };
    }
    // A governed semantic verdict cites fields directly; its concepts are
    // explanatory, not guaranteed verbatim strings. The cited field text is
    // the source-anchored quote.
    if (item.provenance?.semantic && text.trim()) {
      const field = fieldRef.field === 'channel_bio' ? 'bio'
        : fieldRef.field === 'channel_title' ? 'channel_name'
          : fieldRef.field as SemanticCitation['field'];
      return { field, index: fieldRef.index, quote: text.trim().slice(0, 240), supports: 'TRADING' };
    }
  }
  return null;
}

export function tradingCitations(evidence: AdmissionEvidence, decision: VerificationDecision): SemanticCitation[] {
  const citations: SemanticCitation[] = [];
  for (const item of decision.positiveEvidence) {
    const citation = citationFromEvidenceItem(evidence, item);
    if (citation && !citations.some(existing => existing.field === citation.field && existing.index === citation.index && existing.quote === citation.quote)) {
      citations.push(citation);
    }
  }
  return citations.slice(0, 15);
}

/**
 * Map a semantic non-relevant verdict's cited fields onto the admission
 * evidence snapshot. The admission boundary must never persist an uncited
 * rejection: every returned quote resolves to a supplied creator field.
 */
export function unrelatedCitations(evidence: AdmissionEvidence, decision: VerificationDecision): SemanticCitation[] {
  const citations: SemanticCitation[] = [];
  for (const item of decision.negativeEvidence) {
    for (const fieldRef of item.provenance?.fields || []) {
      const text = citationFieldText(evidence, fieldRef.field, fieldRef.index);
      if (!text || !text.trim()) continue;
      const quote = text.trim().slice(0, 240);
      const field = fieldRef.field === 'channel_bio' ? 'bio'
        : fieldRef.field === 'channel_title' ? 'channel_name'
          : fieldRef.field === 'external_link_domain' || fieldRef.field === 'external_link_label' ? 'link'
            : fieldRef.field;
      if (!['bio', 'channel_name', 'video_title', 'video_description', 'playlist_name', 'playlist_description', 'link'].includes(field)) continue;
      if (citations.some(existing => existing.field === field && existing.index === fieldRef.index && existing.quote === quote)) continue;
      citations.push({ field: field as SemanticCitation['field'], index: fieldRef.index, quote, supports: 'UNRELATED' });
      if (citations.length >= 4) return citations;
    }
  }
  return citations;
}


/**
 * The category precision guard can convert a positive first pass into a
 * non-relevant category without appending a negative evidence item. Keep the
 * rejection auditable by citing the strongest supplied creator field.
 */
export function categoryFallbackCitations(evidence: AdmissionEvidence): SemanticCitation[] {
  const candidates: SemanticCitation[] = [];
  if (hasMeaningfulCreatorText(evidence.description)) {
    candidates.push({ field: 'bio', quote: evidence.description.trim().slice(0, 240), supports: 'UNRELATED' });
  }
  for (let index = 0; index < evidence.videos.length; index += 1) {
    const video = evidence.videos[index];
    if (hasMeaningfulCreatorText(video.title)) {
      candidates.push({ field: 'video_title', index, quote: video.title.trim().slice(0, 240), supports: 'UNRELATED' });
    } else if (hasMeaningfulCreatorText(video.description)) {
      candidates.push({ field: 'video_description', index, quote: video.description.trim().slice(0, 240), supports: 'UNRELATED' });
    }
  }
  for (const playlist of evidence.playlists || []) {
    if (hasMeaningfulCreatorText(playlist.name)) {
      candidates.push({ field: 'playlist_name', index: (evidence.playlists || []).indexOf(playlist), quote: playlist.name.trim().slice(0, 240), supports: 'UNRELATED' });
    }
  }
  if (hasMeaningfulCreatorText(evidence.channelName)) {
    candidates.push({ field: 'channel_name', quote: evidence.channelName.trim().slice(0, 240), supports: 'UNRELATED' });
  }
  return candidates.slice(0, 2);
}

interface RejectSource {
  /** Independence key: the bio or one video. Title and description of the
   * same video are one creator-owned source, matching the policy citation
   * independence rule. */
  key: string;
  field: SemanticCitation['field'];
  index?: number;
  text: string;
}

function rejectSources(evidence: AdmissionEvidence): RejectSource[] {
  const sources: RejectSource[] = [
    { key: 'bio', field: 'bio', text: evidence.description || '' },
  ];
  evidence.videos.forEach((video, index) => {
    sources.push(
      { key: `video:${index}`, field: 'video_title', index, text: video.title || '' },
      { key: `video:${index}`, field: 'video_description', index, text: video.description || '' },
    );
  });
  return sources.filter(source => source.text.trim().length > 0);
}

function matchingQuote(text: string, pattern: RegExp): string | null {
  const match = pattern.exec(text);
  if (!match || match.index === undefined) return null;
  const start = Math.max(0, match.index - 60);
  const end = Math.min(text.length, match.index + match[0].length + 60);
  return text.slice(start, end).trim();
}

/**
 * Strict deterministic rejection. This is deliberately conservative: it
 * rejects only a single high-specificity unrelated domain supported by at
 * least three matches across two independent sources, with no trading or
 * finance context anywhere in the evidence.
 */
export function evaluateStrictRejection(evidence: AdmissionEvidence): {
  domain: string;
  citations: SemanticCitation[];
  reasonCodes: string[];
} | null {
  const sources = rejectSources(evidence);
  const fullText = sources.map(source => source.text).join('\n');
  // Include the channel name and links, and use the shared multilingual
  // trading-anchor detector so a native-language trading creator is never
  // rejected because the English lexical guard missed its terminology.
  const guardText = `${evidence.channelName}\n${evidence.links.join('\n')}\n${fullText}`;
  if (TRADING_FINANCE_GUARD.test(guardText) || hasTradingAnchor(guardText)) return null;
  // Finance-adjacent creators (insurance, budgeting, savings, economics, etc.)
  // must reach the pre-catalog classifier. Strict rejection is only for
  // clearly non-financial domains.
  if (isFinanceAdjacentWithoutActiveTrading(guardText)) return null;

  let best: { domain: string; total: number; matches: Array<{ source: RejectSource; quote: string }> } | null = null;
  for (const { domain, pattern } of REJECT_DOMAINS) {
    const matches: Array<{ source: RejectSource; quote: string }> = [];
    let total = 0;
    for (const source of sources) {
      const matcher = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
      const count = [...source.text.matchAll(matcher)].length;
      if (count === 0) continue;
      total += count;
      const quote = matchingQuote(source.text, new RegExp(pattern.source, pattern.flags));
      if (quote) matches.push({ source, quote });
    }
    // Two independent creator-owned sources are mandatory. Multiple title and
    // description matches from one video stay one source.
    if (new Set(matches.map(match => match.source.key)).size < 2 || total < 3) continue;
    if (!best || total > best.total) best = { domain, total, matches };
  }
  if (!best) return null;

  const citations: SemanticCitation[] = [];
  const usedSources = new Set<string>();
  for (const match of best.matches) {
    if (usedSources.has(match.source.key)) continue;
    usedSources.add(match.source.key);
    citations.push({
      field: match.source.field,
      index: match.source.index,
      quote: match.quote,
      supports: 'UNRELATED',
    });
    if (citations.length === 2) break;
  }
  if (citations.length < 2) return null;
  return {
    domain: best.domain,
    citations,
    reasonCodes: ['DETERMINISTIC_REJECTION', `DOMAIN_${best.domain}`, 'STRICT_REJECTION_TWO_SOURCE_THRESHOLD'],
  };
}

/**
 * Decide whether a deterministic trading result is concentrated enough for a
 * high-precision fast pass. A creator-owned trading anchor is sufficient; a
 * generic creator needs at least three trading videos and 40% of the sample.
 * This prevents a music/lifestyle channel with a few trading uploads from
 * bypassing the semantic judge.
 */
const CREATOR_TRADING_SIGNAL = /\b(?:trades?|trader|trading|fx|forex|futures?|options?|stocks?|equit(?:y|ies)|invest(?:ing|or|ment|issements?|ir)?|portfolios?|dividends?|etfs?|nq|mnq|nasdaq|s&p|xauusd|xagusd|btc|bitcoin|crypto|pips?|scalp(?:er|ing)?|bookmap|volume\s*profile|order\s*flow|metatrader|watchlist|securities|bourse|courtier|financ(?:e|ial|ière)|wealth|証券|投资|株|주식|بورس|سرمایه)\b/iu;

function creatorSignalsTrading(evidence: AdmissionEvidence): boolean {
  const text = `${evidence.channelName}\n${evidence.description}`;
  return hasTradingAnchor(text) || CREATOR_TRADING_SIGNAL.test(text);
}

/**
 * Measure the share of recent videos carrying substantive, non-hashtag,
 * non-URL, non-disclaimer active-trading execution/education evidence.
 */
export function videoStrongTradingShare(evidence: AdmissionEvidence): {
  strongCount: number;
  strongShare: number;
  totalVideos: number;
} {
  const totalVideos = evidence.videos.length;
  if (totalVideos === 0) return { strongCount: 0, strongShare: 0, totalVideos: 0 };
  let strongCount = 0;
  for (const video of evidence.videos) {
    const cleaned = stripLexicalNoise(`${video.title || ''} ${video.description || ''}`);
    if (cleaned && hasActiveTradingEvidence(cleaned)) strongCount += 1;
  }
  return {
    strongCount,
    strongShare: strongCount / totalVideos,
    totalVideos,
  };
}

/**
 * Detect channels whose name/bio signals trading while recent videos lack
 * substantive trading execution evidence (e.g. gaming/chess/music channels with
 * a trading bio or hashtag spam).
 */
export function hasBioOnlyTradingMismatch(
  evidence: AdmissionEvidence,
  anyTradingVideoCount: number,
): boolean {
  if (evidence.videos.length < 3) return false;
  if (!creatorSignalsTrading(evidence)) return false;
  const { strongCount, strongShare } = videoStrongTradingShare(evidence);
  const anyShare = anyTradingVideoCount / evidence.videos.length;
  return strongShare < 0.2 && (strongCount < 2 || anyShare < 0.35);
}

export function hasDecisiveTradingShare(
  evidence: AdmissionEvidence,
  citations: SemanticCitation[],
  tradingVideoIndexes?: Set<number>,
): boolean {
  const indexes = tradingVideoIndexes || new Set(citations
    .filter(citation => citation.field === 'video_title' || citation.field === 'video_description')
    .map(citation => citation.index)
    .filter((index): index is number => typeof index === 'number'));
  // A trading bio/title cannot confirm a channel whose recent uploads are
  // unrelated. When a creator-owned video sample exists, the fast pass needs
  // substantive video support. Keyword-only TERMINOLOGY and the whole-sample
  // consistency item are excluded: hashtags like #tjrtrades must not turn a
  // GTA clip feed into a trading channel.
  if (evidence.videos.length === 0) return creatorSignalsTrading(evidence);
  const minimum = 3;
  const tradingVideoShare = indexes.size / evidence.videos.length;
  if (indexes.size < minimum || tradingVideoShare < 0.4) return false;
  // Tightened v_strong_t_share guard: block fast-pass when creator bio/name
  // claims trading (or recent videos only carry generic keywords/hashtags)
  // without substantive non-hashtag execution evidence in recent videos.
  if (hasBioOnlyTradingMismatch(evidence, indexes.size)) return false;
  const { strongCount, strongShare } = videoStrongTradingShare(evidence);
  return strongCount >= 2 && strongShare >= 0.2;
}

function withoutHashtagsAndUrls(value: string): string {
  return value.replace(/#[^\s#]+/gu, ' ').replace(/\b(?:(?:https?:)?\/\/|www\.)\S+/giu, ' ');
}

/**
 * Count every video the deterministic classifier cited, before the audit
 * citation list is shortened for persistence. Repeated trading instruments
 * can otherwise collapse to the first video and undercount the share.
 */
export function decisionTradingVideoIndexes(
  decision: VerificationDecision,
  evidence: AdmissionEvidence,
): Set<number> {
  const indexes = new Set<number>();
  for (const item of decision.positiveEvidence) {
    // The consistency item lists the whole sample, including videos without a
    // trading match. Counting it would report a false 100% trading share.
    if (item.category === 'MULTI_VIDEO_CONSISTENCY') continue;
    for (const fieldRef of item.provenance?.fields || []) {
      if ((fieldRef.field === 'video_title' || fieldRef.field === 'video_description')
        && typeof fieldRef.index === 'number') {
        // A hashtag such as #tjrtrades is not substantive trading content.
        // Keep the index only when at least one matched term appears outside
        // hashtags/URLs in that video's title or description. This applies to
        // terminology and any other category that carries a video field.
        const video = evidence.videos[fieldRef.index];
        const rawMatches = item.rawMatches || [];
        if (rawMatches.length > 0) {
          const text = withoutHashtagsAndUrls(`${video?.title || ''} ${video?.description || ''}`).toLocaleLowerCase('und');
          const substantive = rawMatches.some(match => {
            const term = String(match || '').trim().toLocaleLowerCase('und');
            return term.length >= 3 && text.includes(term);
          });
          if (!substantive) continue;
        }
        indexes.add(fieldRef.index);
      }
    }
  }
  return indexes;
}


/**
 * Auto-generated YouTube music "- Topic" channels are platform-created
 * artifacts, not creator-owned trading evidence. topicDetails is platform
 * metadata (never positive evidence), but it is safe as negative routing when
 * combined with the generated name/bio and the absence of any trading anchor.
 */
function evaluateAutoGeneratedMusicTopicRejection(evidence: AdmissionEvidence): {
  domain: string; citations: SemanticCitation[]; reasonCodes: string[];
} | null {
  const topics = (evidence.topics || []).join(' ');
  const musicTopic = /\/m\/04rlf\b|\bmusic\b|\bentertainment\b/i.test(topics);
  if (!musicTopic) return null;
  const autoName = /-\s*topic\b/i.test(evidence.channelName);
  const autoBio = /auto-generated by youtube|provided to youtube by/i.test(evidence.description);
  if (!autoName && !autoBio) return null;
  const fullText = [
    evidence.channelName,
    evidence.description,
    ...evidence.links,
    ...(evidence.playlists || []).flatMap(playlist => [playlist.name, playlist.description || '']),
    ...evidence.videos.flatMap(video => [video.title, video.description]),
  ].join('\n');
  if (TRADING_FINANCE_GUARD.test(fullText) || hasTradingAnchor(fullText)) return null;
  const citation: SemanticCitation = autoBio
    ? { field: 'bio', quote: evidence.description.trim().slice(0, 240), supports: 'UNRELATED' }
    : { field: 'channel_name', quote: evidence.channelName.trim().slice(0, 240), supports: 'UNRELATED' };
  return {
    domain: 'MUSIC',
    citations: [citation],
    reasonCodes: ['DETERMINISTIC_REJECTION', 'DOMAIN_MUSIC', 'AUTOGENERATED_MUSIC_TOPIC'],
  };
}

export async function evaluateDeterministicAdmission(evidence: AdmissionEvidence): Promise<DeterministicAdmissionResult> {
  const decision = await verifyChannelTradingRelevance(evidenceToInput(evidence), { semanticMode: 'OFF' });
  const videoTexts = evidence.videos.map(video => `${video.title}\n${video.description}`.trim());
  const corroboration = decision.stagedClassification?.stages.find(stage => stage.stage === 'CORROBORATION');
  const routing = resolveClassificationRouting(decision, {
    independentEvidence: corroboration?.disposition === 'PASS',
    videoTexts,
    mode: 'ACTIVE',
  });

  let passWithoutCitations = false;
  let passBlockedByFinanceAdjacency = false;
  let passBlockedByMinorityTrading = false;
  let passBlockedByBioOnlyMismatch = false;
  const financeAdjacentOnly = hasChannelFinanceAdjacentWithoutDecisiveActiveTrading(evidence);
  if (routing.route === 'DETERMINISTIC_TRADING'
    && decision.status === 'TRADING_CONFIRMED'
    && decision.evidenceCollection.sufficiency === 'SUFFICIENT') {
    const citations = tradingCitations(evidence, decision);
    // A fast pass is a high-precision shortcut. Require either a trading
    // anchor in the creator-owned name/bio, or trading evidence spread across
    // a substantial share of recent videos. Three trading uploads on an
    // otherwise music/lifestyle channel are not decisive.
    const videoIndexes = decisionTradingVideoIndexes(decision, evidence);
    const bioMismatch = hasBioOnlyTradingMismatch(evidence, videoIndexes.size);
    const decisiveTradingShare = hasDecisiveTradingShare(evidence, citations, videoIndexes);
    if (citations.length > 0 && !financeAdjacentOnly && decisiveTradingShare) {
      const judgment: SemanticJudgment = {
        mainSubject: 'TRADING',
        tradingFocus: decision.confidenceScore,
        unrelatedDomains: [],
        incidentalTradingMentions: [],
        citations,
        explanation: 'Deterministic #618 classifier found decisive trading evidence.',
        model: 'deterministic-first-v1',
      };
      return {
        outcome: 'PASS',
        route: routing.route,
        confidence: decision.confidenceScore,
        reasonCodes: ['DETERMINISTIC_FAST_PASS', ...routing.reasonCodes],
        citations,
        judgment,
        priority: 10,
      };
    }
    // A decisive score without a source-anchored citation is not auditable
    // enough for admission. Let the semantic judge review it instead.
    if (citations.length === 0) passWithoutCitations = true;
    // Finance-adjacent creators must reach downstream classification rather
    // than bypass it with a deterministic trading fast-pass.
    if (financeAdjacentOnly) passBlockedByFinanceAdjacency = true;
    if (!decisiveTradingShare) passBlockedByMinorityTrading = true;
    if (bioMismatch) passBlockedByBioOnlyMismatch = true;
  }

  if (routing.route === 'DETERMINISTIC_TRADING'
    && decision.status === 'TRADING_CONFIRMED'
    && decision.evidenceCollection.sufficiency === 'SUFFICIENT') {
    // A confirmed trading classifier result blocked from the fast path by
    // recent-content support must not fall through to terminal unrelated
    // rejection. It is ambiguous, not unrelated; the full AI judge decides.
    return {
      outcome: 'AMBIGUOUS',
      route: routing.route,
      confidence: decision.confidenceScore,
      reasonCodes: [
        'DETERMINISTIC_FAST_PASS_BLOCKED',
        ...(passWithoutCitations ? ['DETERMINISTIC_PASS_WITHOUT_CITATIONS'] : []),
        ...(passBlockedByMinorityTrading ? ['DETERMINISTIC_TRADING_MINORITY'] : []),
        ...(passBlockedByBioOnlyMismatch ? ['DETERMINISTIC_BIO_ONLY_MISMATCH'] : []),
        ...routing.reasonCodes,
      ],
      citations: [],
      priority: 10,
    };
  }
  const autoGeneratedMusic = evaluateAutoGeneratedMusicTopicRejection(evidence);
  if (autoGeneratedMusic) {
    return {
      outcome: 'REJECT',
      route: 'DETERMINISTIC_REJECTION',
      confidence: 100,
      reasonCodes: autoGeneratedMusic.reasonCodes,
      citations: autoGeneratedMusic.citations,
      judgment: {
        mainSubject: 'UNRELATED',
        tradingFocus: 0,
        unrelatedDomains: [{ domain: autoGeneratedMusic.domain, confidence: 1 }],
        incidentalTradingMentions: [],
        citations: autoGeneratedMusic.citations,
        explanation: 'Auto-generated YouTube music Topic channel with no trading evidence.',
        model: 'deterministic-first-v1',
      },
      priority: 30,
    };
  }
  const rejection = evaluateStrictRejection(evidence);
  if (rejection) {
    const judgment: SemanticJudgment = {
      mainSubject: 'UNRELATED',
      tradingFocus: 0,
      unrelatedDomains: [{ domain: rejection.domain, confidence: 1 }],
      incidentalTradingMentions: [],
      citations: rejection.citations,
      explanation: `Deterministic strict rejection: ${rejection.domain} evidence across independent sources.`,
      model: 'deterministic-first-v1',
    };
    return {
      outcome: 'REJECT',
      route: 'DETERMINISTIC_REJECTION',
      confidence: 100,
      reasonCodes: rejection.reasonCodes,
      citations: rejection.citations,
      judgment,
      priority: 30,
    };
  }

  return {
    outcome: 'AMBIGUOUS',
    route: routing.route,
    confidence: decision.confidenceScore,
    reasonCodes: [
      ...(passWithoutCitations ? ['DETERMINISTIC_PASS_WITHOUT_CITATIONS'] : []),
      ...(passBlockedByFinanceAdjacency ? ['FINANCE_ADJACENT_DEFERRED_TO_DOWNSTREAM'] : []),
      ...(passBlockedByMinorityTrading ? ['DETERMINISTIC_TRADING_MINORITY'] : []),
      'DETERMINISTIC_AMBIGUOUS',
      ...routing.reasonCodes,
    ],
    citations: [],
    priority: decision.status === 'TRADING_CONFIRMED' ? 10 : 20,
  };
}
