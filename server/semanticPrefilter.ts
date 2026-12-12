import type { RawChannelInput } from './evidenceEngine/types';
import { creatorOwnedEvidenceCorpus } from './evidenceEngine/canonicalEvidencePlane';

/**
 * Phase 4 deterministic semantic prefilter.
 *
 * Purpose: avoid spending semantic-provider quota on creator surfaces that
 * are obviously unrelated to trading. This is a cheap routing firewall, not
 * evidence: a withheld channel still runs the deterministic providers and the
 * normal decision policy. Only the *semantic* call is skipped, and only in
 * `enforce` mode.
 *
 * Rollout is shadow-first:
 *   - `off`     — never evaluate.
 *   - `shadow`  — evaluate and count, always classify (default).
 *   - `enforce` — a WITHHOLD decision makes semantic providers NOT_APPLICABLE.
 *
 * The policy is deliberately precision-first. Any finance/trading signal
 * suppresses withholding, so a dormant or low-audience trading educator is
 * still classified. The finance veto scans every model-facing evidence field
 * at full length; the 4,000-character projection limit only applies to the
 * unrelated-domain heuristic, never to the veto.
 */
export const SEMANTIC_PREFILTER_POLICY_VERSION = 'semantic-prefilter-v3';

export type SemanticPrefilterDisposition = 'CLASSIFY' | 'WITHHOLD_SEMANTIC';
export type SemanticPrefilterMode = 'off' | 'shadow' | 'enforce';

export interface SemanticPrefilterInput {
  channelName?: string;
  description?: string;
  country?: string;
  detectedLanguages?: string[];
  videoTitles?: string[];
  videoDescriptions?: string[];
  playlistNames?: string[];
  playlistDescriptions?: string[];
  externalLinks?: string[];
  externalLinkLabels?: string[];
  transcriptExcerpts?: string[];
  visualEvidence?: string[];
  evidenceCorpus?: string[];
  pinnedComment?: string;
  subscriberCount?: number;
  videoCount?: number;
  latestUploadAt?: string;
  uploadsLast365Days?: number;
}

export interface SemanticPrefilterDecision {
  disposition: SemanticPrefilterDisposition;
  reasonCodes: string[];
  matchedSignals: string[];
  policyVersion: string;
}

/**
 * Finance/trading vocabulary across the production market languages. A single
 * match vetoes withholding. This list intentionally errs broad: one extra
 * semantic call is cheaper than losing a real trading creator.
 *
 * Boundaries are Unicode-aware lookarounds rather than `\b`, because `\b`
 * treats accented letters (for example `marché`) as non-word characters and
 * would silently miss them.
 */
const FINANCE_SIGNALS: Array<[string, RegExp]> = [
  ['TRADING_LITERAL', /(?<![\p{L}\p{N}])(trading|traders?|day\s*trading|swing\s*trading|scalping|forex|fx|futures?|options?|cfd|stocks?|equities|shares?|investing|investor|portfolio|market\s*analysis|technical\s*analysis|price\s*action|order\s*flow|crypto|bitcoin|ethereum|blockchain|prop\s*firm|broker)(?![\p{L}\p{N}])/iu],
  ['SPANISH_PORTUGUESE_FINANCE', /(?<![\p{L}\p{N}])(bolsa|acciones|mercado|inversi[oó]n|inversiones|inversor|divisas|trading|criptomonedas|a[cç][oõ]es|investimento|mercado\s*financeiro)(?![\p{L}\p{N}])/iu],
  ['FRENCH_FINANCE', /(?<![\p{L}\p{N}])(bourse|march[eé]|investissement|investisseur|actions?|devises|trading|analyse\s*technique|crypto)(?![\p{L}\p{N}])/iu],
  ['GERMAN_DUTCH_FINANCE', /(?<![\p{L}\p{N}])(b[oö]rse|aktien?|finanzen|investment|anleger|handel|trading|beleggen|aandelen|beurs|analyse\s*technique)(?![\p{L}\p{N}])/iu],
  ['ITALIAN_FINANCE', /(?<![\p{L}\p{N}])(borsa|azioni|mercato|investimento|investitore|valute|trading|criptovalute)(?![\p{L}\p{N}])/iu],
  ['NORDIC_POLISH_FINANCE', /(?<![\p{L}\p{N}])(b[oø]rs|aktier|investering|marknad|inwestycje|giełda|akcje|rynek|trading)(?![\p{L}\p{N}])/iu],
  ['TURKISH_FINANCE', /(?<![\p{L}\p{N}])(borsa|hisse|hisseler|yatırım|yatirim|döviz|doviz|piyasa|kripto|forex|trading|teknik\s*analiz)(?![\p{L}\p{N}])/iu],
  ['INDONESIAN_MALAY_FINANCE', /(?<![\p{L}\p{N}])(saham|investasi|investor|pasar|kripto|forex|trading|analisis)(?![\p{L}\p{N}])/iu],
  ['THAI_FINANCE', /(หุ้น|การลงทุน|เทรด|ตลาด|คริปโต|ฟอเร็กซ์)/u],
  ['VIETNAMESE_FINANCE', /(?<![\p{L}\p{N}])(chứng\s*khoán|chung\s*khoan|đầu\s*tư|dau\s*tu|giao\s*dịch|giao\s*dich|cổ\s*phiếu|co\s*phieu|tiền\s*điện\s*tử|tien\s*dien\s*tu|forex|trading)(?![\p{L}\p{N}])/iu],
  ['JAPANESE_FINANCE', /(トレード|投資|株式|相場|為替|先物|仮想通貨|テクニカル)/u],
  ['KOREAN_FINANCE', /(주식|투자|트레이딩|선물|외환|코인|차트)/u],
  ['CHINESE_FINANCE', /(股票|投资|交易|期货|外汇|加密货币|技术分析)/u],
  ['ARABIC_FINANCE', /(تداول|أسهم|استثمار|عملات|فوركس|تحليل\s*فني)/u],
  ['CYRILLIC_FINANCE', /(трейдинг|акции|инвестиции|форекс|биржа|криптовалюта)/u],
  ['HINDI_FINANCE', /(ट्रेडिंग|शेयर|निवेश|बाज़ार|क्रिप्टो)/u],
  ['FINANCE_LINK', /(?<![\p{L}\p{N}])(tradingview\.com|forexfactory\.com|myfxbook\.com|broker|propfirm|investing\.com)(?![\p{L}\p{N}])/iu],
];

