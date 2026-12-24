/**
 * Exact TypeScript port of the v13 Python feature extractors
 * (v13_benchmark.ts / revalidate_all.py / train_v13_full.py / run_me5_embeddings.py).
 *
 * Keeps lexical/bio/video separation identical to training:
 *   - formatChannelText() builds the e5 "passage: ..." input
 *   - combinedCleanText() builds the TF-IDF word + char_wb input
 *   - v13WordAnalyzer() emits combining-mark-safe word 1-2grams + CJK/Kana/Hangul 2-3grams
 *   - extractDomainFeaturesC() returns the 21 CORE_FEATS (bio vs video separation)
 *   - extractVendorHypeFeaturesV() returns the 7 vendor/broker/hype cues
 *   - extractUrlDomainFeaturesU() returns the 6 URL-domain/affiliate cues
 */

export interface ClassifierV13Input {
  channelName: string;
  description: string;
  titles: string[];
  descriptions?: string[];
  links?: string[];
  playlists?: string[];
  languages?: string[];
}

export interface TfidfPart {
  vocab: Record<string, number>;
  idf: number[];
}

const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;
const URL_EXTRACT_RE = /(?:https?:\/\/|www\.)\S+/gi;
const EMAIL_RE = /\S+@\S+\.\S+/g;
const HANDLE_RE = /@[a-zA-Z0-9_.\-]+/g;
const HASHTAG_RE = /#[^\s#]+/g;
const DISCLAIMER_RE = new RegExp(
  '(?:disclaimer|risk\\s*warning|not\\s+financial\\s+advice|nfa\\b|dyor\\b|' +
    'educational\\s+purposes?\\s+only|for\\s+informational\\s+purposes|' +
    'trading\\s+(?:involves?|carries?)\\s+(?:significant\\s+|substantial\\s+|high\\s+)?risk|' +
    'past\\s+performance\\s+(?:is\\s+not|does\\s+not)|' +
    "ceci\\s+n['’]est\\s+pas\\s+un\\s+conseil|" +
    'avertissement\\s+(?:sur\\s+les\\s+)?risques|' +
    'risikohinweis|keine\\s+anlageberatung|' +
    'no\\s+es\\s+asesor[ií]a\\s+financiera|aviso\\s+de\\s+riesgo|' +
    '免责声明|投資は自己責任|免責事項|إخلاء\\s+المسؤولية|تحذير\\s+المخاطر|' +
    'не\\s+является\\s+индивидуальной\\s+инвестиционной)[^.\\n]{0,280}',
  'giu',
);
const PROMO_LINE_RE = new RegExp(
  '(?:subscribe|follow\\s+me\\s+on|join\\s+(?:my|our)\\s+(?:free\\s+)?(?:telegram|discord)|' +
    'use\\s+(?:my\\s+)?code|referral\\s+link|affiliate\\s+link|business\\s+inquiries?|' +
    'contact\\s*:\\s*|email\\s*:\\s*|大家好|欢迎订阅|チャンネル登録|구독)[^\\n]{0,160}',
  'giu',
);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'you', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'what', 'all', 'can', 'will', 'just', 'more', 'about',
  'into', 'than', 'then', 'them', 'they', 'their', 'our', 'out', 'who', 'how', 'why', 'when',
  'where', 'which', 'would', 'could', 'should', 'been', 'also', 'very', 'here', 'there', 'some',
  'only', 'one', 'two', 'new', 'now', 'way', 'like', 'get', 'got', 'make', 'made', 'know',
  'time', 'year', 'years', 'day', 'days', 'week', 'video', 'videos', 'channel', 'welcome',
  'watch', 'watching', 'episode', 'part', 'live', 'free', 'full', 'best', 'top', 'big',
  'shorts', 'short', 'viral', 'fyp', 'trending', 'subscribe', 'comment', 'share', 'official',
  'und', 'die', 'der', 'das', 'für', 'mit', 'ist', 'ein', 'eine', 'nicht', 'auf', 'von',
  'les', 'des', 'pour', 'dans', 'est', 'avec', 'une', 'sur', 'pas', 'plus', 'vous', 'nous',
  'los', 'las', 'para', 'con', 'del', 'por', 'una', 'que', 'como', 'más', 'pero', 'sobre',
  'في', 'من', 'على', 'إلى', 'عن', 'مع', 'هذا', 'هذه', 'ما', 'هو', 'هي',
  'для', 'что', 'как', 'это', 'или', 'все', 'его', 'при', 'так', 'уже',
  'है', 'के', 'की', 'का', 'को', 'में', 'से', 'और', 'पर', 'एक',
]);

const CREATOR_NOISE_TOKENS = new Set([
  'tjr', 'tjrtrades', 'togi', 'alex', 'alexhormozi', 'mrbeast', 'andrewtate', 'elon', 'musk',
]);

const V13_WORD_RE = /[\p{L}\p{M}\p{N}_]{2,}/gu;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const DIGITS_ONLY_RE = /^\d+$/;

function sliceCp(value: string, maxCodePoints: number): string {
  const s = String(value || '');
  if (s.length <= maxCodePoints) return s;
  return Array.from(s).slice(0, maxCodePoints).join('');
}

function unicodeWordBounds(pattern: string): string {
  // JS RegExp \b is ASCII-only; Python regex.UNICODE \b treats all \p{L}\p{N}_ as word chars.
  return pattern.replace(/\\b/g, '(?:(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_])|(?<=[\\p{L}\\p{N}_])(?![\\p{L}\\p{N}_]))');
}

function compileGlobal(patterns: string[]): RegExp {
  return new RegExp(unicodeWordBounds(patterns.join('|')), 'giu');
}

function compileOnce(patterns: string[]): RegExp {
  return new RegExp(unicodeWordBounds(patterns.join('|')), 'iu');
}

