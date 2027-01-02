import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessChannelCountry,
  canonicalCountry,
  countryIdentityTerms,
  countryIsoAlias,
  isKnownCountry,
} from './countryInference';
import { COUNTRY_ALIASES } from './countryAliases';
import { findCountryExclusion, normalizeCountryName } from './countryExclusionRules';
import { INITIAL_EXCLUDED_COUNTRIES, SUPPORTED_PRODUCTION_COUNTRIES } from '../src/data/initial_countries';

// Build the full canonical universe from supported, excluded, and alias vocabularies.
const ALL_ALIAS_ENTRIES = Object.entries(COUNTRY_ALIASES);
const ALL_CANONICAL_COUNTRIES = [
  ...new Set([
    ...(SUPPORTED_PRODUCTION_COUNTRIES as readonly string[]),
    ...INITIAL_EXCLUDED_COUNTRIES.map(entry => canonicalCountry(entry.country_name)),
    ...ALL_ALIAS_ENTRIES.map(([, target]) => canonicalCountry(target)),
  ]),
];

test('every COUNTRY_ALIASES entry resolves canonically and satisfies isKnownCountry', () => {
  for (const [alias, expectedTarget] of ALL_ALIAS_ENTRIES) {
    assert.equal(canonicalCountry(alias), expectedTarget, `alias '${alias}' canonical mismatch`);
    assert.equal(canonicalCountry(`  ${alias.toUpperCase()}  `), expectedTarget, `upper/padded alias '${alias}' mismatch`);
    assert.equal(isKnownCountry(alias), true, `alias '${alias}' should be known`);
    assert.equal(isKnownCountry(expectedTarget), true, `target '${expectedTarget}' should be known`);
    const iso = countryIsoAlias(expectedTarget);
    if (alias.length === 2) {
      assert.ok(iso && iso.length === 2, `canonical '${expectedTarget}' should expose a 2-letter ISO alias`);
    }
  }
});

test('countryIsoAlias preserves first 2-letter alias order across all canonical countries', () => {
  for (const country of ALL_CANONICAL_COUNTRIES) {
    const canonical = canonicalCountry(country);
    const expectedFirstTwoLetter = ALL_ALIAS_ENTRIES.find(
      ([key, target]) => key.length === 2 && canonicalCountry(target) === canonical,
    )?.[0];
    assert.equal(
      countryIsoAlias(canonical),
      expectedFirstTwoLetter ? expectedFirstTwoLetter.toUpperCase() : null,
      `ISO alias mismatch for '${canonical}'`,
    );
  }
});

test('Unicode NFKC, whitespace, and case-equivalent inputs match identically', () => {
  const equivalentGroups: Array<{ expected: string; variants: string[] }> = [
    { expected: 'United States', variants: ['us', 'US', 'usa', 'ＵＳＡ', '  United\u00a0States  ', 'UNITED   STATES OF AMERICA'] },
    { expected: 'Germany', variants: ['de', 'DE', '  de\t', 'Ｇｅｒｍａｎｙ', 'germany'] },
    { expected: 'South Africa', variants: ['za', 'south africa', '  SOUTH\u00a0\u00a0africa  '] },
    { expected: 'Czechia', variants: ['cz', 'czech', 'czech republic', '  Czech\u00a0Republic  ', 'CZECHIA'] },
    { expected: 'Norway', variants: ['no', 'NO', 'norge', 'NORGE', 'norway'] },
    { expected: 'United Kingdom', variants: ['gb', 'uk', 'UK', 'great britain', '  united\u00a0kingdom '] },
    { expected: 'Turkey', variants: ['tr', 'TR', 'turkey', 'TURKEY'] },
    { expected: 'Ivory Coast', variants: ['ci', 'CI', 'ivory coast', 'IVORY COAST'] },
  ];

  for (const group of equivalentGroups) {
    for (const variant of group.variants) {
      assert.equal(canonicalCountry(variant), group.expected, `canonicalCountry('${variant}')`);
      assert.equal(isKnownCountry(variant), true, `isKnownCountry('${variant}')`);
      assert.equal(countryIsoAlias(variant), countryIsoAlias(group.expected), `countryIsoAlias('${variant}')`);
      assert.deepEqual(
        countryIdentityTerms(variant),
        countryIdentityTerms(group.expected),
        `countryIdentityTerms('${variant}')`,
      );
    }
  }
});

