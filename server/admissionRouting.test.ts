import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAdmissionRoute, isBinaryOrDocumentUrl } from './admissionRouting';
import { shouldEscalateToRenderedFallback } from './browserCommunityFallback';

const route = (input: Parameters<typeof classifyAdmissionRoute>[0]) => classifyAdmissionRoute(input).route;

describe('admission routing (Phase 1)', () => {
  it('fails open on missing/unparseable input', () => {
    assert.equal(route({ url: '' }), 'BROWSER_ELIGIBLE');
    assert.equal(route({ url: 'https://[bad' }), 'BROWSER_ELIGIBLE');
  });

  it('routes binary/document URLs to static-only, even creator-canonical', () => {
    assert.equal(route({ url: 'https://www.cmegroup.com/files/report.pdf' }), 'STATIC_ONLY');
    assert.equal(route({ url: 'https://creator.example/media/kit.zip', creatorCanonical: true }), 'STATIC_ONLY');
    assert.equal(route({ url: 'https://creator.example/about' }), 'BROWSER_ELIGIBLE');
    assert.equal(isBinaryOrDocumentUrl('https://x.example/a.PDF?download=1'), true);
    assert.equal(isBinaryOrDocumentUrl('https://x.example/a.pdf-guide'), false);
  });

  it('routes measured-zero-yield social hosts to static-only', () => {
    for (const host of ['www.instagram.com', 'tiktok.com', 'x.com', 'twitter.com', 'www.facebook.com']) {
      assert.equal(route({ url: `https://${host}/creator` }), 'STATIC_ONLY', host);
    }
    // YouTube channel pages remain a first-class creator surface.
    assert.equal(route({ url: 'https://www.youtube.com/@creator' }), 'BROWSER_ELIGIBLE');
  });

  it('rejects deterministic unrelated destinations only with no positive signal', () => {
    assert.equal(route({ url: 'https://open.spotify.com/show/abc' }), 'REJECT_CLEARLY_UNRELATED');
    assert.equal(route({ url: 'https://play.google.com/store/apps/details?id=x' }), 'REJECT_CLEARLY_UNRELATED');
    assert.equal(route({ url: 'https://apps.apple.com/us/app/id123' }), 'REJECT_CLEARLY_UNRELATED');
    assert.equal(route({ url: 'https://github.com/some/repo' }), 'REJECT_CLEARLY_UNRELATED');
    // Positive signals override the reject.
    assert.equal(route({ url: 'https://open.spotify.com/show/abc', contextMatches: true }), 'BROWSER_ELIGIBLE');
    assert.equal(route({ url: 'https://apps.apple.com/us/app/id123', creatorCanonical: true }), 'BROWSER_ELIGIBLE');
    assert.equal(route({ url: 'https://github.com/some/repo', communityHint: true }), 'BROWSER_ELIGIBLE');
  });

  it('never rejects generic unknown domains on URL shape alone', () => {
    assert.equal(route({ url: 'https://some-rival-shop.example/products/123' }), 'BROWSER_ELIGIBLE');
    assert.equal(route({ url: 'https://some-gaming-site.example/play/42' }), 'BROWSER_ELIGIBLE');
  });

  it('keeps link hubs, community platforms, brokers and creator sites eligible', () => {
    for (const url of [
      'https://linktr.ee/creator',
      'https://beacons.ai/creator',
      'https://creator.carrd.co/',
      'https://whop.com/creator-store/product',
      'https://www.stan.store/creator',
      'https://www.binance.com/en/activity',
      'https://creator-own-site.example/join',
      'https://creator-own-site.example/community',
    ]) {
      assert.equal(route({ url }), 'BROWSER_ELIGIBLE', url);
    }
  });

  it('demotes shorteners, news paths and low-priority no-context URLs to static-only', () => {
    assert.equal(route({ url: 'https://bit.ly/abc123' }), 'STATIC_ONLY');
    assert.equal(route({ url: 'https://t.co/abc123' }), 'STATIC_ONLY');
    assert.equal(route({ url: 'https://news.example.com/news/markets-live' }), 'STATIC_ONLY');
    assert.equal(route({ url: 'https://example.com/blog/post-1' }), 'STATIC_ONLY');
    assert.equal(route({ url: 'https://unknown.example/page', priority: 10 }), 'STATIC_ONLY');
    assert.equal(route({ url: 'https://unknown.example/page', priority: 10, contextMatches: true }), 'BROWSER_ELIGIBLE');
    assert.equal(route({ url: 'https://unknown.example/news/story', communityHint: true }), 'BROWSER_ELIGIBLE');
  });

  it('review regressions: tenant subdomains, trailing-dot shorteners, encoded extensions, scheme-less hosts', () => {
    // Carrd tenant with a news-like path keeps the link-hub guard.
    assert.equal(route({ url: 'https://creator.carrd.co/news/story' }), 'BROWSER_ELIGIBLE');
    assert.equal(route({ url: 'https://creator.beacons.ai/news/story' }), 'BROWSER_ELIGIBLE');
    assert.equal(route({ url: 'https://bit.ly./abc123' }), 'STATIC_ONLY');
    assert.equal(route({ url: 'https://x.example/report%2Epdf' }), 'STATIC_ONLY');
    assert.equal(route({ url: 'github.com/some/repo' }), 'REJECT_CLEARLY_UNRELATED');
    assert.equal(route({ url: 'open.spotify.com/show/abc' }), 'REJECT_CLEARLY_UNRELATED');
  });

  it('per-URL semantics: an unrelated link never taints the creator site', () => {
    // The creator site itself stays eligible; only the Spotify URL rejects.
    assert.equal(route({ url: 'https://creator.example/', creatorCanonical: true }), 'BROWSER_ELIGIBLE');
    assert.equal(route({ url: 'https://open.spotify.com/artist/xyz' }), 'REJECT_CLEARLY_UNRELATED');
  });
});

