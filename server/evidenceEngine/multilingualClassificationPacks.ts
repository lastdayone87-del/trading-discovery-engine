/**
 * Governed multilingual classification vocabulary.
 *
 * This module is the single source of truth for language-pack phrases shared by
 * the deterministic providers, the trading-signal taxonomy, and C5 contextual
 * composition. Keeping it dependency-free prevents the taxonomy and the
 * composition layer from drifting into separate vocabularies.
 */

export interface MultilingualClassificationPack {
  languageCode:
    | 'en' | 'de' | 'fr' | 'es' | 'it' | 'nl' | 'ja' | 'da' | 'sv' | 'no' | 'ar' | 'zh' | 'ms'
    | 'th' | 'hi' | 'gu' | 'ta' | 'ko' | 'ru' | 'tr' | 'vi' | 'pt' | 'id';
  executionTerms: string[];
  educationalTerms: string[];
  businessNewsTerms: string[];
  genericFinanceTerms: string[];
  hypeTerms: string[];
  motivationTerms: string[];
}

export const MULTILINGUAL_CLASSIFICATION_PACKS: Record<MultilingualClassificationPack['languageCode'], MultilingualClassificationPack> = {
  en: {
    languageCode: 'en',
    executionTerms: [
      'trade setup', 'entry and stop loss', 'position sizing', 'risk per trade', 'order flow',
      'market structure', 'backtesting', 'trade review', 'trading journal', 'fair value gap', 'fvg',
      'order block', 'liquidity sweep', 'supply and demand', 'vwap', 'elliott wave', 'prop firm',
      'funded account', 'funded trader', 'scalping', 'swing trading', 'day trading', 'stop loss',
      'take profit', 'win rate', 'drawdown', 'lot size', 'tradingview', 'metatrader', 'ninjatrader',
      'tradovate', 'ftmo', 'topstep', 'apex trader', 'break of structure', 'change of character',
      'paper trading', 'tape reading', 'bookmap', 'footprint chart', 'volume profile',
    ],
    educationalTerms: [
      'step by step trading', 'trading lesson', 'strategy breakdown', 'how i manage risk',
      'chart analysis', 'live execution', 'smc', 'ict concepts', 'smart money concepts',
      'candlestick pattern', 'support and resistance', 'price action', 'technical analysis',
    ],
    businessNewsTerms: ['business news', 'company earnings news', 'economic headlines', 'market news bulletin'],
    genericFinanceTerms: ['personal finance', 'saving money', 'passive income', 'dividend portfolio', 'long term investing', 'retirement planning'],
    hypeTerms: ['100x crypto', 'next bitcoin', 'guaranteed profit', 'crypto gem', 'moonshot', 'get rich quick'],
    motivationTerms: ['millionaire mindset', 'success motivation', 'financial freedom motivation', 'hustle motivation']
  },
  de: {
    languageCode: 'de',
    executionTerms: ['trade einstieg', 'stop loss', 'positionsgröße', 'risiko pro trade', 'markttechnik', 'orderflow', 'trading journal', 'strategie backtest'],
    educationalTerms: ['trading lernen', 'strategie erklärt', 'chartanalyse', 'trade analyse', 'fehleranalyse', 'trading ausbildung'],
    businessNewsTerms: ['wirtschaftsnachrichten', 'unternehmensnachrichten', 'börse aktuell nachrichten'],
    genericFinanceTerms: ['finanzielle freiheit', 'passives einkommen', 'dividenden depot', 'etf sparplan', 'altersvorsorge'],
    hypeTerms: ['krypto 100x', 'garantierter gewinn', 'nächster bitcoin', 'schnell reich'],
    motivationTerms: ['erfolgs mindset', 'millionär mindset', 'motivation zum erfolg']
  },
  fr: {
    languageCode: 'fr',
    executionTerms: ['plan de trading', 'gestion du risque', 'journal de trading', 'carnet d’ordres', "carnet d'ordres", 'point d’entrée', 'stop loss', 'backtest stratégie'],
    educationalTerms: ['formation trading', 'stratégie expliquée', 'analyse de trade', 'analyse technique', 'cours de trading'],
    businessNewsTerms: ['actualité économique', 'actualités des entreprises', 'journal économique'],
    genericFinanceTerms: ['finances personnelles', 'revenus passifs', 'portefeuille dividendes', 'investissement long terme', 'gestion de patrimoine'],
    hypeTerms: ['crypto x100', 'gain garanti', 'prochaine pépite crypto', 'devenir riche vite'],
    motivationTerms: ['mentalité de millionnaire', 'motivation réussite', 'liberté financière motivation']
  },
  es: {
    languageCode: 'es',
    executionTerms: ['plan de trading', 'gestión de riesgo', 'diario de trading', 'punto de entrada', 'stop loss', 'flujo de órdenes', 'backtest de estrategia'],
    educationalTerms: ['curso de trading', 'estrategia explicada', 'análisis de operaciones', 'análisis técnico', 'clase de trading'],
    businessNewsTerms: ['noticias económicas', 'noticias empresariales', 'informativo bursátil'],
    genericFinanceTerms: ['finanzas personales', 'ingresos pasivos', 'cartera de dividendos', 'inversión a largo plazo', 'ahorro e inversión'],
    hypeTerms: ['cripto x100', 'ganancia garantizada', 'próxima gema cripto', 'hazte rico rápido'],
    motivationTerms: ['mentalidad millonaria', 'motivación para el éxito', 'libertad financiera motivación']
  },
  it: {
    languageCode: 'it',
    executionTerms: ['piano di trading', 'gestione del rischio', 'diario di trading', 'punto di ingresso', 'stop loss', 'book ordini', 'backtest strategia'],
    educationalTerms: ['corso di trading', 'strategia spiegata', 'analisi delle operazioni', 'analisi tecnica', 'lezione di trading'],
    businessNewsTerms: ['notizie economiche', 'notizie aziendali', 'telegiornale economico'],
    genericFinanceTerms: ['finanza personale', 'rendita passiva', 'portafoglio dividendi', 'investimento a lungo termine', 'piano pensione'],
    hypeTerms: ['crypto x100', 'profitto garantito', 'prossima gemma crypto', 'diventa ricco subito'],
    motivationTerms: ['mentalità da milionario', 'motivazione al successo', 'libertà finanziaria motivazione']
  },
  nl: {
    languageCode: 'nl',
    executionTerms: ['handelsplan', 'risicomanagement', 'tradingdagboek', 'instappunt', 'stop loss', 'orderboek', 'strategie backtest'],
    educationalTerms: ['leren traden', 'strategie uitgelegd', 'trade analyse', 'technische analyse', 'trading cursus'],
    businessNewsTerms: ['economisch nieuws', 'bedrijfsnieuws', 'financieel journaal'],
    genericFinanceTerms: ['persoonlijke financiën', 'passief inkomen', 'dividendportefeuille', 'lange termijn beleggen', 'pensioenbeleggen'],
    hypeTerms: ['crypto 100x', 'gegarandeerde winst', 'volgende crypto parel', 'snel rijk'],
    motivationTerms: ['miljonairsmentaliteit', 'succesmotivatie', 'financiële vrijheid motivatie']
  },
  da: {
    languageCode: 'da', executionTerms: ['handelsplan', 'risikostyring', 'indgangspunkt', 'stop loss', 'aktiehandel', 'strategi backtest'], educationalTerms: ['lær trading', 'teknisk analyse', 'handelsstrategi'], businessNewsTerms: ['erhvervsnyheder', 'markedsnyheder'], genericFinanceTerms: ['privatøkonomi', 'passiv indkomst', 'langsigtet investering'], hypeTerms: ['garanteret gevinst', 'bliv rig hurtigt'], motivationTerms: ['millionær tankegang']
  },
  no: {
    languageCode: 'no', executionTerms: ['handelsplan', 'risikostyring', 'inngangspunkt', 'stop loss', 'aksjehandel', 'strategi backtest'], educationalTerms: ['lær trading', 'teknisk analyse', 'handelsstrategi'], businessNewsTerms: ['næringslivsnyheter', 'markedsnyheter'], genericFinanceTerms: ['privatøkonomi', 'passiv inntekt', 'langsiktig investering'], hypeTerms: ['garantert gevinst', 'bli rik fort'], motivationTerms: ['millionærmentalitet']
  },
  sv: {
    languageCode: 'sv', executionTerms: ['handelsplan', 'riskhantering', 'ingångspunkt', 'stop loss', 'aktiehandel', 'strategi backtest'], educationalTerms: ['lär dig trading', 'teknisk analys', 'handelsstrategi'], businessNewsTerms: ['ekonominyheter', 'marknadsnyheter'], genericFinanceTerms: ['privatekonomi', 'passiv inkomst', 'långsiktigt sparande'], hypeTerms: ['garanterad vinst', 'bli rik snabbt'], motivationTerms: ['miljonärstänkande']
  },
  ar: {
    languageCode: 'ar',
    executionTerms: ['خطة التداول', 'إدارة المخاطر', 'نقطة الدخول', 'وقف الخسارة', 'تداول الأسهم', 'حركة السعر', 'سكالبينج', 'مضاربة', 'صفقات لايف', 'وقف الخسارة المتحرك', 'السيولة', 'لایف ترید'],
    educationalTerms: ['تعليم التداول', 'تحليل فني', 'استراتيجية التداول', 'كورس تداول', 'تعلم التداول', 'تحلیل تکنیکال'],
    businessNewsTerms: ['أخبار اقتصادية', 'أخبار السوق'],
    genericFinanceTerms: ['التمويل الشخصي', 'دخل سلبي', 'استثمار طويل الأجل', 'توزيعات الأرباح'],
    hypeTerms: ['ربح مضمون', 'ثراء سريع', 'توصيات مجانية'],
    motivationTerms: ['عقلية المليونير']
  },
  zh: {
    languageCode: 'zh',
    executionTerms: ['交易计划', '风险管理', '入场点', '止损', '股票交易', '策略回测', '回测', '价格行为', '订单流', '流动性', '实盘交易', '日内交易', '波段交易', '短线交易', '交易系统', '做多', '做空', '停損', '停利', '盤面解析'],
    educationalTerms: ['交易教学', '技术分析', '交易策略', '技術分析教學', '交易課程', '均线', '布林带'],
    businessNewsTerms: ['财经新闻', '市场新闻', '经济新闻'],
    genericFinanceTerms: ['个人理财', '被动收入', '长期投资', '价值投资', '股息', '指数基金'],
    hypeTerms: ['保证盈利', '快速致富', '百倍币', '1000x潜力币'],
    motivationTerms: ['百万富翁思维']
  },
  ms: {
    languageCode: 'ms', executionTerms: ['pelan dagangan', 'pengurusan risiko', 'titik masuk', 'henti rugi', 'dagangan saham'], educationalTerms: ['belajar berdagang', 'analisis teknikal', 'strategi dagangan'], businessNewsTerms: ['berita ekonomi', 'berita pasaran'], genericFinanceTerms: ['kewangan peribadi', 'pendapatan pasif', 'pelaburan jangka panjang'], hypeTerms: ['untung dijamin', 'cepat kaya'], motivationTerms: ['minda jutawan']
  },
  ja: {
    languageCode: 'ja',
    executionTerms: ['エントリーポイント', '損切り', '資金管理', 'トレード日誌', '板読み', '注文フロー', 'ストラテジー検証', 'スキャルピング', 'デイトレ', 'スイングトレード', 'プライスアクション'],
    educationalTerms: ['トレード講座', '手法解説', 'トレード振り返り', 'テクニカル分析', '初心者向けfx', 'エリオット波動'],
    businessNewsTerms: ['経済ニュース', '企業ニュース', 'マーケットニュース速報'],
    genericFinanceTerms: ['家計管理', '資産形成', '配当金生活', '長期投資', '投資信託', '新nisa'],
    hypeTerms: ['仮想通貨100倍', '必ず儲かる', '次のビットコイン', '億り人確実'],
    motivationTerms: ['億万長者マインド', '成功者マインド', 'モチベーション動画']
  },
  th: {
    languageCode: 'th',
    executionTerms: ['เทรดทอง', 'จุดเข้าเทรด', 'วางแผนเทรด', 'บริหารความเสี่ยง', 'สวิงเทรด', 'เดย์เทรด', 'แบ็คเทสต์', 'โครงสร้างราคา', 'ออเดอร์ทอง', 'เทรดฟอเร็กซ์', 'ตั้ง sl', 'กลยุทธ์เทรด'],
    educationalTerms: ['สอนเทรด', 'วิเคราะห์กราฟทองคำ', 'วิเคราะห์กราฟ', 'เทคนิคเทรด', 'เทรดเดอร์', 'เรียนเทรด'],
    businessNewsTerms: ['ข่าวเศรษฐกิจ', 'ข่าวการเงิน', 'ข่าวตลาดหุ้น'],
    genericFinanceTerms: ['การเงินส่วนบุคคล', 'ออมเงิน', 'กองทุนรวม', 'ลงทุนระยะยาว', 'หุ้นปันผล'],
    hypeTerms: ['กำไรการันตี', 'รวยเร็ว', 'ซิกแนลฟรี'],
    motivationTerms: ['แนวคิดเศรษฐี', 'แรงบันดาลใจความสำเร็จ']
  },
  hi: {
    languageCode: 'hi',
    executionTerms: ['इंट्राडे ट्रेडिंग', 'स्टॉप लॉस', 'स्कैल्पिंग', 'प्राइस एक्शन', 'ऑप्शन ट्रेडिंग', 'बैकटेस्ट', 'पेपर ट्रेडिंग', 'रिस्क मैनेजमेंट', 'स्विंग ट्रेडिंग', 'ट्रेडिंग सेटअप', 'बैंक निफ्टी'],
    educationalTerms: ['ट्रेडिंग कोर्स', 'कैंडलस्टिक पैटर्न', 'सपोर्ट और रेजिस्टेंस', 'चार्ट एनालिसिस', 'ट्रेडिंग साइकोलॉजी', 'ट्रेडिंग सीखें'],
    businessNewsTerms: ['बिजनेस न्यूज़', 'शेयर बाजार समाचार', 'आर्थिक समाचार'],
    genericFinanceTerms: ['पर्सनल फाइनेंस', 'म्यूचुअल फंड', 'लॉन्ग टर्म इन्वेस्टिंग', 'पैसे कैसे बचाएं', 'इनकम टैक्स'],
    hypeTerms: ['पक्का मुनाफा', 'जल्दी अमीर बनें', 'फ्री टिप्स', '100x क्रिप्टो'],
    motivationTerms: ['सफलता की प्रेरणा', 'मिलियनेयर माइंडसेट']
  },
  gu: {
    languageCode: 'gu',
    executionTerms: ['ઇન્ટ્રાડે ટ્રેડિંગ', 'સ્ટોપ લોસ', 'સ્વિંગ ટ્રેડિંગ', 'ઓપ્શન ટ્રેડિંગ', 'પ્રાઇસ એક્શન'],
    educationalTerms: ['ટ્રેડિંગ શીખો', 'ચાર્ટ એનાલિસિસ', 'કેન્ડલસ્ટિક પેટર્ન', 'ટેકનિકલ એનાલિસિસ'],
    businessNewsTerms: ['બિઝનેસ ન્યૂઝ', 'શેરબજાર સમાચાર'],
    genericFinanceTerms: ['પર્સનલ ફાઇનાન્સ', 'મ્યુચ્યુઅલ ફંડ', 'લાંબા ગાળાનું રોકાણ'],
    hypeTerms: ['ગેરંટેડ નફો', 'જલ્દી અમીર બનો'],
    motivationTerms: ['સફળતાની પ્રેરણા']
  },
  ta: {
    languageCode: 'ta',
    executionTerms: ['இன்ட்ராடே டிரேடிங்', 'ஸ்விங் டிரேட்', 'ஸ்டாப் லாஸ்', 'ஆப்ஷன் டிரேடிங்', 'ஃபாரெக்ஸ் டிரேடிங்', 'பங்கு சந்தை வர்த்தகம்'],
    educationalTerms: ['டிரேடிங் கற்றுக்கொள்ள', 'டெக்னிக்கல் அனாலிசிஸ்', 'கேண்டில்ஸ்டிக்', 'சார்ட் அனாலிசிஸ்'],
    businessNewsTerms: ['வணிகச் செய்திகள்', 'பங்குச்சந்தை செய்திகள்'],
    genericFinanceTerms: ['தனிநபர் நிதி', 'பரஸ்பர நிதி', 'நீண்ட கால முதலீடு'],
    hypeTerms: ['உறுதியான லாபம்', 'விரைவில் பணக்காரர்'],
    motivationTerms: ['வெற்றி உந்துதல்']
  },
  ko: {
    languageCode: 'ko',
    executionTerms: ['매매기법', '손절', '익절', '단타', '스캘핑', '실전매매', '거래일지', '돌파매매', '리테스트', '선물거래'],
    educationalTerms: ['차트분석', '기술적분석', '매매강의', '트레이딩 강의', '프라이스액션'],
    businessNewsTerms: ['경제뉴스', '증시뉴스', '시장뉴스'],
    genericFinanceTerms: ['재테크', '배당주', '장기투자', '적립식 투자', '노후준비'],
    hypeTerms: ['수익보장', '무조건 수익', '급등코인'],
    motivationTerms: ['부자 마인드', '성공 동기부여']
  },
  ru: {
    languageCode: 'ru',
    executionTerms: ['торговая стратегия', 'риск-менеджмент', 'стоп-лосс', 'тейк-профит', 'точка входа', 'скальпинг', 'интрадей', 'бэктест', 'ордер блок', 'ликвидность', 'трейдинг', 'сделка'],
    educationalTerms: ['обучение трейдингу', 'технический анализ', 'анализ графика', 'кластерный анализ', 'свечной анализ'],
    businessNewsTerms: ['экономические новости', 'новости рынка', 'деловые новости'],
    genericFinanceTerms: ['личные финансы', 'пассивный доход', 'долгосрочные инвестиции', 'дивидендный портфель'],
    hypeTerms: ['гарантированная прибыль', 'быстрый заработок', '100x крипта'],
    motivationTerms: ['мышление миллионера', 'мотивация успеха']
  },
  tr: {
    languageCode: 'tr',
    executionTerms: ['işlem planı', 'risk yönetimi', 'zarar durdur', 'stop loss', 'likidite', 'order block', 'scalping', 'day trading', 'giriş noktası', 'piyasa yapısı'],
    educationalTerms: ['teknik analiz', 'price action', 'mum formasyonları', 'grafik analizi', 'borsa eğitimi', 'trade eğitimi'],
    businessNewsTerms: ['ekonomi haberleri', 'piyasa haberleri'],
    genericFinanceTerms: ['kişisel finans', 'temettü', 'uzun vadeli yatırım', 'pasif gelir'],
    hypeTerms: ['garanti kazanç', 'hızlı zenginlik', 'ücretsiz sinyal'],
    motivationTerms: ['milyoner zihniyeti', 'başarı motivasyonu']
  },
  vi: {
    languageCode: 'vi',
    executionTerms: ['kế hoạch giao dịch', 'quản lý rủi ro', 'cắt lỗ', 'chốt lời', 'điểm vào lệnh', 'hành động giá', 'cấu trúc thị trường', 'thanh khoản', 'backtest'],
    educationalTerms: ['phân tích kỹ thuật', 'học trading', 'mô hình nến', 'chiến lược giao dịch', 'khóa học trading'],
    businessNewsTerms: ['tin kinh tế', 'tin thị trường', 'tin tài chính'],
    genericFinanceTerms: ['tài chính cá nhân', 'đầu tư dài hạn', 'thu nhập thụ động', 'cổ tức'],
    hypeTerms: ['lợi nhuận đảm bảo', 'làm giàu nhanh', 'tín hiệu miễn phí'],
    motivationTerms: ['tư duy triệu phú', 'động lực thành công']
  },
  pt: {
    languageCode: 'pt',
    executionTerms: ['plano de trade', 'gerenciamento de risco', 'diário de trade', 'ponto de entrada', 'stop loss', 'fluxo de ordens', 'ação do preço', 'estrutura de mercado', 'day trade', 'swing trade'],
    educationalTerms: ['curso de trade', 'análise técnica', 'análise gráfica', 'padrões de candlestick', 'operar na bolsa'],
    businessNewsTerms: ['notícias econômicas', 'notícias do mercado'],
    genericFinanceTerms: ['finanças pessoais', 'renda passiva', 'dividendos', 'investimento de longo prazo', 'aposentadoria'],
    hypeTerms: ['lucro garantido', 'fique rico rápido', 'sinais grátis'],
    motivationTerms: ['mentalidade milionária', 'motivação sucesso']
  },
  id: {
    languageCode: 'id',
    executionTerms: ['rencana trading', 'manajemen risiko', 'titik masuk', 'stop loss', 'jurnal trading', 'price action', 'struktur pasar', 'likuiditas', 'scalping', 'swing trading'],
    educationalTerms: ['belajar trading', 'analisis teknikal', 'pola candlestick', 'strategi trading', 'kelas trading'],
    businessNewsTerms: ['berita ekonomi', 'berita pasar', 'berita bisnis'],
    genericFinanceTerms: ['keuangan pribadi', 'pendapatan pasif', 'investasi jangka panjang', 'dividen'],
    hypeTerms: ['profit pasti', 'cepat kaya', 'sinyal gratis'],
    motivationTerms: ['mindset jutawan', 'motivasi sukses']
  }
};

/** Terms that are ordinary words outside a financial context. */
export const GENERIC_FINANCIAL_CONTEXT_TERMS: ReadonlySet<string> = new Set([
  'risk management', 'market analysis', 'technical analysis', 'chart analysis',
  'gestion du risque', 'analyse technique', 'risikomanagement', 'risikostyring',
  'riskhantering', 'gestione del rischio', 'gestión de riesgo',
  'pengurusan risiko', '风险管理', '資金管理', 'إدارة المخاطر', 'analisi tecnica',
  'análisis técnico', 'technische analyse', 'teknisk analys', 'teknisk analyse'
]);