test('inherited Object.prototype property names and blank strings fail closed', () => {
  for (const bad of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.equal(canonicalCountry(bad), bad.trim());
    assert.equal(isKnownCountry(bad), false);
    assert.equal(countryIsoAlias(bad), null);
  }
  assert.equal(canonicalCountry(''), '');
  assert.equal(canonicalCountry('   '), '');
  assert.equal(isKnownCountry(''), false);
  assert.equal(isKnownCountry('   '), false);
  assert.equal(countryIsoAlias('Unknownland'), null);
});

test('countryIdentityTerms keeps CJK/Hangul 2-char names, omits 2-letter Latin ISO aliases, and drops ambiguous terms', () => {
  const jpTerms = countryIdentityTerms('JP');
  assert.ok(jpTerms.includes('japan'));
  assert.ok(jpTerms.includes('日本'), '2-char CJK name must remain');
  assert.ok(!jpTerms.includes('jp'), '2-letter Latin ISO code must be excluded');

  const krTerms = countryIdentityTerms('South Korea');
  assert.ok(krTerms.includes('south korea'));
  assert.ok(!krTerms.includes('korea'), 'ambiguous term korea must be removed');
  assert.ok(!krTerms.includes('kr'));

  const sdTerms = countryIdentityTerms('Sudan');
  assert.ok(!sdTerms.includes('sudan'), 'ambiguous term sudan must be removed');

  const czTerms = countryIdentityTerms('Czechia');
  assert.ok(czTerms.includes('czech republic'));
  assert.ok(czTerms.includes('czech'));
  assert.ok(!czTerms.includes('cz'));
});

test('supported production countries confirm via explicit domicile when not excluded', () => {
  for (const country of SUPPORTED_PRODUCTION_COUNTRIES) {
    const res = assessChannelCountry(
      { channelName: 'Index Desk', aboutBio: `Trader based in ${country} sharing daily charts.` },
      [],
      [],
    );
    assert.equal(res.detectedCreatorCountry, country, `supported country '${country}' detection`);
    assert.equal(res.countryStatus, 'CONFIRMED', `supported country '${country}' status`);
    assert.equal(res.gateDisposition, 'ALLOW_NORMAL', `supported country '${country}' disposition`);

    const iso = countryIsoAlias(country);
    const exclName = iso || country;
    const exclRes = assessChannelCountry(
      { channelName: 'Index Desk', aboutBio: `Trader based in ${country} sharing daily charts.` },
      [{ country_name: exclName, reason: 'policy test' }],
      [],
    );
    assert.equal(exclRes.detectedCreatorCountry, country, `excluded supported '${country}' detection`);
    assert.equal(exclRes.countryStatus, 'REJECTED', `excluded supported '${country}' status`);
    assert.equal(exclRes.gateDisposition, 'REJECT_EXCLUDED', `excluded supported '${country}' disposition`);
    assert.ok(exclRes.countryEvidence.some(e => e.source === 'EXCLUSION_POLICY'));
  }
});

test('every INITIAL_EXCLUDED_COUNTRIES entry rejects via explicit domicile and alias exclusion form', () => {
  for (const entry of INITIAL_EXCLUDED_COUNTRIES) {
    const canonical = canonicalCountry(entry.country_name);
    const direct = assessChannelCountry(
      { channelName: 'Macro Desk', aboutBio: `Trader based in ${canonical} covering futures.` },
      INITIAL_EXCLUDED_COUNTRIES,
      [],
    );
    assert.equal(direct.detectedCreatorCountry, canonical, `excluded '${canonical}' detection`);
    assert.equal(direct.countryStatus, 'REJECTED', `excluded '${canonical}' status`);
    assert.equal(direct.gateDisposition, 'REJECT_EXCLUDED', `excluded '${canonical}' disposition`);

    const iso = countryIsoAlias(canonical);
    if (iso) {
      const viaAlias = assessChannelCountry(
        { channelName: 'Macro Desk', aboutBio: `Trader based in ${canonical} covering futures.` },
        [{ country_name: iso, reason: `alias-policy-${iso}` }],
        [],
      );
      assert.equal(viaAlias.countryStatus, 'REJECTED', `alias exclusion '${iso}' for '${canonical}'`);
      assert.equal(viaAlias.gateDisposition, 'REJECT_EXCLUDED');
      assert.match(viaAlias.rejectionReason || '', new RegExp(`alias-policy-${iso}`));
    }
    assert.ok(findCountryExclusion(canonical, INITIAL_EXCLUDED_COUNTRIES));
  }
});