const EXEC_PATTERNS = [
  '\\b(?:live[\\s-]+trad(?:e|ing|er)|day[\\s-]+trad(?:e|ing|er)|swing[\\s-]+trad(?:e|ing|er)|scalp(?:er|ing|s)?|intraday)\\b',
  '\\b(?:trade[\\s-]+(?:setup|recap|idea|execution|journal|plan|breakdown|review|entry|exit|log|challenge|analysis))\\b',
  '\\b(?:position\\s+siz(?:ing|e)|risk\\s+(?:management|per\\s+trade|to\\s+reward)|r[\\s:/-]?r\\b|stop[\\s-]*loss|take[\\s-]*profit|trailing\\s+stop)\\b',
  '\\b(?:back[\\s-]*test(?:ing|ed|er|s)?|forward[\\s-]*test|win[\\s-]*rate|profit\\s+factor|expectancy|drawdown|lot\\s+size|pips?)\\b',
  '\\b(?:order[\\s-]*flow|order[\\s-]*block|fair\\s+value\\s+gap|\\bfvg\\b|\\bsmc\\b|\\bict\\b|\\bbos\\b|\\bchoch\\b|imbalance|liquidity[\\s-]*(?:sweep|pool|grab|run))\\b',
  '\\b(?:price\\s+action|market\\s+structure|supply\\s+and\\s+demand|key\\s+levels?|breakout|retest|pullback|rejection\\s+candle)\\b',
  '\\b(?:prop[\\s-]*firm|funded\\s+(?:account|challenge|trader|payout)|evaluation\\s+account|ftmo|topstep|apex\\s+trader|fundednext|the5ers|myfundedfx)\\b',
  '\\b(?:futures?\\s*(?:trading|scalp|day\\s*trad|setup|strategy|session|contract)|options?\\s*(?:trading|scalp|strat|chain|greeks|0dte|iron\\s+condor|credit\\s+spread|wheel\\s+strat))\\b',
  '\\b(?:paper\\s+trad(?:e|ing)|tape\\s+reading|level\\s*2|footprint\\s+chart|bookmap|volume\\s+profile|delta\\s+divergence|dom\\s+trading|cvd)\\b',
  '\\b(?:short[\\s-]*sell(?:ing)?|going\\s+(?:long|short)|entered\\s+(?:long|short)|took\\s+a\\s+(?:trade|loss|win)|my\\s+(?:trade|trades|entries|exits))\\b',
  '\\b(?:algo(?:rithmic)?\\s+trading|trading\\s+(?:bot|ea|expert\\s+advisor|system|strategy|edge|playbook|rules?|checklist|psychology|plan|journal))\\b',
  '\\b(?:markttechnik|orderflow|positionsgröße|risikomanagement|handelsplan|strategie\\s+backtest|einstiegspunkt|trade[\\s-]*analyse|hebelzertifikat)\\b',
  "\\b(?:plan\\s+de\\s+trading|gestion\\s+du\\s+risque|journal\\s+de\\s+trading|carnet\\s+d['’]ordres|point\\s+d['’]entr[ée]e|scalping\\s+en\\s+direct|backtest)\\b",
  '\\b(?:plan\\s+de\\s+trading|gesti[oó]n\\s+de\\s+riesgo|diario\\s+de\\s+trading|flujo\\s+de\\s+[oó]rdenes|acci[oó]n\\s+del\\s+precio|estructura\\s+de\\s+mercado|punto\\s+de\\s+entrada)\\b',
  '\\b(?:piano\\s+di\\s+trading|gestione\\s+del\\s+rischio|azione\\s+del\\s+prezzo|handelsplan|risicomanagement|leren\\s+traden|daytraden)\\b',
  '(?:خطة\\s*التداول|إدارة\\s*المخاطر|وقف\\s*الخسارة|نقطة\\s*الدخول|حركة\\s*السعر|السيولة|صفقات\\s*لايف|سكالبينج|مضاربة)',
  '(?:交易计划|风险管理|止损|入场点|回测|胜率|价格行为|订单流|流动性|实盘交易|复盘|日内交易|波段交易|短线交易|策略回测|交易系统)',
  '(?:エントリーポイント|損切り|資金管理|トレード日誌|板読み|注文フロー|検証|スキャルピング|デイトレ|スイングトレード|プライスアクション|手法解説|トレード振り返り)',
  '(?:매매기법|손절|익절|단타|스캘핑|차트분석|실전매매|거래일지|리테스트|돌파매매)',
  '(?:торговая\\s+стратегия|риск[\\s-]*менеджмент|стоп[\\s-]*лосс|тейк[\\s-]*профит|точка\\s+входа|скальпинг|интрадей|трейдинг|бэктест|ордер[\\s-]*блок|ликвидность)',
  '(?:ट्रेडिंग|स्टॉप\\s*लॉस|इंट्राडे|स्कैल्पिंग|प्राइस\\s*एक्शन|ऑप्शन\\s*ट्रेडिंग|बैकटेस्ट|ચાર્ટ|ટ્રેડિંગ)',
  '(?:เทรดทอง|เทรด|จุดเข้า|ตั้ง\\s*sl|วางแผนเทรด|กลยุทธ์เทรด|บริหารความเสี่ยง|สวิงเทรด|เดย์เทรด|ล็อต|แบ็คเทสต์|โครงสร้างราคา)',
];

const EDU_PATTERNS = [
  '\\b(?:how\\s+to\\s+trade|learn\\s+(?:to\\s+trade|trading|forex|options|futures)|trading\\s+(?:course|lesson|tutorial|guide|masterclass|bootcamp|education|basics?|101|for\\s+beginners?|explained))\\b',
  '\\b(?:chart\\s+(?:analysis|pattern|breakdown|reading)|technical\\s+analysis|candlestick\\s+(?:pattern|bible|guide|strategy)|support\\s+and\\s+resistance)\\b',
  '\\b(?:trading\\s+psychology|why\\s+(?:90%|most)\\s+traders?\\s+(?:lose|fail)|profitable\\s+trader|become\\s+a\\s+(?:funded|profitable|day)\\s+trader)\\b',
  '\\b(?:trading\\s+lernen|trading\\s+ausbildung|chartanalyse|formation\\s+trading|cours\\s+de\\s+trading|analyse\\s+technique|curso\\s+de\\s+trading|an[aá]lisis\\s+t[eé]cnico|corso\\s+di\\s+trading)\\b',
  '(?:تعليم\\s*التداول|تحليل\\s*فني|كورس\\s*تداول|交易教学|技术分析|交易课程|トレード講座|テクニカル分析|обучение\\s+трейдингу|технический\\s+анализ|สอนเทรด)',
];

