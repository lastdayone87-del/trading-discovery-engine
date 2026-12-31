import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { timeoutSuppressionKey } from './communityRetryPolicy';
import { normalizeSkipUrl, skippedUrlsFromHistory } from './crawlUrlSkipPolicy';
import { buildBorrowedSiteInspection, isExactBarrierPageCover, isIncompleteSiteInspection } from './siteInspectionCache';

test('isIncompleteSiteInspection includes REDIRECT_LIMIT ACQUISITION_FAILED alongside retryable and PARTIALLY_INSPECTED', () => {
  assert.equal(isIncompleteSiteInspection({ outcome: 'INSPECTED_NO_MATCH', retryable: false, failureClass: '' }), false);
  assert.equal(isIncompleteSiteInspection({ outcome: 'INSPECTED_NO_MATCH', retryable: true, failureClass: '' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'PARTIALLY_INSPECTED', retryable: false, failureClass: '' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'REDIRECT_LIMIT' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'HTTP_ERROR' }), false);
});

test('isExactBarrierPageCover uses RFC-3986 URL normalization, handles bare host:port, and rejects non-HTTP or relative URLs', () => {
  const row = {
    canonicalUrl: 'https://Example.COM:443/login/./page/#top',
    finalUrl: 'https://example.com/login/page',
    observations: [
      { requestedUrl: 'http://EXAMPLE.com:80/auth?next=/a' },
      { requestedUrl: 'https://example.com:8080/portal' },
      { requestedUrl: 'https://login/page' },
      { requestedUrl: 'https://ftp://example.com/file' },
    ],
  };
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/login/page/'), true);
  assert.equal(isExactBarrierPageCover(row, 'https://example.com:443/login/page#other'), true);
  assert.equal(isExactBarrierPageCover(row, 'http://example.com/auth?next=/a'), true);
  assert.equal(isExactBarrierPageCover(row, 'example.com:8080/portal'), true, 'bare host:port must not be misread as URI scheme');
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/auth?next=/b'), false, 'query string remains distinct');
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/other'), false);
  assert.equal(isExactBarrierPageCover(row, '/login/page'), false, 'relative path must not coerce to https://login/page');
  assert.equal(isExactBarrierPageCover(row, 'ftp://example.com/file'), false, 'non-HTTP scheme must not coerce to https://');
  assert.equal(isExactBarrierPageCover(row, 'mailto:user@example.com'), false, 'mailto must not match');
  assert.equal(isExactBarrierPageCover(row, 'not a valid url !@#'), false);
});

test('normalizeSkipUrl matches timeoutSuppressionKey for HTTP, bare hosts, host:port, protocol-relative, non-HTTP, and relative paths', () => {
  const cases = [
    ['  example.com/x  ', 'https://example.com/x'],
    ['example.com', 'https://example.com/'],
    ['example.com:8080/path', 'https://example.com:8080/path'],
    ['localhost:3000/a', 'https://localhost:3000/a'],
    ['HTTPS://EXAMPLE.COM:443/a/./b#frag', 'https://example.com/a/b'],
    ['http://EXAMPLE.COM:80/a', 'http://example.com/a'],
    ['//Example.COM:443/c#hash', 'https://example.com/c'],
    ['ftp://example.com/pub', 'ftp://example.com/pub'],
    ['mailto:team@example.com', 'mailto:team@example.com'],
    ['/login/page', '/login/page'],
    ['', ''],
  ] as const;
  for (const [input, expected] of cases) {
    assert.equal(normalizeSkipUrl(input), expected, `normalizeSkipUrl(${JSON.stringify(input)})`);
    assert.equal(timeoutSuppressionKey(input), expected, `timeoutSuppressionKey(${JSON.stringify(input)})`);
  }
});

test('skippedUrlsFromHistory unites legacy untrailing-slashed and slashed origin-only URLs', () => {
  const rows = [
    { requestedUrl: 'https://example.com', failureClass: 'HTTP_ERROR', outcome: 'ACQUISITION_FAILED', observedAt: '2026-12-01T00:00:00Z' },
    { requestedUrl: 'https://example.com/', failureClass: 'HTTP_ERROR', outcome: 'ACQUISITION_FAILED', observedAt: '2026-12-02T00:00:00Z' },
    { requestedUrl: 'HTTPS://EXAMPLE.COM:443', failureClass: 'HTTP_ERROR', outcome: 'ACQUISITION_FAILED', observedAt: '2026-12-03T00:00:00Z' },
    { requestedUrl: 'https://example.com/', failureClass: 'HTTP_ERROR', outcome: 'ACQUISITION_FAILED', observedAt: '2026-12-04T00:00:00Z' },
    { requestedUrl: 'https://example.com', failureClass: 'HTTP_ERROR', outcome: 'ACQUISITION_FAILED', observedAt: '2026-12-05T00:00:00Z' },
  ];
  assert.ok(skippedUrlsFromHistory(rows).has('https://example.com/'));
});

