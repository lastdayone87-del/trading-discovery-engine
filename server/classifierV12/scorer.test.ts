import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLASSIFIER_V12_SOURCE_PICKLE_SHA256,
  buildClassifierV12Text,
  buildClassifierV12Snapshot,
  charWbAnalyzerNgrams,
  classifierV12Enabled,
  loadClassifierV12Artifact,
  scoreClassifierV12Snapshot,
  verifyClassifierV12ArtifactBytes,
  wordAnalyzerNgrams,
  __setClassifierV12ArtifactForTests,
} from './scorer.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Expected probabilities computed with the frozen Python sklearn artifact
// (clf_serving_lr_v12.pkl) on the frozen pooled-600 evaluation snapshots.
// Full 810-channel equivalence (pooled600 + gold210) was verified in the lab
// with max |delta p| < 1e-12 and zero tau=0.70 flips.
const FIXTURES = [{"snap": {"channelName": "RV FX TRADER", "description": "TRADER \nfx\ngold\nsilver \nbtc\nus oil\nus100\nus500\nlive trading", "titles": ["RV FX TRADER  is live"], "descriptions": ["live trading"]}, "pA": 0.025668920937577073, "pN": 0.0026426923967619426, "pT": 0.9716883866656609}, {"snap": {"channelName": "เทรดทอง", "description": "เพิ่มเพื่อนไลน์ @tradethongxauusd", "titles": ["เช็กก่อนนับคลื่นทุกครั้ง! กฎเหล็ก 3 ข้อของ Elliott Wave (คลื่น 1-2-3-4-5) ที่ห้ามผิดเด็ดขาด 🌊📏🐻🐂", "มือใหม่อยากเข้าใจ Elliott Wave เริ่มจากโครงสร้าง 5–3 นี้ก่อนเลยครับ 🌊📈🐻🐂", "ไม่ต้องนั่งเฝ้ากราฟทองทั้งวัน แค่เข้าใจนิสัย XAUUSD ใน 3 ช่วงเวลาหลักนี้ครับ ⏰🪙🐻🐂  #xauusd", "ทำไมทองคำถึงวิ่งแรงกว่าคู่เงินทั่วไป? 🪙⚡🐻🐂 #xauusd", "หัวใจของการพัฒนาตัวเองอย่างยั่งยืน: \"เทรดอย่างมีระบบและเก็บสถิติ (Backtest) #xauusd", "หัวใจของการอยู่ในตลาดทองคำและค่าเงินให้ได้ในระยะยาว คือการ \"คุมความเสี่ยงและเลือกความคุ้มค่า#xauusd", "สภาวะตลาดพื้นฐาน 3 แบบ Up-Trend : แนวโน้มขาขึ้น  Down-Trend : แนวโน้มขาลง  Sideway: ออกข้างในกรอบแคบ", "rading Sessions ของ 4 ศูนย์กลางการเงินโลก (ซิดนีย์, โตเกียว, ลอนดอน, นิวยอร์ก) #xauusd"], "descriptions": ["เซฟเก็บไว้เช็กก่อนนับคลื่นทุกครั้ง! กฎเหล็ก 3 ข้อของ Elliott Wave (คลื่น 1-2-3-4-5) ที่ห้ามผิดเด็ดขาด 🌊📏🐻🐂\n\n1️⃣ คลื่น 2: ห้ามย่อลงต่ำกว่าจุดเริ่มต้นคลื่น 1\n2️⃣ คลื่น 3: ห้ามสั้นที่สุดในบรรดาคลื่นส่ง 1, 3, 5\n3️⃣ คลื่น 4: ห้ามย่อลงมาซ้อนทับหัวคลื่น 1 (ในโครงสร้างมาตรฐาน)\n\nถ้ากราฟทำลายกฎข้อใดข้อหนึ่ง แ", "เฉลยที่มาของกราฟบนโลโก้ TradeThong! มือใหม่อยากเข้าใจ Elliott Wave เริ่มจากโครงสร้าง 5–3 นี้ก่อนเลยครับ 🌊📈🐻🐂\n\n🔹 คลื่นส่ง (Impulse): นับ 1-2-3-4-5 วิ่งตามแนวโน้มหลัก\n🔹 คลื่นพักตัว (Correction): นับ A-B-C ปรับฐานหลังจบ 5 คลื่น\n\nแค่มองออกว่ากราฟกำลังอยู่ในช่วง \"ส่ง\" หรือช่วง \"พัก\" ก็ช่วยให้วางแผนได้มีเ", "ไม่ต้องนั่งเฝ้ากราฟทองทั้งวัน แค่เข้าใจนิสัย XAUUSD ใน 3 ช่วงเวลาหลักนี้ครับ ⏰🪙🐻🐂\n\n☀️ Asia (เช้า): มักแกว่งในกรอบแคบ ระวังจังหวะหลอกในกรอบ\n🕰️ London (บ่าย): สภาพคล่องเริ่มเข้า มักเริ่มเลือกทางของวัน\n🌙 New York (ค่ำ): ซ้อนทับลอนดอน + มีข่าวสหรัฐฯ แรงเหวี่ยงสูงที่สุดของวัน\n\nหมายเหตุ: คลิปนี้จัดทำขึ้นเ", "เปิดซีซัน 2 ด้วยเรื่องที่คนสนใจทองคำ (XAUUSD) ต้องรู้ก่อนวางแผน: ทำไมทองคำถึงวิ่งแรงกว่าคู่เงินทั่วไป? 🪙⚡🐻🐂\n\nเพราะทองคำรับแรงกระแทกจากทั้งค่าเงินดอลลาร์ ทิศทางดอกเบี้ย และความเสี่ยงระดับโลก ทำให้จังหวะสวิงกว้างและเร็วกว่ามาก การ ลดขนาด Lot และเผื่อระยะ SL ให้เหมาะสม จึงสำคัญกว่าการเดาทิศทางครับ\n\nหมา", "ปิดจบซีรีส์ปูพื้นฐานทั้ง 8 ตอนด้วยหัวใจของการพัฒนาตัวเองอย่างยั่งยืน: \"เทรดอย่างมีระบบและเก็บสถิติ (Backtest)\" 📋📊🐻🐂\nสิ่งที่แยกการตัดสินใจอย่างมีระบบออกจากการเดา คือ:\n✅ มีกติกาการวิเคราะห์ จุดเข้า–ออก และ SL ที่ชัดเจนก่อนเริ่ม\n✅ ทดสอบย้อนหลังและจดบันทึกสถิติ (Win Rate, R:R, Max Drawdown)\n✅ ทบทวนและปร", "หัวใจของการอยู่ในตลาดทองคำและค่าเงินให้ได้ในระยะยาว ไม่ใช่การทายให้ถูกทุกครั้ง แต่คือการ \"คุมความเสี่ยงและเลือกความคุ้มค่า (R:R)\" ครับ ⚖️🐻🐂\n2 หลักคิดพื้นฐานที่ควรฝึกให้เป็นนิสัย:\n🔹 จำกัดความเสี่ยงต่อไม้ (เช่น 1–2%): เพื่อให้พอร์ตทนแรงกระแทกในช่วง Drawdown ได้\n🔹 ให้ความสำคัญกับ R:R: รู้จุดตัดขาดทุนที", "ก่อนจะวางแผนอะไรบนกราฟ ลองถอยมามองภาพรวมก่อนว่าตอนนี้ตลาดอยู่ในโหมดไหนครับ 📈📊🐻🐂\n\nสภาวะตลาดพื้นฐานมีแค่ 3 แบบ:\n🟢 Up-Trend: แนวโน้มขาขึ้น ยกฐานและยอดสูงขึ้นต่อเนื่อง\n🔴 Down-Trend: แนวโน้มขาลง กดฐานและยอดต่ำลงต่อเนื่อง\n🟡 Sideway: ออกข้างในกรอบแคบ ทิศทางไม่ชัด เหมาะกับการรอมากกว่าฝืนเข้า\n\nจำไว้ว่า \"การไ", "ตลาดเปิด 24 ชม. ก็จริง แต่ไม่จำเป็นต้องนั่งเฝ้าจอทั้งวันครับ 🌍⏰🐻🐂\nเข้าใจ Trading Sessions ของ 4 ศูนย์กลางการเงินโลก (ซิดนีย์, โตเกียว, ลอนดอน, นิวยอร์ก) จะช่วยให้เห็นภาพทันทีว่า:\n🔹 ช่วงเช้าฝั่งเอเชีย: วอลุ่มตลาดทองคำมักเคลื่อนไหวในกรอบแคบกว่า\n🔹 ช่วงบ่าย–ค่ำ (ลอนดอน–นิวยอร์ก): วอลุ่มสูงและมีข่าวเศรษฐ"]}, "pA": 0.48264487151764973, "pN": 0.08171205797404424, "pT": 0.435643070508306}, {"snap": {"channelName": "Blake Alewelt", "description": "Welcome to the channel!  I’m Blake Alewelt, Your Money Copilot. I help people take control of their personal finance, mindset, and real estate decisions. \n\nIf you want to learn how to save money, budget better, and build real financial freedom, you’re in the right place. I share simple, practical personal finance tips, daily savings challenges, budgeting strategies, and real examples from my own life, including saving $100/day for my wife’s new car.\n\nWhether you’re living paycheck to paycheck or just want better money habits, you’ll find videos on saving money, the savings challenge, budgeting, sinking funds, money market funds, high-yield savings, and long-term planning. My goal is to make financial education clear and approachable so you can take control of your money and create a better future. Subscribe and follow the journey!\n\nBlake Alewelt\nBlake@shieldlinefinancial.com\n#PersonalFinanceCoach #savingmoney #savingschallenge  #moneycoach \nImpact.com", "titles": ["VTI Portfolio Update: The Stock Market Just Bounced Back!", "SGOV Emergency Fund: Is This Treasury ETF Better Than a Savings Account?", "$28,000 VTI Portfolio Update: What Happened During the Market Selloff?", "Stop Budgeting for HOURS - Try This Budgeting App Instead", "Why your index fund is falling (it’s not just the market) #stockmarket #investing #finance", "Should You Sell NVIDIA Right Now? #NVDA #Trading #Stocks", "Are You Prepared For The Next Fed Rate Hike? My Cash Plan", "Everything changes tomorrow: Watch this number #stocks #inflation #fed"], "descriptions": ["The stock market just made a massive comeback! After watching our VTI investing portfolio fall nearly 6% last week, we experienced an incredible recovery during Thanksgiving week.\n\nIn this weekly stock market and portfolio update, we're breaking down what happened with Nvidia stock, President Trump'", "Is SGOV a good place to keep your emergency fund?!\n\nIn this video, I break down why I use the SGOV ETF (iShares 0–3 Month Treasury Bond ETF) for part of my emergency savings, how SGOV works, how much it currently pays, the potential tax benefits, and the important downsides compared with a high-yiel", "Our VTI investing challenge just had its wildest week yet.\n\nAfter more than eight months of investing every trading day, VTI briefly fell below the price where we made our VERY FIRST investment back on March 2nd.\n\nWe originally bought VTI at $339.09.\nThis week, I bought more at $338.93.\nAnd in just ", "How do we manage our family budget without spending hours tracking every transaction? In this October 2026 Budget With Me, I’m breaking down exactly how much our family made, where our money went, how much we invested and saved, and how I use Monarch Money to keep everything organized in about one m", "Nvidia Is Still Dragging on the Market!\n\nToday marks 180 trading days of this investing challenge we’ve been documenting since March 2. And one of the biggest stories in the market right now is still Nvidia.\n\nNvidia fell again today as investors continued reacting to the leadership crisis surroundin", "Nvidia Is Showing Us a BIG Problem With Market-Cap Index Funds!\n\nNvidia Stock has been one of the biggest drivers of the AI investment boom. But lately, it has also become one of the biggest sources of volatility.\n\nNvidia shares are down roughly 8.5% over the last five trading days and nearly 25% ov", "Day 177 of This Investing Challenge, And Inflation Just Came in HOT!\n\nToday we got the October Consumer Price Index (CPI Report), and inflation came in hotter than expected.\n\nHeadline CPI rose 0.4% for the month, compared with expectations for about 0.3%.\n\nCore CPI, which removes food and energy, al", "Day 176 of This Investing Challenge, And We’re Clawing Our Way Back!!\n\nAfter the huge market selloff last week, stocks have been working their way higher again.\n\nIf you missed that episode, the Nasdaq fell into correction territory, meaning it had dropped more than 10% from its recent high, while tr"]}, "pA": 0.42699151555694015, "pN": 0.07280467823186028, "pT": 0.5002038062111995}];