const INST_PATTERNS = [
  '\\b(?:xauusd|xagusd|eurusd|gbpusd|usdjpy|audusd|usdcad|usdchf|nzdusd|gbpjpy|eurjpy|euraud|gbpaud|us30|us100|us500|nas100|ger40|ger30|dax40|spx500|dxy|es1!|nq1!|mnq|mes|cl1!|gc1!)\\b',
  '\\b(?:nifty\\s*50?|bank\\s*nifty|sensex|finnifty|midcpnifty|gold\\s+(?:trading|analysis|forecast|setup|scalp|price)|forex\\s*(?:trading|pair|scalp|strategy|market|signal|setup))\\b',
  '\\b(?:btcusd|ethusd|solusd|btc/usdt|eth/usdt|perpetual\\s+futures|perp\\s+trading|crypto\\s+futures|funding\\s+rate|open\\s+interest|liquidation\\s+heatmap)\\b',
  '\\b(?:forex|fx\\s+trading|futures\\s+market|options\\s+flow|0dte|e-?mini|micro\\s+futures|cfd\\s+trading|spread\\s+betting|swing\\s+trade|day\\s+trade)\\b',
  '(?:黄金交易|外汇交易|期货交易|期权交易|日经|ドル円|ゴールド|fx手法|先物|ফরেক্স|फ्यूचर्स|ทองคำ|ฟอเร็กซ์)',
];

const IND_PATTERNS = [
  '\\b(?:vwap|ema\\b|sma\\b|macd|rsi\\b|bollinger|ichimoku|fibonacci|fib\\s+retracement|elliott\\s+wave|wyckoff|heikin[\\s-]*ashi|atr\\b|stochastic|adx\\b|pivot\\s+points?|supertrend|fair\\s+value|moving\\s+average)\\b',
  '\\b(?:mt4|mt5|metatrader|tradingview|pine\\s*script|ninjatrader|tradovate|sierra\\s*chart|quantower|atas\\b|c[\\s-]*trader|thinkorswim|tas\\b|mql[45]|tradelocker|dxtrade|edgewonk|tradezella|myfxbook|forexfactory)\\b',
  '(?:均线|布林带|波浪理论|斐波那契|移動平均|エリオット波動|фібоначчі|индикатор|rsi|macd)',
];

const GENTR_PATTERNS = [
  '\\b(?:trader|trading|trades|traders|scalping|swing|setups?|charts?|candlesticks?|live\\s+session|ny\\s+session|london\\s+session|asian\\s+session|killzone)\\b',
  '(?:تداول|متداول|交易|交易员|トレード|トレーダー|трейдер|трейдинг|เทรดเดอร์)',
];

const INV_PATTERNS = [
  '\\b(?:long[\\s-]*term\\s+invest(?:ing|ment|or)|buy\\s+and\\s+hold|value\\s+invest(?:ing|or)|dividend\\s+(?:stock|portfolio|income|invest|growth|yield)|passive\\s+income)\\b',
  '\\b(?:index\\s+fund|mutual\\s+fund|\\betfs?\\b|sp500\\s+index|s&p\\s*500\\s+(?:index|etf|long)|vanguard|boglehead|dollar\\s+cost\\s+averag|\\bdca\\b|compounding|compound\\s+interest|warren\\s+buffett|charlie\\s+munger|benjamin\\s+graham|pe\\s+ratio|p/e\\s+ratio|balance\\s+sheet|intrinsic\\s+value|discounted\\s+cash\\s+flow|\\bdcf\\b|earnings\\s+report|fundamental\\s+analysis|stock\\s+pick|best\\s+stocks?\\s+to\\s+buy|stocks?\\s+to\\s+buy\\s+now|portfolio\\s+update|my\\s+portfolio|invest(?:ing|ment)\\s+for\\s+beginners?)\\b',
  '\\b(?:etf[\\s-]*sparplan|altersvorsorge|dividenden[\\s-]*depot|aktien\\s+kaufen|langfristig\\s+investieren|investieren\\s+lernen|vermögensaufbau|finanzfluss|depot\\s+update)\\b',
  '\\b(?:investissement\\s+long\\s+terme|portefeuille\\s+dividendes|\\bpea\\b|assurance[\\s-]*vie|\\bscpi\\b|gestion\\s+de\\s+patrimoine|intérêts\\s+composés|action\\s+à\\s+dividende|investir\\s+en\\s+bourse)\\b',
  '\\b(?:inversi[oó]n\\s+a\\s+largo\\s+plazo|cartera\\s+de\\s+dividendos|fondos\\s+indexados|invertir\\s+en\\s+bolsa|acciones\\s+para\\s+comprar|inter[eé]s\\s+compuesto|beleggen|aandelen|dividendportefeuille)\\b',
  '(?:长期投资|价值投资|股息|指数基金|定投|巴菲特|财报|基本面|資産形成|配当金|投資信託|積立nisa|新nisa|長期投資|الاستثمار\\s+طويل\\s+الأجل|توزيعات\\s+الأرباح)',
];