test('fetchUrlFailureHistory normalizes scheme/host case, default ports, and origin-only trailing slashes in SQL', () => {
  const src = readFileSync(new URL('./crawlUrlSkipPolicy.ts', import.meta.url), 'utf8');
  assert.match(src, /stripDefaultPort/);
  assert.match(src, /:443/);
  assert.match(src, /:80/);
  assert.match(src, /PARTITION BY \$\{reqKeyExpr\}/);
  assert.match(src, /\$\{reqKeyExpr\} = ANY\(\$2::text\[\]\)/);
});

test('upsertSiteInspection protects stronger facts, preserves path case and observedAt ordering, bounds observations, and keeps non-empty intents', () => {
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  const start = dbCore.indexOf('export async function upsertSiteInspection');
  assert.ok(start >= 0);
  const end = dbCore.indexOf('\n/** Finalizes one channel', start);
  const fn = dbCore.slice(start, end > start ? end : start + 12000);
  assert.match(fn, /jsonb_typeof\(/);
  assert.match(fn, /jsonb_agg\(obs ORDER BY ord ASC\)/);
  assert.match(fn, /ORDER BY ord DESC\s+LIMIT 50/);
  assert.match(fn, /NULLIF\(obs->>'observedAt',''\) DESC NULLS LAST, ord DESC/);
  assert.match(fn, /LOWER\(COALESCE\(SUBSTRING\(\(\$\{rawExpr\}\) FROM '\(\?i\)\^https\?:\/\/\[\^\/\?#\]\+'\), ''\)\) \|\| REGEXP_REPLACE\(COALESCE\(SUBSTRING\(\(\$\{rawExpr\}\) FROM '\(\?i\)\^https\?:\/\/\[\^\/\?#\]\+\(\.\*\)\$'\), ''\), '\/\+\$', ''\)/);
  assert.doesNotMatch(fn, /obsKeyExpr = `LOWER\(REGEXP_REPLACE/);
  assert.match(fn, /coverageBorrowable/);
  assert.match(fn, /claim_status <> 'DISCARDED'/);
  assert.match(fn, /WHEN \$\{prefix\}\.outcome = 'FOUND' AND \$\{prefix\}\.rendered_covered AND NOT \$\{prefix\}\.retryable THEN 5/);
  assert.match(fn, /WHEN \$\{prefix\}\.outcome = 'FOUND' AND NOT \$\{prefix\}\.retryable THEN 4/);
  assert.match(fn, /WHEN \$\{prefix\}\.outcome = 'FOUND' THEN 3/);
  assert.match(fn, /excluded\.outcome = 'REDIRECTED' AND site_inspections\.outcome NOT IN \('REDIRECTED','ACQUISITION_FAILED'\)/);
  assert.match(fn, /site_inspections\.outcome = 'REDIRECTED' AND excluded\.outcome NOT IN \('FOUND','INSPECTED_NO_MATCH','REDIRECTED'\)/);
  assert.match(fn, /interval '30 days'/);
  assert.match(fn, /interval '24 hours'/);
  assert.match(fn, /failure_class = 'REDIRECT_LIMIT'/);
  assert.match(fn, /mergeRedirectBindings/);
  assert.match(fn, /mergeCleanObservations/);
  assert.doesNotMatch(fn, /WHEN \$\{keepExistingFacts\} AND jsonb_array_length\(\$\{arrOrEmpty\('site_inspections\.community_intents'\)\}\)>0/);
  assert.match(fn, /last_observed_at=CASE WHEN \$\{keepExistingFacts\} THEN site_inspections\.last_observed_at ELSE now\(\) END/);
});

test('browserCommunityFallback populates visitedUrls, gates escalation skip reason, and preserves inspected page on budget exhaustion', () => {
  const src = readFileSync(new URL('./browserCommunityFallback.ts', import.meta.url), 'utf8');
  assert.match(src, /const visited = Array\.from\(new Set\(\[finalUrl, seedUrl\]/);
  assert.match(src, /visitedUrls: visited,/);
  assert.match(src, /const escalationSkipReason = remoteTierEnabled\s+\? 'escalated-to-browserless'\s+: localFallback\s+\? 'escalated-to-local-chromium'\s+: 'escalation-required';/);
  assert.match(src, /appendNotStartedTier\('moli', escalationSkipReason, 'incomplete'\)/);
  assert.match(src, /appendNotStartedTier\('lightpanda', escalationSkipReason, 'incomplete'\)/);
  assert.match(src, /budgetExhaustedReturn\(escalationSource \?\? undefined\)/);
  assert.match(src, /attemptedFailureReturn\('Browserless', reason, startedAt, escalationSource \?\? undefined\)/);
  assert.match(src, /inspectedPages: completedTier \? 1 : 0/);
  assert.match(src, /if \(escalationSource && !localFallback\)/);
});

test('inspector preserves Tier C strict FOUND across redirects, guards PENDING alias rows, and separates static-only bypass', () => {
  const src = readFileSync(new URL('./inspector.ts', import.meta.url), 'utf8');
  assert.match(src, /parsed\.pathname=parsed\.pathname\.replace\(\/\\\/\$\/,''\)\|\|'\/'/);
  assert.match(src, /strictFoundCoverage: strictBorrow \|\| seedCachedRow\.identityTier === 'C' \|\| seedSiteIdentity\?\.tier === 'C'/);
  assert.match(src, /const explicitBrowserEligible = seedRouteDecision\?\.route === 'BROWSER_ELIGIBLE';/);
  assert.match(src, /const bypassStaticMiss = explicitBrowserEligible \|\| \(!relevanceEnforcement && creatorLikelyTrading\);/);
  assert.match(src, /const bypassStaticFound = explicitBrowserEligible;/);
  assert.match(src, /seedCachedRow\.outcome === 'INSPECTED_NO_MATCH' && bypassStaticMiss/);
  assert.match(src, /seedCachedRow\.outcome === 'FOUND' && bypassStaticFound/);
  assert.match(src, /isIncompleteSiteInspection\(seedCachedRow!\)/);
  assert.match(src, /isIncompleteSiteInspection\(seedCachedRow\)/);
  assert.match(src, /if\(!priorAlias\|\|priorAlias\.outcome==='REDIRECTED'\|\|priorAlias\.outcome==='ACQUISITION_FAILED'\|\|\(!priorHasPending&&priorExpiredOrDiscarded\)\)/);
  assert.match(src, /httpStatus:redirectHttpStatus,/);
  assert.match(src, /payloadChecksum:redirectChecksum,/);
  assert.match(src, /siteRowsByIdentity\.set\(requestedIdentity\.siteIdentity,/);
});

test('buildBorrowedSiteInspection selects only the matched path observations and preserves their finalUrl and observedAt on multi-path rows', () => {
  const t1 = '2026-12-30T10:00:00.000Z';
  const t2 = '2026-12-31T10:00:00.000Z';
  const now = '2026-12-31T12:00:00.000Z';
  const borrowed = buildBorrowedSiteInspection({
    siteIdentity: 'example.com',
    identityTier: 'A',
    canonicalUrl: 'https://example.com/b',
    finalUrl: 'https://example.com/b-final',
    outcome: 'INSPECTED_NO_MATCH',
    retryable: false,
    httpStatus: 200,
    failureClass: '',
    detail: 'clean',
    payloadChecksum: 'chk',
    candidates: [],
    observations: [
      { requestedUrl: 'https://example.com/a', rootUrl: 'https://example.com/a', finalUrl: 'https://example.com/a-final', surface: 'CREATOR_WEBSITES', required: true, outcome: 'INSPECTED_NO_MATCH', retryable: false, observedAt: t1 },
      { requestedUrl: 'https://example.com/b', rootUrl: 'https://example.com/b', finalUrl: 'https://example.com/b-final', surface: 'CREATOR_WEBSITES', required: true, outcome: 'INSPECTED_NO_MATCH', retryable: false, observedAt: t2 },
    ],
    renderedCovered: true,
    sourceChannelId: 'UCorig',
    claimStatus: 'CLAIMED',
    communityIntents: [],
    provenance: {},
    pendingClaims: {},
    lastObservedAt: t2,
  }, {
    requestedUrl: 'https://example.com/a/',
    surface: 'CREATOR_WEBSITES',
    required: false,
    observedAt: now,
  });
  assert.equal(borrowed.observations.length, 1);
  const obs = borrowed.observations[0] as Record<string, unknown>;
  assert.equal(obs.requestedUrl, 'https://example.com/a/');
  assert.equal(obs.finalUrl, 'https://example.com/a-final');
  assert.equal(obs.siteObservedAt, t1);
  assert.equal(obs.observedAt, now);
  assert.equal(obs.siteCacheHit, true);
});