test('unsupported non-excluded countries reject as REJECT_UNSUPPORTED on explicit domicile only', () => {
  const unsupported = assessChannelCountry(
    { channelName: 'LatAm Flow', aboutBio: 'Trader based in Brazil covering Bovespa futures.' },
    [],
    [],
  );
  assert.equal(unsupported.detectedCreatorCountry, 'Brazil');
  assert.equal(unsupported.countryStatus, 'REJECTED');
  assert.equal(unsupported.gateDisposition, 'REJECT_UNSUPPORTED');

  const bareMention = assessChannelCountry(
    { channelName: 'Global Notes', aboutBio: 'Market recap mentioning Brazil occasionally.' },
    [],
    [],
  );
  assert.notEqual(bareMention.countryStatus, 'REJECTED');
  assert.notEqual(bareMention.gateDisposition, 'REJECT_UNSUPPORTED');
});

test('domicile variants preserve longest-match precedence, Unicode boundaries, and localized spellings', () => {
  const czechLong = assessChannelCountry(
    { channelName: 'EU Charts', aboutBio: 'Desk based in Czech Republic trading DAX.' },
    [{ country_name: 'Czechia', reason: 'test' }],
    [],
  );
  assert.equal(czechLong.detectedCreatorCountry, 'Czechia');
  assert.equal(czechLong.countryStatus, 'REJECTED');
  const czechEvidence = czechLong.countryEvidence.find(e => e.source === 'CHANNEL_ABOUT_BIO' && !e.domicileMention);
  assert.equal(czechEvidence?.matchedValue, 'based in czech republic');

  for (const variant of [
    'česká republika-based trader sharing setups.',
    'Česká Republika based forex trader.',
    'Desk located in ceska republika covering EU equities.',
    'Czechia headquartered futures desk.',
  ]) {
    const res = assessChannelCountry(
      { channelName: 'EU Charts', aboutBio: variant },
      [{ country_name: 'Czechia', reason: 'test' }],
      [],
    );
    assert.equal(res.detectedCreatorCountry, 'Czechia', `variant failed: ${variant}`);
    assert.equal(res.countryStatus, 'REJECTED', `variant should reject: ${variant}`);
    assert.equal(res.gateDisposition, 'REJECT_EXCLUDED');
  }

  for (const ivoryPhrase of [
    "Trader based in Côte d'Ivoire covering cocoa.",
    'Trader based in Côte d’Ivoire covering cocoa.',
    "Desk operates from cote d'ivoire.",
    'cote divoire-based crypto trader.',
  ]) {
    const res = assessChannelCountry(
      { channelName: 'West Africa Macro', aboutBio: ivoryPhrase },
      [{ country_name: 'Ivory Coast', reason: 'test' }],
      [],
    );
    assert.equal(res.detectedCreatorCountry, 'Ivory Coast', `ivory variant failed: ${ivoryPhrase}`);
    assert.equal(res.countryStatus, 'REJECTED', `ivory variant should reject: ${ivoryPhrase}`);
  }

  // Unicode word boundary prevents matching inside a longer Unicode word.
  const attached = assessChannelCountry(
    { channelName: 'Boundary Check', aboutBio: 'áčeská republika-based notes.' },
    [{ country_name: 'Czechia', reason: 'test' }],
    [],
  );
  assert.ok(
    !attached.countryEvidence.some(e => e.source === 'CHANNEL_ABOUT_BIO' && !e.domicileMention),
    'adjacent non-ASCII letter must prevent domicile boundary match',
  );

  // Bare content-origin "from <country>" stays non-authoritative.
  const originOnly = assessChannelCountry(
    { channelName: 'Global Wire', aboutBio: 'Daily news reports from Vietnam and Pakistan.' },
    INITIAL_EXCLUDED_COUNTRIES,
    [],
  );
  assert.notEqual(originOnly.countryStatus, 'REJECTED');
  assert.notEqual(originOnly.gateDisposition, 'REJECT_EXCLUDED');

  // NFD vs NFC: verify existing exact matching behavior is preserved (normalizeCountryName uses NFKC).
  const nfc = "Côte d'Ivoire";
  const nfd = nfc.normalize('NFD');
  assert.equal(normalizeCountryName(nfd), normalizeCountryName(nfc));
});