test('artifact loads, gz hash verifies, and source pickle hash is pinned', () => {
  __setClassifierV12ArtifactForTests(null);
  const artifact = loadClassifierV12Artifact();
  assert.equal(artifact.sourcePickleSha256, CLASSIFIER_V12_SOURCE_PICKLE_SHA256);
  assert.equal(artifact.sourcePickleSha256.length, 64);
  assert.equal(artifact.word.idf.length, 40000);
  assert.equal(artifact.char.idf.length, 40000);
  assert.equal(artifact.coef.length, 3);
  assert.equal(artifact.coef[0].length, 80000);
});

test('artifact hash verification rejects tampered bytes', () => {
  const gz = readFileSync(join(process.cwd(), 'server', 'classifierV12', 'model.json.gz'));
  const tampered = Buffer.from(gz);
  tampered[tampered.length - 10] ^= 0xff;
  assert.throws(() => verifyClassifierV12ArtifactBytes(tampered), /ARTIFACT_HASH_MISMATCH/);
});

test('scores match the frozen Python model on evaluation fixtures', () => {
  for (const fixture of FIXTURES) {
    const scores = scoreClassifierV12Snapshot(fixture.snap);
    assert.ok(Math.abs(scores.pT - fixture.pT) < 1e-9, `pT ${scores.pT} != ${fixture.pT}`);
    assert.ok(Math.abs(scores.pN - fixture.pN) < 1e-9, `pN ${scores.pN} != ${fixture.pN}`);
    assert.ok(Math.abs(scores.pA - fixture.pA) < 1e-9, `pA ${scores.pA} != ${fixture.pA}`);
    assert.ok(Math.abs(scores.pT + scores.pN + scores.pA - 1) < 1e-12);
  }
});