const MKTINST_PATTERNS = [
  '\\b(?:broker(?:age)?|official\\s+channel\\s+of|customer\\s+(?:support|service)|open\\s+an?\\s+account|webinar\\s+hosted\\s+by|exchange\\b|clearing|custodian|regulator|central\\s+bank|federal\\s+reserve|bank\\s+of\\s+(?:england|japan|canada)|ecb\\b|sec\\b|cftc|esma|fca\\b|sebi|finra|asset\\s+management|hedge\\s+fund\\s+interview|institutional\\s+investor|fund\\s+manager|capital\\s+markets|ipo\\b|private\\s+equity|venture\\s+capital|earnings\\s+call|annual\\s+general\\s+meeting|stock\\s+exchange|nyse|cme\\s+group|interactive\\s+brokers|charles\\s+schwab|fidelity|blackrock|jpmorgan|goldman\\s+sachs|morgan\\s+stanley|citibank|hsbc|barclays|ubs|revolut|robinhood|etoro\\s+official|xtb\\s+official|ig\\s+group|oanda\\s+official|cmc\\s+markets|pepperstone|exness|ic\\s+markets|binance\\s+official|coinbase\\s+official|kraken\\s+official)\\b',
  '\\b(?:press\\s+release|company\\s+update|product\\s+demo|platform\\s+walkthrough|how\\s+to\\s+use\\s+(?:the\\s+)?app|deposit\\s+and\\s+withdraw|kyc\\s+verification|api\\s+documentation|release\\s+notes|corporate\\s+video|careers\\s+at|our\\s+mission)\\b',
  '\\b(?:courtier|banque|établissement|banca|sparkasse|comdirect|trade\\s+republic|scalable\\s+capital|flatex|ing\\s+diba|degiro|consorsbank|brokerage\\s+platform)\\b',
  '(?:券商|交易所|银行|基金公司|官方频道|証券会社|銀行|公式チャンネル|بنك|منصة\\s+تداول)',
];

const NEWS_PATTERNS = [
  '\\b(?:breaking\\s+news|daily\\s+news|business\\s+news|economic\\s+news|financial\\s+news|market\\s+news|news\\s+(?:update|bulletin|roundup|recap|today|live)|live\\s+news|headlines?|bloomberg|cnbc|reuters|wsj|financial\\s+times|yahoo\\s+finance|cnn\\s+business|fox\\s+business|marketwatch|squawk\\s+box|closing\\s+bell|wall\\s+street\\s+week|macroeconomic|inflation\\s+report|cpi\\s+report|gdp\\s+growth|interest\\s+rate\\s+decision|fed\\s+meeting|jerome\\s+powell|economy\\s+crash|recession\\s+coming|housing\\s+crisis|mortgage\\s+rate|treasury\\s+yield|geopolitics|tariffs?|national\\s+debt|money\\s+printing|de-?dollarization|podcast\\s+episode|interview\\s+with)\\b',
  '\\b(?:wirtschaftsnachrichten|börse\\s+aktuell|tagesschau|actualité\\s+économique|journal\\s+économique|noticias\\s+económicas|notizie\\s+economiche)\\b',
  '(?:财经新闻|市场新闻|经济新闻|快讯|経済ニュース|マーケットニュース|أخبار\\s+اقتصادية|أخبار\\s+السوق)',
];

const PERSFIN_PATTERNS = [
  '\\b(?:personal\\s+finance|budget(?:ing)?|save\\s+money|saving\\s+money|savings\\s+account|high[\\s-]*yield\\s+savings|credit\\s+(?:card|score|repair)|pay\\s+off\\s+debt|debt[\\s-]*free|student\\s+loans?|mortgage|real\\s+estate\\s+invest|rental\\s+property|house\\s+hack|tax(?:es|\\s+return|\\s+tips|\\s+planning|\\s+saving|\\s+bracket)|retirement\\s+plan|401\\s*\\(?k\\)?|roth\\s+ira|pension|social\\s+security|financial\\s+(?:freedom|independence|advisor|planner|literacy)|emergency\\s+fund|side\\s+hustle|frugal|net\\s+worth|money\\s+tips|how\\s+to\\s+get\\s+rich|millionaire\\s+mindset|financial\\s+habits|insurance\\s+policy)\\b',
  '\\b(?:finanzielle\\s+freiheit|haushaltsbuch|sparen\\s+tipps|immobilien|steuererklärung|finances\\s+personnelles|épargne|crédit\\s+immobilier|impôts|finanzas\\s+personales|ahorro|hipoteca|impuestos|finanza\\s+personale|mutuo)\\b',
  '(?:个人理财|省钱|攒钱|房贷|买房|税务|退休|家計管理|節税|貯金|التمويل\\s+الشخصي|ادخار|ميزانية)',
];

const HYPE_PATTERNS = [
  "\\b(?:100x|1000x|10x\\s+gem|next\\s+(?:bitcoin|btc|ethereum|eth|solana|shiba|doge|100x)|crypto\\s+gem|altcoin\\s+gem|meme\\s*coin|moonshot|to\\s+the\\s+moon|guaranteed\\s+profit|easy\\s+money|get\\s+rich\\s+quick|make\\s+\\$?\\d+k?\\s+(?:a|per)\\s+(?:day|week|month)|turn\\s+\\$?\\d+\\s+into\\s+\\$?\\d+|free\\s+(?:signals?|vip|money|crypto)|airdrop|presale|ico\\s+launch|rug\\s+pull|lambo|passive\\s+\\$?\\d+k|secret\\s+hack|copy\\s+this\\s+to\\s+make|zero\\s+loss|99%\\s+win\\s+rate|100%\\s+win\\s+rate|guaranteed\\s+returns?|don['’]t\\s+miss\\s+out|watch\\s+before\\s+it['’]?s\\s+too\\s+late|price\\s+prediction\\s+202[5-9]|buy\\s+now\\s+before|millionaire\\s+overnight)\\b",
  '(?:保证盈利|快速致富|百倍币|财富自由|必ず儲かる|億り人確実|仮想通貨100倍|ربح\\s+مضمون|ثراء\\s+سريع|توصيات\\s+مجانية)',
];

const UNREL_PATTERNS = [
  '\\b(?:recipe|cooking|baking|kitchen|chef|pasta|dessert|food\\s+vlog|mukbang|asmr|gaming|gameplay|minecraft|fortnite|roblox|free\\s*fire|pubg|valorant|gta|fifa|esports|chess|checkmate|soccer|football|basketball|nba|nfl|cricket|music\\s+video|official\\s+audio|no\\s+copyright\\s+music|bgm|remix|lyrics|song|movie|trailer|anime|manga|manhwa|prank|comedy|funny\\s+clips|vlogs?|travel\\s+vlog|fitness|workout|gym|makeup|skincare|fashion|car\\s+review|unboxing|diy\\s+craft|nursery\\s+rhymes|kids\\s+learning|cartoon|podcast\\s+comedy|dating\\s+advice|motivation\\s+speech|stoicism|bible|quran|sermon|yoga|meditation|astrology|horoscope|tarot|ai\\s+agents?|chatgpt|python\\s+tutorial|coding\\s+tutorial|software\\s+engineering|property\\s+tour|house\\s+tour|interior\\s+design|welding|mechanic|engine\\s+rebuild)\\b',
];