/**
 * Narrow, trading-specific finance veto (v3). Generic finance words
 * (`investor`, `portfolio`, `money`, `business`) are NOT in this list: in the
 * historical replay they protected consumer-finance and unrelated channels
 * from withholding without protecting real trading creators, who almost
 * always carry instrument/ticker/exchange/method vocabulary. A narrow hit
 * always vetoes withholding; absence of a narrow hit only matters when an
 * explicit unrelated domain (Tier A) or consumer-finance domain (Tier B) is
 * present with sufficient evidence.
 */
export const NARROW_FINANCE_SIGNALS: Array<[string, RegExp]> = [
  ['NARROW_TRADING_LITERAL', /(?<![\p{L}\p{N}])(trading|traders?|day\s*trading|swing\s*trading|market\s*analysis|scalping|forex|futures\s+(contract|trading|market|price)s?|options?\s*(trading|strategy|greeks?)|cfd|derivatives?|short\s*selling|technical\s*analysis|price\s*action|order\s*flow|candlestick|chart\s*patterns?|support\s*(and|&)\s*resistance|trendline|breakout|macd|vwap|bollinger|ichimoku|prop\s*firm|tradingview|live\s*trading|trading\s*signals?|intraday)(?![\p{L}\p{N}])/iu],
  ['NARROW_INSTRUMENTS', /(?<![\p{L}\p{N}])(\$[A-Z]{1,6}\b|[A-Z]{2,5}\s*(USD|USDT|EUR|GBP|JPY)\b|btc\/usdt|eth\/usdt|xauusd|xagusd|eurusd|gbpusd|usdjpy|nifty|banknifty|sensex|nasdaq|nyse|amex|tsx|s&p\s*500|dow\s*jones|ftse|nikkei|hang\s*seng|dax|perpetual\s*futures)(?![\p{L}\p{N}])/iu],
  ['NARROW_MARKET_NOUNS', /(?<![\p{L}\p{N}])(stocks?|equities|cryptocurrency|crypto|bitcoin|ethereum|aktien|börse|beurs|aandelen|acciones|bolsa\s*de\s*valores|akcje|giełda|börs|aktier|hisseler|saham|chứng\s*khoán|cổ\s*phiếu|marché\s*(boursier|financier)|bourse)(?![\p{L}\p{N}])/iu],
  ['NARROW_NONLATIN', /(трейдинг|акции|биржа|форекс|криптовалюта|تداول|أسهم|بورصة|فوركس|تحليل\s*فني|หุ้น|ตลาดหุ้น|เทรด|ฟอเร็กซ์|株式|先物|為替|テクニカル|チャート|주식|선물|외환|차트|코스피|코스닥|股票|期货|外汇|技术分析|炒股|ट्रेडिंग|शेयर)/u],
  ['NARROW_PLATFORM', /(?<![\p{L}\p{N}])(tradingview\.com|forexfactory\.com|myfxbook\.com|investing\.com|binance\.com|bybit\.com)(?![\p{L}\p{N}])/iu],
];

/** Tier-B domains: finance-adjacent creator focus with no narrow market signal. */
const TIER_B_DOMAIN_SIGNALS: Array<[string, RegExp]> = [
  ['CONSUMER_FINANCE', /(?<![\p{L}\p{N}])(budgeting|pay\s*off\s*debt|debt\s*payoff|credit\s*card\s*tips|savings\s*hacks|personal\s*finance|how\s*to\s*save\s*money|finanzas\s*personales|educa[cç][aã]o\s*financeira|presupuesto\s*familiar|ميزانية|الديون|家計|貯金|가계부|빚\s*갚기)(?![\p{L}\p{N}])/iu],
  ['MAKE_MONEY_ONLINE', /(?<![\p{L}\p{N}])(make\s*money\s*online|passive\s*income|side\s*hustle|ganar\s*dinero|como\s*ganhar\s*dinheiro|rendimento\s*extra|在宅ワーク|부업|الربح\s*من\s*الإنترنت)(?![\p{L}\p{N}])/iu],
  ['BUSINESS_NEWS_MARKETING', /(?<![\p{L}\p{N}])(business\s*news|digital\s*marketing|social\s*media\s*marketing|marketing\s*tips|startup\s*advice|entrepreneur\s*tips|noticias\s*de\s*negocios|أخبار\s*اقتصادية)(?![\p{L}\p{N}])/iu],
];