test('training text composition duplicates channel name and interleaves title+description', () => {
  const text = buildClassifierV12Text({
    channelName: 'Chan',
    description: 'About',
    titles: ['T1', 'T2'],
    descriptions: ['D1', 'D2'],
  });
  assert.equal(text, 'Chan Chan About T1 D1 T2 D2');
});

test('word analyzer matches Python \\w semantics (marks break tokens, bigrams join)', () => {
  // Thai combining marks (U+0E37) are not Python \w chars: tokens fragment.
  const thai = wordAnalyzerNgrams('ab\u0e37cd xy');
  assert.deepEqual(thai.slice(0, 2), ['ab', 'cd']);
  const en = wordAnalyzerNgrams('Live Trading Gold');
  assert.deepEqual(en, ['live', 'trading', 'gold', 'live trading', 'trading gold']);
});

test('char_wb analyzer pads words, respects short-word rule, and keeps surrogate pairs intact', () => {
  // Exact sklearn char_wb output for 'a ab cd': the 1-char word emits only
  // its single padded 3-gram; 'ab'/'cd' emit 3/4/5-grams with edge padding.
  assert.deepEqual(charWbAnalyzerNgrams('a ab cd'), [' a ', ' ab', 'ab ', ' ab ', ' cd', 'cd ', ' cd ']);
  const emoji = charWbAnalyzerNgrams('a\u{1F600}b');
  assert.ok(
    emoji.every((gram) => ![...gram].some((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return cp >= 0xd800 && cp <= 0xdfff;
    })),
    'no lone surrogates',
  );
  assert.ok(emoji.some((gram) => gram.includes('\u{1F600}')));
});

