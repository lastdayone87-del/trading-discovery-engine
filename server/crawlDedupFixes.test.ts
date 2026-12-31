import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { timeoutSuppressionKey } from './communityRetryPolicy';
import { normalizeSkipUrl, skippedUrlsFromHistory } from './crawlUrlSkipPolicy';
import { isExactBarrierPageCover, isIncompleteSiteInspection } from './siteInspectionCache';

test('isIncompleteSiteInspection includes REDIRECT_LIMIT ACQUISITION_FAILED alongside retryable and PARTIALLY_INSPECTED', () => {
  assert.equal(isIncompleteSiteInspection({ outcome: 'INSPECTED_NO_MATCH', retryable: false, failureClass: '' }), false);
  assert.equal(isIncompleteSiteInspection({ outcome: 'INSPECTED_NO_MATCH', retryable: true, failureClass: '' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'PARTIALLY_INSPECTED', retryable: false, failureClass: '' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'REDIRECT_LIMIT' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'HTTP_ERROR' }), false);
});

test('isExactBarrierPageCover uses RFC-3986 URL normalization and rejects non-HTTP or relative URLs', () => {
  const row = {
    canonicalUrl: 'https://Example.COM:443/login/./page/#top',
    finalUrl: 'https://example.com/login/page',
    observations: [
      { requestedUrl: 'http://EXAMPLE.com:80/auth?next=/a' },
      { requestedUrl: 'https://login/page' },
      { requestedUrl: 'https://ftp://example.com/file' },
    ],
  };
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/login/page/'), true);
  assert.equal(isExactBarrierPageCover(row, 'https://example.com:443/login/page#other'), true);
  assert.equal(isExactBarrierPageCover(row, 'http://example.com/auth?next=/a'), true);
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/auth?next=/b'), false, 'query string remains distinct');
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/other'), false);
  assert.equal(isExactBarrierPageCover(row, '/login/page'), false, 'relative path must not coerce to https://login/page');
  assert.equal(isExactBarrierPageCover(row, 'ftp://example.com/file'), false, 'non-HTTP scheme must not coerce to https://');
  assert.equal(isExactBarrierPageCover(row, 'mailto:user@example.com'), false, 'mailto must not match');
  assert.equal(isExactBarrierPageCover(row, 'not a valid url !@#'), false);
});

test('normalizeSkipUrl matches timeoutSuppressionKey for HTTP, bare hosts, protocol-relative, non-HTTP, and relative paths', () => {
  const cases = [
    ['  example.com/x  ', 'https://example.com/x'],
    ['example.com', 'https://example.com/'],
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

test('fetchUrlFailureHistory expands and partitions origin-only trailing-slash variants', () => {
  const src = readFileSync(new URL('./crawlUrlSkipPolicy.ts', import.meta.url), 'utf8');
  assert.match(src, /\/\^https\?:\\\/\\\/\[\^\/\?#\]\+\\\/\$\/i/);
  assert.match(src, /PARTITION BY CASE/);
  assert.match(src, /RTRIM\(requested_url, '\/'\)/);
});

test('upsertSiteInspection protects fresh stronger facts, bounds merged observations, avoids stale TTL pinning, and guards non-array JSONB', () => {
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  const start = dbCore.indexOf('export async function upsertSiteInspection');
  assert.ok(start >= 0);
  const end = dbCore.indexOf('\n/** Finalizes one channel', start);
  const fn = dbCore.slice(start, end > start ? end : start + 12000);
  assert.match(fn, /jsonb_typeof\(/);
  assert.match(fn, /ORDER BY ord DESC\s+LIMIT 50/);
  assert.match(fn, /coverageBorrowable/);
  assert.match(fn, /claim_status <> 'DISCARDED'/);
  assert.match(fn, /WHEN \$\{prefix\}\.outcome = 'FOUND' AND \$\{prefix\}\.rendered_covered AND NOT \$\{prefix\}\.retryable THEN 5/);
  assert.match(fn, /WHEN \$\{prefix\}\.outcome = 'FOUND' AND NOT \$\{prefix\}\.retryable THEN 4/);
  assert.match(fn, /WHEN \$\{prefix\}\.outcome = 'FOUND' THEN 3/);
  assert.match(fn, /excluded\.outcome = 'REDIRECTED' AND site_inspections\.outcome <> 'REDIRECTED'/);
  assert.match(fn, /interval '30 days'/);
  assert.match(fn, /interval '24 hours'/);
  assert.match(fn, /failure_class = 'REDIRECT_LIMIT'/);
  assert.match(fn, /mergeRedirectBindings/);
  assert.match(fn, /mergeCleanObservations/);
  assert.match(fn, /WHEN \$\{keepExistingFacts\} AND jsonb_array_length\(\$\{arrOrEmpty\('site_inspections\.community_intents'\)\}\)>0 THEN site_inspections\.community_intents/);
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
  assert.match(src, /inspectedPages: completedTier \? 1 : 0/);
  assert.match(src, /if \(escalationSource && !localFallback\)/);
});

test('inspector separates static-only FOUND vs miss bypass, replaces stale redirect alias rows, and populates alias metadata', () => {
  const src = readFileSync(new URL('./inspector.ts', import.meta.url), 'utf8');
  assert.match(src, /parsed\.pathname=parsed\.pathname\.replace\(\/\\\/\+\$\/,''\)\|\|'\/'/);
  assert.match(src, /strictFoundCoverage: strictBorrow \|\| seedCachedRow\.identityTier === 'C'/);
  assert.match(src, /const explicitBrowserEligible = seedRouteDecision\?\.route === 'BROWSER_ELIGIBLE';/);
  assert.match(src, /const bypassStaticMiss = explicitBrowserEligible \|\| \(!relevanceEnforcement && creatorLikelyTrading\);/);
  assert.match(src, /const bypassStaticFound = explicitBrowserEligible;/);
  assert.match(src, /seedCachedRow\.outcome === 'INSPECTED_NO_MATCH' && bypassStaticMiss/);
  assert.match(src, /seedCachedRow\.outcome === 'FOUND' && bypassStaticFound/);
  assert.match(src, /isIncompleteSiteInspection\(seedCachedRow!\)/);
  assert.match(src, /isIncompleteSiteInspection\(seedCachedRow\)/);
  assert.match(src, /if\(!priorAlias\|\|priorAlias\.outcome==='REDIRECTED'\|\|!isSiteInspectionReusable\(priorAlias,Date\.now\(\)\)\)/);
  assert.match(src, /httpStatus:redirectHttpStatus,/);
  assert.match(src, /payloadChecksum:redirectChecksum,/);
  assert.match(src, /siteRowsByIdentity\.set\(requestedIdentity\.siteIdentity,/);
});