test('exclusion-first domicile ordering and stateless regex reuse remain deterministic', () => {
  // Use Brazil and Spain because neither has a 'based in <country>' multi-word
  // bio signal in COUNTRY_SIGNALS; both authoritative items originate from the
  // explicit domicile matcher loop.
  const input = {
    channelName: 'Dual Desk',
    aboutBio: 'Co-hosts based in Spain and based in Brazil.',
  };
  const orderA = assessChannelCountry(
    input,
    [
      { country_name: 'Brazil', reason: 'excl-br' },
      { country_name: 'Spain', reason: 'excl-es' },
    ],
    [],
  );
  const p2A = orderA.countryEvidence.filter(e => e.source === 'CHANNEL_ABOUT_BIO' && !e.domicileMention).map(e => e.detectedCountry);
  assert.deepEqual(p2A, ['Brazil', 'Spain']);

  const orderB = assessChannelCountry(
    input,
    [
      { country_name: 'Spain', reason: 'excl-es' },
      { country_name: 'Brazil', reason: 'excl-br' },
    ],
    [],
  );
  const p2B = orderB.countryEvidence.filter(e => e.source === 'CHANNEL_ABOUT_BIO' && !e.domicileMention).map(e => e.detectedCountry);
  assert.deepEqual(p2B, ['Spain', 'Brazil']);

  // Repeated calls reuse compiled stateless regexes with no lastIndex drift.
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(
      assessChannelCountry(input, [{ country_name: 'Brazil', reason: 'excl-br' }], []),
      assessChannelCountry(input, [{ country_name: 'Brazil', reason: 'excl-br' }], []),
    );
  }
});

test('dynamic non-vocabulary exclusions match correctly even beyond cache eviction limit', () => {
  const manyExclusions = Array.from({ length: 530 }, (_, idx) => ({
    country_name: `Atlantis${idx}`,
    reason: `custom-${idx}`,
  }));
  const first = assessChannelCountry(
    { channelName: 'Deep Sea Desk', aboutBio: 'Trader based in Atlantis0 covering abyss futures.' },
    manyExclusions,
    [],
  );
  assert.equal(first.detectedCreatorCountry, 'Atlantis0');
  assert.equal(first.countryStatus, 'REJECTED');
  assert.equal(first.gateDisposition, 'REJECT_EXCLUDED');

  const last = assessChannelCountry(
    { channelName: 'Deep Sea Desk', aboutBio: 'Trader based in Atlantis529 covering abyss futures.' },
    manyExclusions,
    [],
  );
  assert.equal(last.detectedCreatorCountry, 'Atlantis529');
  assert.equal(last.countryStatus, 'REJECTED');
  assert.equal(last.gateDisposition, 'REJECT_EXCLUDED');

  // Re-evaluate first entry after >512 entries caused eviction.
  const firstAgain = assessChannelCountry(
    { channelName: 'Deep Sea Desk', aboutBio: 'Trader based in Atlantis0 covering abyss futures.' },
    manyExclusions,
    [],
  );
  assert.deepEqual(firstAgain, first);
});

test('empty and whitespace-only bio fields skip domicile scanning without altering outcome', () => {
  const empty = assessChannelCountry(
    { channelName: '   ', aboutBio: '\n\t  ', socialBios: ['   '], discoveryCountry: 'Germany' },
    INITIAL_EXCLUDED_COUNTRIES,
    [],
  );
  assert.equal(empty.detectedCreatorCountry, null);
  assert.equal(empty.countryStatus, 'UNCERTAIN');
  assert.equal(empty.gateDisposition, 'CONTINUE_CRAWLING');

  const withOfficial = assessChannelCountry(
    { channelName: '   ', aboutBio: '', officialCountry: 'DE', discoveryCountry: 'United States' },
    INITIAL_EXCLUDED_COUNTRIES,
    [],
  );
  assert.equal(withOfficial.detectedCreatorCountry, 'Germany');
  assert.equal(withOfficial.countryStatus, 'CONFIRMED');
});

test('precomputed short exchange acronym regexes stay stateless and respect word boundaries', () => {
  for (let i = 0; i < 4; i++) {
    const falsePos = assessChannelCountry(
      { aboutBio: 'Jsem watching false pulse from someone else; those Smith calls are noise.' },
      [],
      [],
    );
    assert.ok(!falsePos.countryEvidence.some(e => e.source === 'EXCHANGE_REFERENCE'));

    const truePos = assessChannelCountry(
      { aboutBio: 'Trading JSE, LSE, HOSE, and SMI futures.' },
      [],
      [],
    );
    const matchedCountries = new Set(
      truePos.countryEvidence.filter(e => e.source === 'EXCHANGE_REFERENCE').map(e => e.detectedCountry),
    );
    assert.ok(matchedCountries.has('South Africa'));
    assert.ok(matchedCountries.has('United Kingdom'));
    assert.ok(matchedCountries.has('Vietnam'));
    assert.ok(matchedCountries.has('Switzerland'));
  }
});