const RX_EXECUTION_G = compileGlobal(EXEC_PATTERNS);
const RX_TRADING_EDU_G = compileGlobal(EDU_PATTERNS);
const RX_INSTRUMENTS_G = compileGlobal(INST_PATTERNS);
const RX_INDICATORS_G = compileGlobal(IND_PATTERNS);
const RX_GENERIC_TRADER_G = compileGlobal(GENTR_PATTERNS);
const RX_INVESTING_EDU_G = compileGlobal(INV_PATTERNS);
const RX_MARKET_INST_G = compileGlobal(MKTINST_PATTERNS);
const RX_FIN_NEWS_G = compileGlobal(NEWS_PATTERNS);
const RX_PERSONAL_FIN_G = compileGlobal(PERSFIN_PATTERNS);
const RX_HYPE_G = compileGlobal(HYPE_PATTERNS);
const RX_UNRELATED_G = compileGlobal(UNREL_PATTERNS);

const RX_EXECUTION_1 = compileOnce(EXEC_PATTERNS);
const RX_INSTRUMENTS_1 = compileOnce(INST_PATTERNS);
const RX_INDICATORS_1 = compileOnce(IND_PATTERNS);
const RX_GENERIC_TRADER_1 = compileOnce(GENTR_PATTERNS);

const RX_VENDOR_BROKER_STR =
  "(?:official\\s+(?:youtube\\s+)?channel|regulated\\s+\\w*\\s*broker|raw\\s+spreads?|low\\s+commissions?|" +
  'same\\s+day\\s+withdrawal|1:\\d{2,4}\\s+leverage|we\\s+(?:offer|provide)\\s+funding|funding\\s+up\\s+to|' +
  'in[- ]house\\s+fund|use\\s+code|discount\\s+code|\\d+%\\s+off|deposit\\s+bonus|welcome\\d+|' +
  'we\\s+(?:build|develop|create|make|sell)\\s+(?:\\w+\\s+){0,4}(?:indicators?|tools?|bots?|expert\\s+advisors?|eas?|software|strategies|algo)|' +
  'proprietary\\s+(?:tool|indicator|software|system|algorithmic)|desktop\\s+trading\\s+terminal|' +
  'trading\\s+research\\s+platform|direct\\s+trade\\s+entry\\s+available|api\\s+access|' +
  'mt[45]\\s+ea\\b|expert\\s+advisors?|free\\s+demo|free\\s+\\d+[- ]day|' +
  'prop\\s*firm\\s+reviews?|best\\s+prop\\s+firms?|affiliate|af_siteid|affiliate_id|' +
  'olymp\\s*trade|quotex|pocket\\s*option|binary\\s+options?|deriv\\b|weltrade|betfair|' +
  '9[0-9]%\\s+(?:win\\s*rate|accuracy)|100%\\s+(?:win\\s*rate|accuracy|confirm)|no\\s+loss|zero\\s+loss|' +
  'make\\s+\\$?\\d+\\s+(?:an?\\s+hour|a\\s+day|per\\s+day)|\\d+%\\s+a\\s+day|' +
  'flipping\\s+\\$?\\d+|turn\\s+\\$?\\d+\\s+into|vip\\s+(?:group|telegram|signals?)|' +
  'free\\s+(?:gold\\s+|forex\\s+|crypto\\s+)?signals?|live\\s+daily\\s+signals?|signal\\s+providers?|' +
  "t\\.me/|telegram\\s*@|whatsapp|what['’]?s\\s+app\\s+contact|call\\s+number|" +
  'schulungszentrum|pirated|all\\s+paid\\s+courses\\s+in\\s+free|1000x|8712|apy|' +
  'สั่งซื้ออินดี้|บอทเทรด|โบรกเกอร์|بونص|بدون\\s+عمولة|منصة\\s+تداول|توصيات\\s+مجانية|私信加|官方|衍生品交易所)';

const RX_VENDOR_BROKER_G = new RegExp(unicodeWordBounds(RX_VENDOR_BROKER_STR), 'giu');
const RX_VENDOR_BROKER_1 = new RegExp(unicodeWordBounds(RX_VENDOR_BROKER_STR), 'iu');
const RX_COMM_URL_G = /(?:t\.me\/|telegram|whatsapp|whop\.com|skool\.com|affiliate|af_siteid|ref=|promo|bonus|discount|pricing|checkout|free-demo)/gi;
const RX_TG_WA_BIO = /t\.me\/|telegram|whatsapp|line:\s*@|@[\w]+fx\b/i;
const RX_BROKER_WORDS = /\b(?:broker|leverage|spreads?|regulated|official channel|prop firm review|olymp|quotex|pocket option|deriv|weltrade|betfair|weex)\b|โบรกเกอร์|交易所/i;
const RX_EA_VENDOR = /\b(?:expert advisors?|ea\b|proprietary|we (?:build|develop|create)|desktop trading terminal|tradingview indicators?)\b|อินดี้|บอทเทรด/i;
const RX_FLIP_ROI = /\b(?:flipping\s+\$?\d+|no\s+loss|zero\s+loss|100%\s*(?:win|confirm|accuracy)|9[0-9]%\s*(?:win|accuracy)|3%\s*a\s+day|700%\s*roi|1000x)\b/i;

const TRUSTED_TRADING_DOMAINS = [
  'tradingview.com', 'myfxbook.com', 'forexfactory.com', 'ftmo.com', 'topstep.com',
  'ninjatrader.com', 'tradovate.com', 'mql5.com', 'edgewonk.com', 'tradezella.com',
  'fxblue.com', 'sierrachart.com', 'bookmap.com', 'atas.net', 'fundednext.com',
  'the5ers.com', 'apextraderfunding.com',
];