/** Strong unrelated-domain cues. Only a match with no finance signal can withhold. */
export const UNRELATED_DOMAIN_SIGNALS: Array<[string, RegExp]> = [
  ['GAMING', /(?<![\p{L}\p{N}])(gameplay|walkthrough|playthrough|minecraft|roblox|fortnite|valorant|league\s*of\s*legends|gta\s*v|gta\s*5|call\s*of\s*duty|pokemon|pokémon|genshin|esports?|speedrun)(?![\p{L}\p{N}])/iu],
  ['COOKING', /(?<![\p{L}\p{N}])(recipe|recipes|cooking|kitchen|bake|baking|chef|cuisine|mukbang|street\s*food)(?![\p{L}\p{N}])/iu],
  ['MUSIC', /(?<![\p{L}\p{N}])(official\s*music\s*video|music\s*video|official\s*audio|lyrics?|lyric\s*video|album|singer|songwriter|record\s*label|clip\s*officiel|chanson)(?![\p{L}\p{N}])/iu],
  ['BEAUTY_ENTERTAINMENT', /(?<![\p{L}\p{N}])(celebrity\s*gossip|makeup\s*tutorial|beauty\s*vlog|toy\s*review|prank|unboxing)(?![\p{L}\p{N}])/iu],
  ['SPORTS', /(?<![\p{L}\p{N}])(highlights|match\s*replay|full\s*game|nba|nfl|premier\s*league|world\s*cup|football\s*skills)(?![\p{L}\p{N}])/iu],
  ['LIFESTYLE_TRAVEL', /(?<![\p{L}\p{N}])(travel\s*vlog|daily\s*vlog|food\s*vlog|fitness\s*routine|workout\s*plan)(?![\p{L}\p{N}])/iu],
  ['TECH_REVIEW', /(?<![\p{L}\p{N}])(unboxing|iphone\s*review|samsung\s*review|laptop\s*review|gadget\s*review|tech\s*review|開封|언박싱)(?![\p{L}\p{N}])/iu],
  ['COMEDY_ENTERTAINMENT', /(?<![\p{L}\p{N}])(prank|pranks|funny\s*moments|comedy\s*sketch|fail\s*compilation|try\s*not\s*to\s*laugh|pegadinha|broma|お笑い|개그)(?![\p{L}\p{N}])/iu],
  ['ANIME_MANGA', /(?<![\p{L}\p{N}])(anime|manga|アニメ|애니|أنمي)(?![\p{L}\p{N}])/iu],
  ['GENERAL_EDUCATION', /(?<![\p{L}\p{N}])(learn\s*english|english\s*grammar|spanish\s*lessons|math\s*tutorial|history\s*documentary|aprende\s*inglés|englisch\s*lernen|英語学習|영어\s*공부|تعلم\s*الإنجليزية)(?![\p{L}\p{N}])/iu],
  ['RELIGION', /(?<![\p{L}\p{N}])(bible\s*study|sermon|preaching|聖書|説教|설교|성경|خطبة|درس\s*ديني)(?![\p{L}\p{N}])/iu],
  ['PARENTING_FAMILY', /(?<![\p{L}\p{N}])(mom\s*life|parenting\s*tips|baby\s*routine|toddler|family\s*vlog|maternidad|육아|育児|تربية\s*الأطفال)(?![\p{L}\p{N}])/iu],
  ['AUTOMOTIVE', /(?<![\p{L}\p{N}])(car\s*review|car\s*vlog|motorcycle\s*vlog|car\s*meet|drifting|自動車|자동차|سيارة|مراجعة\s*سيارة)(?![\p{L}\p{N}])/iu],
  ['ARABIC_UNRELATED', /(سياحة|سفر|رحلات|طعام|طبخ|مأكولات|رياضة|كرة قدم|موسيقى|أغاني|أزياء|موضة|أغذية)/u],
  ['ROMANCE_UNRELATED', /(?<![\p{L}\p{N}])(tourisme|voyages?|cuisine|recettes?|musique|chanson|football|turismo|viajes?|cocina|recetas?|música|deportes|fútbol|moda|beleza)(?![\p{L}\p{N}])/iu],
  ['GERMAN_UNRELATED', /(?<![\p{L}\p{N}])(tourismus|reisen|kochen|rezept|musik|fußball|modetrends|garten)(?![\p{L}\p{N}])/iu],
  ['ITALIAN_UNRELATED', /(?<![\p{L}\p{N}])(turismo|viaggi|viaggio|cucina|ricette|ricetta|musica|canzone|calcio|moda|bellezza)(?![\p{L}\p{N}])/iu],
  ['DUTCH_UNRELATED', /(?<![\p{L}\p{N}])(toerisme|reizen|koken|recept|muziek|voetbal|tuin)(?![\p{L}\p{N}])/iu],
  ['POLISH_UNRELATED', /(?<![\p{L}\p{N}])(turystyka|podróż|kuchnia|przepis|muzyka|moda|ogród)(?![\p{L}\p{N}])/iu],
  ['NORDIC_UNRELATED', /(?<![\p{L}\p{N}])(turisme|rejser|resor|madlavning|opskrift|musik|fodbold|fotboll|turism)(?![\p{L}\p{N}])/iu],
  ['JAPANESE_UNRELATED', /(旅行|料理|レシピ|音楽|スポーツ|サッカー|ファッション|美容)/u],
  ['KOREAN_UNRELATED', /(여행|요리|레시피|음악|스포츠|축구|패션|뷰티)/u],
  ['CHINESE_UNRELATED', /(旅游|旅行|烹饪|菜谱|音乐|体育|足球|时尚|美容)/u],
  ['RUSSIAN_UNRELATED', /(?<![\p{L}\p{N}])(туризм|путешествия|кулинария|рецепты|музыка|спорт|футбол|мода)/iu],
  ['HINDI_UNRELATED', /(पर्यटन|यात्रा|खाना|व्यंजन|संगीत|खेल|फुटबॉल|फैशन)/u],
  ['TURKISH_UNRELATED', /(?<![\p{L}\p{N}])(turizm|seyahat|yemek|tarif|müzik|spor|futbol|moda)(?![\p{L}\p{N}])/iu],
  ['INDONESIAN_UNRELATED', /(?<![\p{L}\p{N}])(wisata|perjalanan|memasak|resep|musik|olahraga|sepak bola|fesyen)(?![\p{L}\p{N}])/iu],
  ['THAI_UNRELATED', /(ท่องเที่ยว|การเดินทาง|อาหาร|สูตรอาหาร|ดนตรี|กีฬา|ฟุตบอล|แฟชั่น)/u],
  ['VIETNAMESE_UNRELATED', /(?<![\p{L}\p{N}])(du lịch|nấu ăn|âm nhạc|thể thao|bóng đá|thời trang)(?![\p{L}\p{N}])/iu],
  ['PORTUGUESE_UNRELATED', /(?<![\p{L}\p{N}])(turismo|viagens|viagem|cozinha|receitas?|música|esporte|futebol|moda)(?![\p{L}\p{N}])/iu],
  ['DIY_HOME', /(?<![\p{L}\p{N}])(home\s*renovation|interior\s*design\s*tour|house\s*tour|room\s*makeover|리모델링|تجديد\s*منزل)(?![\p{L}\p{N}])/iu],
];

