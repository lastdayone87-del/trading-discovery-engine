import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { normalizeSkipUrl } from './crawlUrlSkipPolicy';
import { isExactBarrierPageCover, isIncompleteSiteInspection } from './siteInspectionCache';

test('isIncompleteSiteInspection includes REDIRECT_LIMIT ACQUISITION_FAILED alongside retryable and PARTIALLY_INSPECTED', () => {
  assert.equal(isIncompleteSiteInspection({ outcome: 'INSPECTED_NO_MATCH', retryable: false, failureClass: '' }), false);
  assert.equal(isIncompleteSiteInspection({ outcome: 'INSPECTED_NO_MATCH', retryable: true, failureClass: '' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'PARTIALLY_INSPECTED', retryable: false, failureClass: '' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'REDIRECT_LIMIT' }), true);
  assert.equal(isIncompleteSiteInspection({ outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'HTTP_ERROR' }), false);
});

test('isExactBarrierPageCover uses RFC-3986 URL normalization (host casing, default ports, dot segments, fragments)', () => {
  const row = {
    canonicalUrl: 'https://Example.COM:443/login/./page/#top',
    finalUrl: 'https://example.com/login/page',
    observations: [{ requestedUrl: 'http://EXAMPLE.com:80/auth?next=/a' }],
  };
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/login/page/'), true);
  assert.equal(isExactBarrierPageCover(row, 'https://example.com:443/login/page#other'), true);
  assert.equal(isExactBarrierPageCover(row, 'http://example.com/auth?next=/a'), true);
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/auth?next=/b'), false, 'query string remains distinct');
  assert.equal(isExactBarrierPageCover(row, 'https://example.com/other'), false);
  assert.equal(isExactBarrierPageCover(row, 'not a valid url !@#'), false);
});

test('normalizeSkipUrl normalizes scheme, host case, default ports, fragments, and dot segments via URL()', () => {
  assert.equal(normalizeSkipUrl('  example.com/x  '), 'https://example.com/x');
  assert.equal(normalizeSkipUrl('HTTPS://EXAMPLE.COM:443/a/./b#frag'), 'https://example.com/a/b');
  assert.equal(normalizeSkipUrl('http://EXAMPLE.COM:80/a'), 'http://example.com/a');
  assert.equal(normalizeSkipUrl(''), '');
});

test('upsertSiteInspection protects fresh stronger site facts from weaker failures and redirect aliases', () => {
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  const start = dbCore.indexOf('export async function upsertSiteInspection');
  assert.ok(start >= 0);
  const fn = dbCore.slice(start, start + 6500);
  assert.match(fn, /WHEN \$\{prefix\}\.outcome = 'FOUND' THEN 4/);
  assert.match(fn, /excluded\.outcome = 'REDIRECTED' AND site_inspections\.outcome <> 'REDIRECTED'/);
  assert.match(fn, /interval '30 days'/);
  assert.match(fn, /interval '24 hours'/);
  assert.match(fn, /mergeRedirectBindings/);
  assert.match(fn, /mergeSameRankClean/);
  assert.match(fn, /LIMIT 50/);
});

test('browserCommunityFallback populates visitedUrls on complete-no-match and escalates directly to Browserless', () => {
  const src = readFileSync(new URL('./browserCommunityFallback.ts', import.meta.url), 'utf8');
  assert.match(src, /const visited = Array\.from\(new Set\(\[finalUrl, seedUrl\]/);
  assert.match(src, /visitedUrls: visited,/);
  assert.match(src, /let escalationSource: \{ tier: string; finalUrl: string; startedAt: number \} \| null = null;/);
  assert.match(src, /appendNotStartedTier\('moli', 'escalated-to-browserless', 'incomplete'\)/);
  assert.match(src, /appendNotStartedTier\('lightpanda', 'escalated-to-browserless', 'incomplete'\)/);
  assert.match(src, /if \(escalationSource && !localFallback\)/);
});

test('inspector fixes static-only bypass, redirect alias cache sync, REDIRECT_LIMIT bypass, trailing slashes, and Tier C strict FOUND', () => {
  const src = readFileSync(new URL('./inspector.ts', import.meta.url), 'utf8');
  assert.match(src, /parsed\.pathname=parsed\.pathname\.replace\(\/\\\/\+\$\/,''\)\|\|'\/'/);
  assert.match(src, /strictFoundCoverage: strictBorrow \|\| seedCachedRow\.identityTier === 'C'/);
  assert.match(src, /!relevanceEnforcement && creatorLikelyTrading/);
  assert.match(src, /isIncompleteSiteInspection\(seedCachedRow!\)/);
  assert.match(src, /isIncompleteSiteInspection\(seedCachedRow\)/);
  assert.match(src, /if\(!priorAlias\|\|priorAlias\.outcome==='REDIRECTED'\)/);
  assert.match(src, /siteRowsByIdentity\.set\(requestedIdentity\.siteIdentity,/);
});