test('vocabulary lookup ignores Object.prototype members and connector punctuation beyond underscore', () => {
  // 'constructor'/'toString' as n-grams must not resolve via Object.prototype.
  const scores = scoreClassifierV12Snapshot({
    channelName: 'constructor toString __proto__',
    description: 'Live trading gold futures',
    titles: ['constructor'],
    descriptions: [],
  });
  assert.ok(Number.isFinite(scores.pT) && Number.isFinite(scores.pN) && Number.isFinite(scores.pA));
  // U+203F (connector punctuation) is not Python \w: it breaks tokens.
  const grams = wordAnalyzerNgrams('ab\u203Fcd ef');
  assert.ok(grams.includes('ab') && grams.includes('cd'), `expected ab/cd tokens, got ${JSON.stringify(grams)}`);
});


test('v12 projection preserves per-video pairing across empty slots', () => {
  // Regression: independent filtering would attach 'trading education' to
  // 'Live forex' (inventing a 'forex trading' bigram absent from true text).
  const snap = buildClassifierV12Snapshot({
    channel_name: 'Chan',
    description: '',
    videos: [
      { title: 'Live forex', description: '' },
      { title: 'Daily cooking', description: 'trading education' },
    ],
  });
  assert.deepEqual(snap.titles, ['Live forex', 'Daily cooking']);
  assert.deepEqual(snap.descriptions, ['', 'trading education']);
  assert.equal(buildClassifierV12Text(snap), 'Chan Chan  Live forex  Daily cooking trading education');
  const scores = scoreClassifierV12Snapshot(snap);
  assert.ok(Number.isFinite(scores.pT));
});

test('kill-switch is opt-out: on by default, false/0 disables', () => {
  assert.equal(classifierV12Enabled({} as NodeJS.ProcessEnv), true);
  assert.equal(classifierV12Enabled({ CLASSIFIER_V12_ENABLED: 'true' } as NodeJS.ProcessEnv), true);
  assert.equal(classifierV12Enabled({ CLASSIFIER_V12_ENABLED: 'false' } as NodeJS.ProcessEnv), false);
  assert.equal(classifierV12Enabled({ CLASSIFIER_V12_ENABLED: '0' } as NodeJS.ProcessEnv), false);
  assert.equal(classifierV12Enabled({ CLASSIFIER_V12_ENABLED: 'FALSE' } as NodeJS.ProcessEnv), false);
  assert.equal(classifierV12Enabled({ CLASSIFIER_V12_ENABLED: 'off' } as NodeJS.ProcessEnv), false);
  assert.equal(classifierV12Enabled({ CLASSIFIER_V12_ENABLED: 'disabled' } as NodeJS.ProcessEnv), false);
});