describe('rendered escalation respects admission routing', () => {
  const base = { staticOutcome: 'ACQUISITION_FAILED' as const, creatorLikelyTrading: true, surface: 'CREATOR_WEBSITES' as const };
  it('legacy behavior preserved when no URL is supplied', () => {
    assert.equal(shouldEscalateToRenderedFallback(base), true);
  });
  it('PDFs, socials, shorteners and news paths never escalate', () => {
    assert.equal(shouldEscalateToRenderedFallback({ ...base, url: 'https://x.example/report.pdf' }), false);
    assert.equal(shouldEscalateToRenderedFallback({ ...base, url: 'https://www.instagram.com/creator' }), false);
    assert.equal(shouldEscalateToRenderedFallback({ ...base, url: 'https://bit.ly/abc' }), false);
    assert.equal(shouldEscalateToRenderedFallback({ ...base, url: 'https://x.example/news/story' }), false);
  });
  it('creator sites and link hubs still escalate', () => {
    assert.equal(shouldEscalateToRenderedFallback({ ...base, url: 'https://creator.example/about' }), true);
    assert.equal(shouldEscalateToRenderedFallback({ ...base, url: 'https://beacons.ai/creator' }), true);
    assert.equal(shouldEscalateToRenderedFallback({ ...base, url: 'https://x.example/news/story', contextMatches: true }), true);
  });
});

describe('admission routing priority scale', () => {
  it('demotes low priority without context and keeps creator-canonical eligible', () => {
    assert.equal(classifyAdmissionRoute({ url: 'https://creator.example/community' }).route, 'BROWSER_ELIGIBLE', 'absent priority defaults to 100');
    assert.equal(classifyAdmissionRoute({ url: 'https://creator.example/community', priority: 100 }).route, 'BROWSER_ELIGIBLE');
    assert.equal(classifyAdmissionRoute({ url: 'https://creator.example/community', priority: 10 }).route, 'STATIC_ONLY');
    // A positive creator-likely signal keeps low priority eligible via guard.
    assert.equal(classifyAdmissionRoute({ url: 'https://creator.example/community', priority: 10, creatorCanonical: true }).route, 'BROWSER_ELIGIBLE');
  });
});