const FINANCE_LANGUAGE_CODES = new Set([
  'en', 'es', 'pt', 'fr', 'de', 'nl', 'it', 'pl', 'sv', 'no', 'nb', 'da', 'fi',
  'ja', 'ko', 'zh', 'cmn', 'ar', 'ru', 'hi', 'tr', 'id', 'ms', 'th', 'vi',
]);

const warnedUnknownPrefilterModes = new Set<string>();

/** Test seam: allows a warning assertion to run more than once per process. */
export function resetSemanticPrefilterWarningsForTests(): void {
  warnedUnknownPrefilterModes.clear();
}

export function semanticPrefilterMode(env: NodeJS.ProcessEnv = process.env): SemanticPrefilterMode {
  const value = String(env.SEMANTIC_PREFILTER_MODE || 'shadow').trim().toLowerCase();
  if (value === 'off' || value === 'enforce' || value === 'shadow') return value;
  // A mistyped rollback value must be visible instead of silently running
  // shadow. Warn once per distinct token so a repeated availability() probe
  // does not flood the log.
  if (!warnedUnknownPrefilterModes.has(value)) {
    warnedUnknownPrefilterModes.add(value);
    console.warn(`[Semantic Prefilter] Unrecognized SEMANTIC_PREFILTER_MODE="${value}"; falling back to "shadow". Supported values are "off", "shadow", "enforce".`);
  }
  return 'shadow';
}