const BROKER_AFFILIATE_DOMAINS = [
  'olymptrade.com', 'quotex', 'pocketoption', 'deriv.com', 'weltrade', 'exness',
  'pepperstone', 'icmarkets', 'xtb.com', 'etoro.com', 'ig.com', 'oanda.com',
  'weex.com', 'binance.com', 'bybit.com', 'bitunix', 'tethercloud', 'solpick',
  'betfair', 'whop.com', 'skool.com', 't.me', 'wa.me', 'line.me',
];

const AFF_QUERY_RE = /[?&](?:ref|aff|affiliate|affiliate_id|af_siteid|subid|promo|code)=/i;
const URL_TG_WA_RE = /t\.me\/|wa\.me\/|line\.me|telegram|whatsapp/i;
const OFFICIAL_BROKER_RE = /\b(?:official\s+(?:youtube\s+)?channel|regulated\s+\w*\s*broker|raw\s+spreads?|1:\d{2,4}\s+leverage|same\s+day\s+withdrawal|we\s+offer\s+funding|prop\s*firm\s+reviews?|broker(?:age)?|official\s+exchange)\b|โบรกเกอร์|官方|衍生品交易所|منصة\s+تداول/i;

export function stripBoilerplate(text: string, stripHashtags = true): string {
  let t = String(text || '').replace(URL_RE, ' ');
  t = t.replace(EMAIL_RE, ' ');
  t = t.replace(HANDLE_RE, ' ');
  if (stripHashtags) t = t.replace(HASHTAG_RE, ' ');
  t = t.replace(DISCLAIMER_RE, ' ');
  t = t.replace(PROMO_LINE_RE, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

export function formatChannelText(input: ClassifierV13Input): string {
  const name = sliceCp(stripBoilerplate(input.channelName || '', true), 120);
  const desc = sliceCp(stripBoilerplate(input.description || '', true), 350);
  const titles = (input.titles || [])
    .slice(0, 10)
    .map((t) => sliceCp(stripBoilerplate(t || '', true), 110))
    .filter(Boolean);
  const parts: string[] = [`Channel: ${name}`];
  if (desc) parts.push(`Bio: ${desc}`);
  if (titles.length) parts.push(`Videos: ${titles.join(' | ')}`);
  return `passage: ${parts.join('\n')}`;
}

const RAW_WORD_TOKEN_RE = /[\p{L}\p{N}_]{2,}/gu;

/**
 * Raw text including video descriptions (matches build_v13_final.py raw_with_vdescs).
 * Including video descriptions closed and beat the ref_with_v12 gap on real_val
 * (PR 0.8790 vs 0.8668, LogLoss 0.2845 vs 0.3083) with zero v12 dependency.
 */
export function rawWithVdescs(input: ClassifierV13Input): string {
  const name = String(input.channelName || '');
  const desc = sliceCp(String(input.description || ''), 600);
  const titles = (input.titles || []).slice(0, 12).map((t) => String(t || ''));
  const vdescs = (input.descriptions || []).slice(0, 8).map((d) => sliceCp(String(d || ''), 300));
  const parts = [name, name, desc, ...titles, ...vdescs].filter(Boolean);
  return parts.join(' ');
}

/** Exact replica of sklearn TfidfVectorizer(ngram_range=(1, 2), token_pattern=r'(?u)\\b\\w\\w+\\b'). */
export function rawWordNgrams(text: string): string[] {
  const low = text.toLowerCase();
  const toks = low.match(RAW_WORD_TOKEN_RE) || [];
  const out = toks.slice();
  for (let i = 0; i < toks.length - 1; i += 1) {
    out.push(`${toks[i]} ${toks[i + 1]}`);
  }
  return out;
}

export function combinedCleanText(input: ClassifierV13Input): string {
  const n = stripBoilerplate(input.channelName || '', true);
  const d = stripBoilerplate(input.description || '', true);
  const bio = `${n} ${n} ${d}`;
  const titleText = (input.titles || [])
    .filter((t) => Boolean(t))
    .map((t) => stripBoilerplate(t, true))
    .join(' ');
  return `${bio} ${titleText}`;
}

export function v13WordAnalyzer(text: string): string[] {
  const low = text.toLowerCase();
  const raw = low.match(V13_WORD_RE) || [];
  const toks = raw.filter(
    (t) => !STOPWORDS.has(t) && !CREATOR_NOISE_TOKENS.has(t) && !DIGITS_ONLY_RE.test(t),
  );
  const out = toks.slice();
  for (let i = 0; i < toks.length - 1; i += 1) {
    out.push(`${toks[i]} ${toks[i + 1]}`);
  }
  const cjkRuns = low.match(CJK_RE) || [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length >= 2) {
      for (let i = 0; i < chars.length - 1; i += 1) {
        out.push(chars[i] + chars[i + 1]);
      }
      for (let i = 0; i < chars.length - 2; i += 1) {
        out.push(chars[i] + chars[i + 1] + chars[i + 2]);
      }
    }
  }
  return out;
}

/**
 * Exact replica of sklearn TfidfVectorizer(analyzer='char_wb', ngram_range=(minN, maxN)).
 */
export function charWbNgrams(text: string, minN: number, maxN: number): string[] {
  const normalized = text.toLowerCase().replace(/\s\s+/g, ' ');
  const out: string[] = [];
  const words = normalized.split(/\s+/);
  for (const rawWord of words) {
    if (!rawWord) continue;
    const chars = Array.from(` ${rawWord} `);
    const wLen = chars.length;
    for (let n = minN; n <= Math.min(maxN, wLen); n += 1) {
      for (let i = 0; i <= wLen - n; i += 1) {
        out.push(chars.slice(i, i + n).join(''));
      }
    }
  }
  return out;
}

function countHits(rx: RegExp, text: string): number {
  if (!text) return 0;
  rx.lastIndex = 0;
  const matches = text.match(rx);
  return matches ? matches.length : 0;
}

/**
 * Exact 21 CORE_FEATS array (matches revalidate_all.py CORE_FEATS ordering verbatim):
 *   0  v_exec_share
 *   1  v_edu_share
 *   2  v_inst_share
 *   3  v_ind_share
 *   4  v_any_t_share
 *   5  v_strong_t_share
 *   6  v_distinct_t_families
 *   7  v_inv_share
 *   8  v_mktinst_share
 *   9  v_news_share
 *   10 v_persfin_share
 *   11 v_hype_share
 *   12 v_unrel_share
 *   13 v_t_minus_a_share
 *   14 bio_t_total
 *   15 bio_a_total
 *   16 bio_t_minus_a
 *   17 bio_only_t_mismatch
 *   18 bio_and_video_t_agree
 *   19 video_overrides_bio_t
 *   20 name_bio_t_vs_v_unrel
 */
export function extractDomainFeaturesC(input: ClassifierV13Input): number[] {
  const nameClean = stripBoilerplate(input.channelName || '', true);
  const descClean = stripBoilerplate(input.description || '', true);
  const rawTitles = (input.titles || []).filter((t) => String(t || '').trim().length > 0);
  const cleanTitles = rawTitles.map((t) => stripBoilerplate(t, true));
  const nTitles = rawTitles.length;
  const denom = Math.max(nTitles, 1);

  let vExec = 0, vEdu = 0, vInst = 0, vInd = 0;
  let vAnyT = 0, vStrongT = 0;
  let vInv = 0, vMktInst = 0, vNews = 0, vPersFin = 0, vHype = 0, vUnrel = 0, vAnyA = 0;
  let famExec = 0, famEdu = 0, famInst = 0, famInd = 0;

  for (const ct of cleanTitles) {
    const he = countHits(RX_EXECUTION_G, ct);
    const hd = countHits(RX_TRADING_EDU_G, ct);
    const hi = countHits(RX_INSTRUMENTS_G, ct);
    const hn = countHits(RX_INDICATORS_G, ct);
    const hg = countHits(RX_GENERIC_TRADER_G, ct);

    if (he) { vExec += 1; famExec = 1; }
    if (hd) { vEdu += 1; famEdu = 1; }
    if (hi) { vInst += 1; famInst = 1; }
    if (hn) { vInd += 1; famInd = 1; }

    const isStrongT = he > 0 || hn > 0 || hi > 0;
    const isAnyT = isStrongT || hd > 0 || hg > 0;
    if (isStrongT) vStrongT += 1;
    if (isAnyT) vAnyT += 1;

    const hv = countHits(RX_INVESTING_EDU_G, ct);
    const hm = countHits(RX_MARKET_INST_G, ct);
    const hw = countHits(RX_FIN_NEWS_G, ct);
    const hp = countHits(RX_PERSONAL_FIN_G, ct);
    const hh = countHits(RX_HYPE_G, ct);
    const hu = countHits(RX_UNRELATED_G, ct);

    if (hv) vInv += 1;
    if (hm) vMktInst += 1;
    if (hw) vNews += 1;
    if (hp) vPersFin += 1;
    if (hh) vHype += 1;
    if (hu) vUnrel += 1;
    if (hv || hm || hw || hp || hh) vAnyA += 1;
  }

  const vExecS = nTitles ? vExec / denom : 0;
  const vEduS = nTitles ? vEdu / denom : 0;
  const vInstS = nTitles ? vInst / denom : 0;
  const vIndS = nTitles ? vInd / denom : 0;
  const vAnyTS = nTitles ? vAnyT / denom : 0;
  const vStrongTS = nTitles ? vStrongT / denom : 0;
  const vInvS = nTitles ? vInv / denom : 0;
  const vMktInstS = nTitles ? vMktInst / denom : 0;
  const vNewsS = nTitles ? vNews / denom : 0;
  const vPersFinS = nTitles ? vPersFin / denom : 0;
  const vHypeS = nTitles ? vHype / denom : 0;
  const vUnrelS = nTitles ? vUnrel / denom : 0;
  const vAnyAS = nTitles ? vAnyA / denom : 0;

  const nmStrongT =
    RX_EXECUTION_1.test(nameClean) || RX_INSTRUMENTS_1.test(nameClean) || RX_INDICATORS_1.test(nameClean) ? 1 : 0;
  const nmGentr = RX_GENERIC_TRADER_1.test(nameClean) ? 1 : 0;

  const be = Math.min(countHits(RX_EXECUTION_G, descClean), 8);
  const bd = Math.min(countHits(RX_TRADING_EDU_G, descClean), 8);
  const bi = Math.min(countHits(RX_INSTRUMENTS_G, descClean), 8);
  const bn = Math.min(countHits(RX_INDICATORS_G, descClean), 8);
  const bg = Math.min(countHits(RX_GENERIC_TRADER_G, descClean), 8);
  const bv = Math.min(countHits(RX_INVESTING_EDU_G, descClean), 8);
  const bm = Math.min(countHits(RX_MARKET_INST_G, descClean), 8);
  const bw = Math.min(countHits(RX_FIN_NEWS_G, descClean), 8);
  const bp = Math.min(countHits(RX_PERSONAL_FIN_G, descClean), 8);
  const bh = Math.min(countHits(RX_HYPE_G, descClean), 8);

  const bioTTot = be + bd + bi + bn + 0.5 * bg;
  const bioATot = bv + bm + bw + bp + bh;
  const bioHasT = bioTTot >= 1 || nmStrongT > 0 || nmGentr > 0;

  const bioOnlyTMismatch = nTitles >= 3 && bioHasT && vAnyTS < 0.2 ? 1 : 0;
  const bioAndVideoTAgree = bioHasT && vAnyTS >= 0.4 ? 1 : 0;
  const videoOverridesBioT = nTitles >= 3 && bioATot >= bioTTot && vStrongTS >= 0.5 ? 1 : 0;
  const nameBioTVsVUnrel = nTitles >= 3 && bioHasT && vUnrelS >= 0.2 && vStrongTS < 0.2 ? 1 : 0;

  return [
    vExecS,
    vEduS,
    vInstS,
    vIndS,
    vAnyTS,
    vStrongTS,
    famExec + famEdu + famInst + famInd,
    vInvS,
    vMktInstS,
    vNewsS,
    vPersFinS,
    vHypeS,
    vUnrelS,
    vAnyTS - vAnyAS,
    bioTTot,
    bioATot,
    bioTTot - bioATot,
    bioOnlyTMismatch,
    bioAndVideoTAgree,
    videoOverridesBioT,
    nameBioTVsVUnrel,
  ];
}

/**
 * Exact 7 vendor_hype_features (matches revalidate_all.py verbatim).
 */
export function extractVendorHypeFeaturesV(input: ClassifierV13Input): number[] {
  const titles = input.titles || [];
  const rawBio = `${input.channelName || ''} ${input.description || ''}`;
  const rawAll = `${rawBio} ${titles.join(' ')}`;
  const nTit = Math.max(titles.length, 1);

  const vHitsBio = Math.min(countHits(RX_VENDOR_BROKER_G, rawBio), 10);
  let vHitsTitCount = 0;
  for (const t of titles) {
    if (RX_VENDOR_BROKER_1.test(t || '')) vHitsTitCount += 1;
  }
  const vHitsTit = vHitsTitCount / nTit;
  const nCommUrl = Math.min(countHits(RX_COMM_URL_G, rawAll), 6);
  const hasTgWa = RX_TG_WA_BIO.test(rawBio) ? 1 : 0;
  const hasBrokerWords = RX_BROKER_WORDS.test(rawAll) ? 1 : 0;
  const hasEaVendor = RX_EA_VENDOR.test(rawBio) ? 1 : 0;
  const hasFlipRoi = RX_FLIP_ROI.test(rawAll) ? 1 : 0;

  return [vHitsBio, vHitsTit, nCommUrl, hasTgWa, hasBrokerWords, hasEaVendor, hasFlipRoi];
}

/**
 * Exact 6 extract_url_domain_features (matches train_v13_full.py verbatim).
 */
export function extractUrlDomainFeaturesU(input: ClassifierV13Input): number[] {
  const rawBio = `${input.channelName || ''} ${input.description || ''}`;
  const extractedBioUrls = rawBio.match(URL_EXTRACT_RE) || [];
  const urls = [...(input.links || []), ...extractedBioUrls];
  const domains: string[] = [];
  let hasAffQuery = 0;
  for (const u of urls) {
    const us = String(u || '');
    if (AFF_QUERY_RE.test(us)) hasAffQuery = 1;
    try {
      const parsed = new URL(/^https?:\/\//i.test(us) ? us : `https://${us}`);
      const host = parsed.hostname.toLowerCase().replace(/^w+/, (m) => (m.startsWith('www.') ? '' : m));
      // Mirror Python host.lower().lstrip("www.") carefully:
      const pyHost = parsed.hostname.toLowerCase().replace(/^[w.]+/, '');
      if (pyHost && pyHost.includes('.')) domains.push(pyHost);
      else if (host && host.includes('.')) domains.push(host);
    } catch {
      // Ignore malformed URLs just like Python's try/except.
    }
  }
  const joined = domains.join(' ');
  const uniqueDomainCount = new Set(domains).size;
  const nTradingDom = TRUSTED_TRADING_DOMAINS.reduce((s, d) => s + (joined.includes(d) ? 1 : 0), 0);
  const nBrokerDom = BROKER_AFFILIATE_DOMAINS.reduce((s, d) => s + (joined.includes(d) ? 1 : 0), 0);
  const hasTgWa = URL_TG_WA_RE.test(`${rawBio} ${joined}`) ? 1 : 0;
  const hasOfficialBroker = OFFICIAL_BROKER_RE.test(rawBio) ? 1 : 0;

  return [
    Math.min(uniqueDomainCount, 6),
    Math.min(nTradingDom, 4),
    Math.min(nBrokerDom, 4),
    hasAffQuery,
    hasTgWa,
    hasOfficialBroker,
  ];
}

/**
 * Computes sublinear L2-normalized TF-IDF dot-product contribution for one
 * vectorizer part (word or char) shifted by `colOffset` inside `coef`.
 */
export function tfidfWeightedLogits(
  tokens: string[],
  part: TfidfPart,
  coef: number[][],
  colOffset: number,
  outLogits: number[],
): void {
  if (!tokens.length) return;
  const counts = new Map<number, number>();
  const vocab = part.vocab;
  for (const tok of tokens) {
    const idx = Object.prototype.hasOwnProperty.call(vocab, tok) ? vocab[tok] : undefined;
    if (idx !== undefined) {
      counts.set(idx, (counts.get(idx) || 0) + 1);
    }
  }
  if (!counts.size) return;
  const weights: Array<[number, number]> = [];
  let normSq = 0;
  for (const [idx, count] of counts.entries()) {
    const w = (1 + Math.log(count)) * part.idf[idx];
    weights.push([idx, w]);
    normSq += w * w;
  }
  const norm = Math.sqrt(normSq);
  if (!(norm > 0)) return;
  const invNorm = 1 / norm;
  for (const [idx, w] of weights) {
    const nw = w * invNorm;
    const col = colOffset + idx;
    for (let c = 0; c < coef.length; c += 1) {
      outLogits[c] += coef[c][col] * nw;
    }
  }
}

export function softmax(logits: number[]): number[] {
  let maxLogit = -Infinity;
  for (let i = 0; i < logits.length; i += 1) {
    if (logits[i] > maxLogit) maxLogit = logits[i];
  }
  const exps = logits.map((v) => Math.exp(v - maxLogit));
  let sum = 0;
  for (let i = 0; i < exps.length; i += 1) sum += exps[i];
  return exps.map((v) => v / sum);
}

export function linearProba(
  features: number[],
  model: { coef: number[][]; intercept: number[] },
): number[] {
  const logits = model.intercept.slice();
  for (let c = 0; c < model.coef.length; c += 1) {
    const row = model.coef[c];
    let acc = logits[c];
    for (let i = 0; i < features.length; i += 1) {
      acc += row[i] * features[i];
    }
    logits[c] = acc;
  }
  return softmax(logits);
}