function numeric(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function semanticPrefilterInputFromRaw(input: RawChannelInput): SemanticPrefilterInput {
  const videos = input.videos?.length
    ? input.videos
    : (input.video_titles || []).map((title, index) => ({ title, description: input.video_descriptions?.[index] }));
  return {
    channelName: input.channel_name,
    description: input.description,
    country: input.country,
    detectedLanguages: (input.detected_languages || []).map(language => language.language),
    videoTitles: videos.map(video => video.title),
    videoDescriptions: videos.map(video => video.description || ''),
    playlistNames: input.playlists?.map(playlist => playlist.name) || [],
    playlistDescriptions: input.playlists?.map(playlist => playlist.description || '') || [],
    externalLinks: [
      ...(input.external_links || []),
      ...(input.external_link_details || []).flatMap(link => [link.url, link.domain || '']),
    ],
    externalLinkLabels: (input.external_link_details || []).map(link => link.label || ''),
    transcriptExcerpts: (input.transcript_excerpts || []).map(excerpt => excerpt.text),
    visualEvidence: (input.visual_evidence || []).map(visual => visual.description),
    // Only creator-owned documents are model-facing evidence. Retrieval
    // provenance (`search_match_context`) can contain the trading query that
    // found the channel; scanning it would let an unrelated creator dodge the
    // prefilter that the semantic prompt applies.
    evidenceCorpus: creatorOwnedEvidenceCorpus(input).map(document => document.text),
    pinnedComment: input.pinned_comment,
    subscriberCount: numeric(input.subscriber_count),
    videoCount: numeric(input.video_count),
    latestUploadAt: input.activity_metadata?.latest_upload_at,
    uploadsLast365Days: input.activity_metadata?.uploads_last_365_days,
  };
}

function clean(value: unknown, limit = 4000): string {
  return String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function staleDays(latestUploadAt: string | undefined, nowMs: number): number | undefined {
  if (!latestUploadAt) return undefined;
  const parsed = Date.parse(latestUploadAt);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(0, (nowMs - parsed) / 86_400_000);
}

function envNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * One evaluation per channel object/provider pair. The evidence engine probes
 * `availability()` before execution and may probe again inside the semantic
 * chain; both calls describe the same evaluation and must not inflate the
 * shadow/false-negative counters.
 */
let evaluationCache = new WeakMap<RawChannelInput, Map<string, { mode: SemanticPrefilterMode; decision: SemanticPrefilterDecision; skip: boolean }>>();

export function evaluateSemanticPrefilter(
  input: SemanticPrefilterInput,
  nowMs: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): SemanticPrefilterDecision {
  // Finance evidence is collected from every model-facing field before any
  // length cap. A shared 4,000-character projection must never discard the
  // veto that protects a trading channel from enforcement.
  const financeTexts = [
    input.channelName,
    input.description,
    input.pinnedComment,
    ...(input.videoTitles || []),
    ...(input.videoDescriptions || []),
    ...(input.playlistNames || []),
    ...(input.playlistDescriptions || []),
    ...(input.externalLinks || []),
    ...(input.externalLinkLabels || []),
    ...(input.transcriptExcerpts || []),
    ...(input.visualEvidence || []),
    ...(input.evidenceCorpus || []),
  ].map(value => String(value || '').normalize('NFKC')).filter(Boolean);

  const creatorText = clean([
    input.channelName,
    input.description,
    input.pinnedComment,
    ...(input.videoTitles || []).slice(0, 24),
    ...(input.videoDescriptions || []).slice(0, 12),
    ...(input.playlistNames || []).slice(0, 12),
    ...(input.playlistDescriptions || []).slice(0, 12),
    ...(input.externalLinks || []),
  ].filter(Boolean).join(' | '));

  const financeSignals = FINANCE_SIGNALS
    .filter(([, pattern]) => financeTexts.some(text => pattern.test(text)))
    .map(([name]) => name);
  const narrowFinanceSignals = NARROW_FINANCE_SIGNALS
    .filter(([, pattern]) => financeTexts.some(text => pattern.test(text)))
    .map(([name]) => name);
  // Standalone instrument topics ("Options Basics", "Futures 101") count as
  // narrow evidence only with finance context somewhere in the texts — bare
  // everyday uses of "future"/"options" in unrelated channels do not veto.
  if (!narrowFinanceSignals.includes('NARROW_STANDALONE_INSTRUMENT')) {
    const joinedFinanceText = financeTexts.join(' | ');
    if (/\b(?:options?|futures?)\b/i.test(joinedFinanceText)
      && /\b(?:trading|trader|investing|investor|markets?|stocks?|shares?|chart|broker)\b/i.test(joinedFinanceText)) {
      narrowFinanceSignals.push('NARROW_STANDALONE_INSTRUMENT');
    }
  }
  const unrelatedSignals = UNRELATED_DOMAIN_SIGNALS
    .filter(([, pattern]) => pattern.test(creatorText))
    .map(([name]) => name);
  const tierBSignals = TIER_B_DOMAIN_SIGNALS
    .filter(([, pattern]) => pattern.test(creatorText))
    .map(([name]) => name);

  // Empty creator surface is handled by the provider-level gate, never the prefilter.
  if (creatorText.length === 0) {
    return {
      disposition: 'CLASSIFY',
      reasonCodes: ['NO_CREATOR_CONTEXT', 'SEMANTIC_CLASSIFICATION_RETAINED'],
      matchedSignals: [],
      policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
    };
  }

  // Narrow trading-specific evidence always vetoes withholding (v3). matchedSignals
  // carries the broad names too so downstream consumers keep their vocabulary.
  if (narrowFinanceSignals.length > 0) {
    return {
      disposition: 'CLASSIFY',
      reasonCodes: ['FINANCE_SIGNAL_PRESENT', 'SEMANTIC_CLASSIFICATION_RETAINED'],
      matchedSignals: [...narrowFinanceSignals, ...financeSignals.filter(name => !narrowFinanceSignals.includes(name))],
      policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
    };
  }

  // A language the cheap lexicon does not model needs semantics regardless of an
  // unrelated cue. Any unmodeled language vetoes withholding.
  const unmodeledLanguage = (input.detectedLanguages || []).length > 0 &&
    (input.detectedLanguages || []).some(code => !FINANCE_LANGUAGE_CODES.has(String(code || '').toLowerCase().split(/[-_]/)[0]));
  // No language metadata at all: scripts outside the cheap lexicon still veto
  // withholding (the finance vocabulary may live in that script).
  const unmodeledScript = (input.detectedLanguages || []).length === 0 &&
    ((creatorText.match(/[\u0370-\u03FF\u0590-\u05FF\u0530-\u058F\u10A0-\u10FF\u0D80-\u0DFF\u1780-\u17FF\u0E80-\u0EFF\u1200-\u137F\u0980-\u09FF\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0A80-\u0AFF\u0A00-\u0A7F\u1000-\u109F\u1800-\u18AF]/gu) || []).length >= 3);
  if (unmodeledLanguage || unmodeledScript) {
    return {
      disposition: 'CLASSIFY',
      reasonCodes: ['UNMODELED_LANGUAGE_NEEDS_SEMANTICS', 'SEMANTIC_CLASSIFICATION_RETAINED'],
      matchedSignals: ['LANGUAGE_OUTSIDE_CHEAP_LEXICON'],
      policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
    };
  }

  // Sufficiency: an explicit domain cue in the bio/name is itself strong evidence;
  // otherwise require at least 2 titles or a substantial description before any
  // absence/domain-based withholding (sparse channels always reach semantics).
  const domainInBio = [...UNRELATED_DOMAIN_SIGNALS, ...TIER_B_DOMAIN_SIGNALS]
    .some(([, pattern]) => pattern.test(`${input.channelName || ''} ${input.description || ''}`));
  const sufficientEvidence = (input.videoTitles || []).filter(title => String(title || '').trim().length > 0).length >= 2
    || clean(input.description).length >= 150
    || domainInBio;

  if (sufficientEvidence && unrelatedSignals.length > 0) {
    return {
      disposition: 'WITHHOLD_SEMANTIC',
      reasonCodes: [
        'EXPLICIT_UNRELATED_DOMAIN_DETECTED',
        'NO_FINANCE_SIGNAL',
        'DO_NOT_SPEND_SEMANTIC_QUOTA',
        'PREFILTER_TIER_A',
      ],
      matchedSignals: unrelatedSignals,
      policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
    };
  }

  if (sufficientEvidence && tierBSignals.length > 0) {
    const tierBReason = tierBSignals.includes('CONSUMER_FINANCE') ? 'CONSUMER_FINANCE_DOMAIN_DETECTED'
      : tierBSignals.includes('MAKE_MONEY_ONLINE') ? 'MAKE_MONEY_DOMAIN_DETECTED'
      : 'BUSINESS_DOMAIN_DETECTED';
    return {
      disposition: 'WITHHOLD_SEMANTIC',
      reasonCodes: [
        tierBReason,
        'NO_NARROW_FINANCE_SIGNAL',
        'DO_NOT_SPEND_SEMANTIC_QUOTA',
        'PREFILTER_TIER_B',
      ],
      matchedSignals: tierBSignals,
      policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
    };
  }

  // Absence-strong: rich evidence, no narrow signal, no domain hit. Withheld
  // only when SEMANTIC_PREFILTER_ABSENCE_ENFORCE=true (enforced in
  // decisionForPrefilter); counted in shadow until then.
  if (narrowFinanceSignals.length === 0 && (input.videoTitles || []).filter(title => String(title || '').trim().length > 0).length >= 8 && clean(input.description).length >= 300
    && unrelatedSignals.length === 0 && tierBSignals.length === 0) {
    return {
      disposition: 'WITHHOLD_SEMANTIC',
      reasonCodes: [
        'NO_NARROW_FINANCE_SIGNAL',
        'DO_NOT_SPEND_SEMANTIC_QUOTA',
        'PREFILTER_ABSENCE_STRONG',
      ],
      matchedSignals: ['ABSENCE_STRONG_EVIDENCE'],
      policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
    };
  }

  // Stale/low-audience rules intentionally keep the BROAD finance set (v2
  // semantics): dormant or thin-surface creators are precision-first cases
  // where any finance vocabulary protects them, unlike Tier A/B which
  // require an explicit domain signal before withholding.
  const daysSinceUpload = staleDays(input.latestUploadAt, nowMs);
  const noRecentUploads = input.uploadsLast365Days !== undefined && input.uploadsLast365Days <= 0;
  const configuredStaleDays = envNumber(env, 'SEMANTIC_PREFILTER_STALE_DAYS', 730);
  // 0 disables the staleness rule, matching sibling triage age knobs.
  const staleThresholdDays = configuredStaleDays > 0 ? configuredStaleDays : Number.POSITIVE_INFINITY;
  const lowAudienceThreshold = envNumber(env, 'SEMANTIC_PREFILTER_MIN_SUBSCRIBERS', 50);
  const lowAudience = input.subscriberCount !== undefined &&
    Number.isFinite(input.subscriberCount) &&
    input.subscriberCount < lowAudienceThreshold &&
    (input.videoCount === undefined || input.videoCount <= 2) &&
    clean(input.description).length < 40 &&
    (input.externalLinks || []).length === 0;

  if (financeSignals.length === 0 && daysSinceUpload !== undefined && daysSinceUpload > staleThresholdDays && noRecentUploads) {
    return {
      disposition: 'WITHHOLD_SEMANTIC',
      reasonCodes: [
        'STALE_AND_INACTIVE_CHANNEL',
        'NO_FINANCE_SIGNAL',
        'DO_NOT_SPEND_SEMANTIC_QUOTA',
      ],
      matchedSignals: [`STALE_DAYS_${Math.floor(daysSinceUpload || 0)}`],
      policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
    };
  }

  if (financeSignals.length === 0 && lowAudience) {
    return {
      disposition: 'WITHHOLD_SEMANTIC',
      reasonCodes: [
        'LOW_AUDIENCE_THIN_SURFACE',
        'NO_FINANCE_SIGNAL',
        'DO_NOT_SPEND_SEMANTIC_QUOTA',
      ],
      matchedSignals: [`SUBSCRIBERS_${input.subscriberCount}`],
      policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
    };
  }

  return {
    disposition: 'CLASSIFY',
    reasonCodes: ['NO_CONFIDENT_PREFILTER_SKIP', 'SEMANTIC_CLASSIFICATION_RETAINED'],
    matchedSignals: financeSignals,
    policyVersion: SEMANTIC_PREFILTER_POLICY_VERSION,
  };
}

export interface SemanticPrefilterMetrics {
  mode: SemanticPrefilterMode;
  evaluations: number;
  withheld: number;
  enforcedWithholds: number;
  /**
   * Shadow comparisons: a channel the prefilter would withhold still reached
   * the semantic provider. This is how the enforce gate gathers real-traffic
   * false-negative evidence before withholding anything.
   */
  shadowComparisons: number;
  /** Withheld by policy but the semantic model returned a positive label. */
  shadowFalseNegatives: number;
  /** Bounded, non-secret samples for operator review. */
  recentFalseNegatives: SemanticPrefilterFalseNegativeSample[];
  reasonCounts: Record<string, number>;
  providerCounts: Record<string, number>;
  tierCounts: Record<string, number>;
  /** Outcomes buffered for durable persistence (drained by the scheduler). */
  bufferedOutcomes: number;
  droppedOutcomes: number;
}

export interface SemanticPrefilterOutcomeRecord {
  provider: string;
  channelId?: string;
  disposition: SemanticPrefilterDisposition;
  reasonCodes: string[];
  matchedSignals: string[];
  mode: SemanticPrefilterMode;
  at: string;
}

export interface SemanticPrefilterFalseNegativeSample {
  provider: string;
  channelId?: string;
  channelName: string;
  semanticLabel: string;
  reasonCodes: string[];
  matchedSignals: string[];
  observedAt: string;
}

const FALSE_NEGATIVE_SAMPLE_LIMIT = 20;

const SEMANTIC_POSITIVE_LABELS = new Set(['ACTIVE_TRADING', 'TRADING_EDUCATION', 'INVESTING_EDUCATION']);

let metrics: SemanticPrefilterMetrics = {
  mode: semanticPrefilterMode(),
  evaluations: 0,
  withheld: 0,
  enforcedWithholds: 0,
  shadowComparisons: 0,
  shadowFalseNegatives: 0,
  recentFalseNegatives: [],
  reasonCounts: {},
  providerCounts: {},
  tierCounts: {},
  bufferedOutcomes: 0,
  droppedOutcomes: 0,
};

const OUTCOME_BUFFER_LIMIT = 5000;
const outcomeBuffer: SemanticPrefilterOutcomeRecord[] = [];

/** Return drained outcomes to the front of the buffer after a failed flush. */
export function requeueSemanticPrefilterOutcomes(records: SemanticPrefilterOutcomeRecord[]): void {
  outcomeBuffer.unshift(...records);
  if (outcomeBuffer.length > OUTCOME_BUFFER_LIMIT) {
    // Same overflow policy as recordPrefilter: drop oldest, counted.
    const dropped = outcomeBuffer.length - OUTCOME_BUFFER_LIMIT;
    outcomeBuffer.splice(0, dropped);
    metrics.droppedOutcomes += dropped;
  }
  metrics.bufferedOutcomes = outcomeBuffer.length;
}

/** Drain buffered prefilter outcomes for durable persistence by the scheduler. */
export function drainSemanticPrefilterOutcomes(limit = OUTCOME_BUFFER_LIMIT): SemanticPrefilterOutcomeRecord[] {
  return outcomeBuffer.splice(0, Math.max(0, Math.min(limit, outcomeBuffer.length)));
}

function recordPrefilter(decision: SemanticPrefilterDecision, provider: string, mode: SemanticPrefilterMode, channelId?: string, skipped = false): void {
  metrics.mode = mode;
  metrics.evaluations += 1;
  metrics.providerCounts[provider] = (metrics.providerCounts[provider] || 0) + 1;
  if (decision.disposition === 'WITHHOLD_SEMANTIC') {
    metrics.withheld += 1;
    if (skipped) metrics.enforcedWithholds += 1;
    for (const reason of decision.reasonCodes) {
      metrics.reasonCounts[reason] = (metrics.reasonCounts[reason] || 0) + 1;
      if (reason.startsWith('PREFILTER_')) {
        metrics.tierCounts[reason] = (metrics.tierCounts[reason] || 0) + 1;
      }
    }
    outcomeBuffer.push({
      provider,
      ...(channelId ? { channelId } : {}),
      disposition: decision.disposition,
      reasonCodes: [...decision.reasonCodes],
      matchedSignals: [...decision.matchedSignals],
      mode,
      at: new Date().toISOString(),
    });
    if (outcomeBuffer.length > OUTCOME_BUFFER_LIMIT) {
      const dropped = outcomeBuffer.length - OUTCOME_BUFFER_LIMIT;
      outcomeBuffer.splice(0, dropped);
      metrics.droppedOutcomes += dropped;
    }
    metrics.bufferedOutcomes = outcomeBuffer.length;
  }
}

function decisionForPrefilter(
  input: RawChannelInput,
  provider: string,
  env: NodeJS.ProcessEnv,
  record = true,
): { skip: boolean; decision?: SemanticPrefilterDecision } {
  const mode = semanticPrefilterMode(env);
  if (mode === 'off') return { skip: false };
  const key = `${provider}|${mode}|absence:${String(env.SEMANTIC_PREFILTER_ABSENCE_ENFORCE || '').trim().toLowerCase()}`;
  let byProvider = evaluationCache.get(input);
  const cached = byProvider?.get(key);
  if (cached) return { skip: cached.skip, decision: cached.decision };
  const decision = evaluateSemanticPrefilter(semanticPrefilterInputFromRaw(input), Date.now(), env);
  const absenceStrong = decision.reasonCodes.includes('PREFILTER_ABSENCE_STRONG');
  const absenceEnforced = String(env.SEMANTIC_PREFILTER_ABSENCE_ENFORCE || '').trim().toLowerCase() === 'true';
  const result = {
    skip: mode === 'enforce' && decision.disposition === 'WITHHOLD_SEMANTIC' && (!absenceStrong || absenceEnforced),
    decision,
  };
  if (!byProvider) {
    byProvider = new Map();
    evaluationCache.set(input, byProvider);
  }
  byProvider.set(key, { mode, ...result });
  if (record) recordPrefilter(decision, provider, mode, input.channel_id, result.skip);
  return result;
}

/**
 * Evaluate and, in enforce mode, tell the provider to become NOT_APPLICABLE.
 * Shadow mode is observability-only: it always returns skip=false.
 */
export function applySemanticPrefilter(
  input: RawChannelInput,
  provider: string,
  env: NodeJS.ProcessEnv = process.env
): { skip: boolean; decision?: SemanticPrefilterDecision } {
  return decisionForPrefilter(input, provider, env);
}

/**
 * Shadow validation: compare a completed semantic result with what the
 * prefilter would have done. In `shadow` mode this produces the real-traffic
 * false-negative evidence required before switching to `enforce`. In `enforce`
 * mode withheld channels never reach this call, so it records nothing.
 *
 * This is observability only: it never changes the classification.
 */
export function recordSemanticPrefilterOutcome(
  input: RawChannelInput,
  provider: string,
  semanticLabel: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (semanticPrefilterMode(env) !== 'shadow') return;
  const decision = decisionForPrefilter(input, provider, env, false).decision
    || evaluateSemanticPrefilter(semanticPrefilterInputFromRaw(input), Date.now(), env);
  if (decision.disposition !== 'WITHHOLD_SEMANTIC') return;
  metrics.shadowComparisons += 1;
  if (!SEMANTIC_POSITIVE_LABELS.has(semanticLabel)) return;
  metrics.shadowFalseNegatives += 1;
  metrics.recentFalseNegatives.push({
    provider,
    ...(input.channel_id ? { channelId: input.channel_id } : {}),
    channelName: String(input.channel_name || '').slice(0, 160),
    semanticLabel,
    reasonCodes: [...decision.reasonCodes],
    matchedSignals: [...decision.matchedSignals],
    observedAt: new Date().toISOString(),
  });
  if (metrics.recentFalseNegatives.length > FALSE_NEGATIVE_SAMPLE_LIMIT) {
    metrics.recentFalseNegatives.splice(0, metrics.recentFalseNegatives.length - FALSE_NEGATIVE_SAMPLE_LIMIT);
  }
}

export function semanticPrefilterSnapshot(): SemanticPrefilterMetrics {
  return {
    ...metrics,
    recentFalseNegatives: metrics.recentFalseNegatives.map(sample => ({ ...sample })),
    reasonCounts: { ...metrics.reasonCounts },
    providerCounts: { ...metrics.providerCounts },
    tierCounts: { ...metrics.tierCounts },
    bufferedOutcomes: outcomeBuffer.length,
  };
}

/** Test seam. */
export function resetSemanticPrefilterMetricsForTests(env: NodeJS.ProcessEnv = process.env): void {
  evaluationCache = new WeakMap();
  metrics = {
    mode: semanticPrefilterMode(env),
    evaluations: 0,
    withheld: 0,
    enforcedWithholds: 0,
    shadowComparisons: 0,
    shadowFalseNegatives: 0,
    recentFalseNegatives: [],
    reasonCounts: {},
    providerCounts: {},
    tierCounts: {},
    bufferedOutcomes: 0,
    droppedOutcomes: 0,
  };
  outcomeBuffer.length = 0;
}
