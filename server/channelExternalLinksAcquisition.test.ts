import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchLiveYouTubeChannelData,
  parseYouTubeChannelAboutFromHtml,
  resetPublicAboutPacingForTests,
} from './youtubePublicAbout';
import { normalizeExternalUrl } from './inspector';
import { runChannelInspectionForTest as runChannelInspection } from './testCrawlHelpers';

/**
 * Regression coverage for the TheMarketTrader drawer-links miss:
 * external links exist only in the live About payload
 * (channelExternalLinkViewModel), the fetch is fragile, and a failed fetch
 * must re-queue (retry directive) instead of terminating as NOT_FOUND.
 */

function aboutFixtureHtml(description = 'A trading channel about futures.'): string {
  const ytData = {
    metadata: {
      channelMetadataRenderer: {
        description,
        avatar: { thumbnails: [{ url: 'https://yt3.ggpht.example/avatar.jpg' }] },
      },
    },
    contents: {
      links: [
        { channelExternalLinkViewModel: { title: { content: 'Edgeful' }, link: { content: 'edgeful.com/?via=ray' } } },
        { channelExternalLinkViewModel: { title: { content: 'Site' }, link: { content: 'bio.site/themarkettrader' } } },
        { channelExternalLinkViewModel: { title: { content: 'Shop' }, link: { content: 'payhip.com/TheMarketTrader' } } },
      ],
    },
  };
  return `<html><head><title>Channel</title></head><body><script>var ytInitialData = ${JSON.stringify(ytData)};</script></body></html>`;
}

test('parser extracts scheme-less drawer links even when a string contains the legacy regex terminator', () => {
  // The description embeds `;</script>` inside a JSON string: the previous
  // lazy-regex extraction stopped there and lost every link after it.
  const html = aboutFixtureHtml('tricky;</script>bio with edgeful.com/?via=ray mentioned');
  const parsed = parseYouTubeChannelAboutFromHtml(html);
  assert.ok(parsed.channelLinks?.includes('edgeful.com/?via=ray'), JSON.stringify(parsed.channelLinks));
  assert.ok(parsed.channelLinks?.includes('bio.site/themarkettrader'));
  assert.ok(parsed.channelLinks?.includes('payhip.com/TheMarketTrader'));
  for (const bare of ['edgeful.com/?via=ray', 'bio.site/themarkettrader', 'payhip.com/TheMarketTrader']) {
    const normalized = normalizeExternalUrl(bare);
    assert.equal(normalized?.kind, 'WEBSITE', bare);
    assert.ok(normalized?.url.startsWith('https://'), bare);
  }
});

test('fetchLiveYouTubeChannelData fetches About first and skips the root page when About is usable', async () => {
  resetPublicAboutPacingForTests();
  const calls: string[] = [];
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    calls.push(url);
    return new Response(aboutFixtureHtml(), { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const live = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCtest000000000000001', false, fetchImpl);
  assert.equal(calls.length, 1, `expected only the About fetch, got ${JSON.stringify(calls)}`);
  assert.ok(calls[0].endsWith('/about'));
  assert.ok(live?.channelLinks?.includes('edgeful.com/?via=ray'));
});

test('fetchLiveYouTubeChannelData falls back to the root page when About yields nothing', async () => {
  resetPublicAboutPacingForTests();
  const calls: string[] = [];
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    calls.push(url);
    const body = url.endsWith('/about')
      ? '<html><body>empty shell without metadata</body></html>'
      : aboutFixtureHtml();
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const live = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCtest000000000000002', false, fetchImpl);
  assert.equal(calls.length, 2, `expected About then root, got ${JSON.stringify(calls)}`);
  assert.ok(live?.channelLinks?.includes('bio.site/themarkettrader'));
});

const baseInspection = {
  channelId: 'UCextlinks0000000001',
  channelBio: 'Trading channel about futures, options and risk management. '.repeat(2),
  channelLinks: [] as string[],
  youtubeUrl: 'https://www.youtube.com/channel/UCextlinks0000000001',
  forceLiveFetch: true,
  videoDescriptions: ['one', 'two', 'three', 'four', 'five'],
};

test('failed About fetch with no captured links owns a community retry instead of terminal NOT_FOUND', async () => {
  const result = await runChannelInspection({
    ...baseInspection,
    liveChannelDataLoader: async () => null,
  });
  const step2 = result.steps.find(step => step.step === 'EXTERNAL_LINKS');
  assert.equal(step2?.status, 'SKIPPED');
  assert.match(step2?.details || '', /retry scheduled/);
  assert.ok(
    (result.acquisitionOutcomes || []).some(item =>
      item.surface === 'CHANNEL_EXTERNAL_LINKS' && item.outcome === 'ACQUISITION_FAILED' && item.retryable === true),
    `expected retryable CHANNEL_EXTERNAL_LINKS failure, got ${JSON.stringify(result.acquisitionOutcomes)}`,
  );
  assert.ok(result.retryDirective, 'failed About acquisition with no links must produce a retry directive');
  assert.equal(result.acquisitionStatus, 'ACQUISITION_FAILED');
});

test('authoritatively empty About (fetch ok, zero links) stays a clean negative with no retry', async () => {
  const result = await runChannelInspection({
    ...baseInspection,
    liveChannelDataLoader: async () => ({ bio: 'y'.repeat(60), channelLinks: [] }),
  });
  const step2 = result.steps.find(step => step.step === 'EXTERNAL_LINKS');
  assert.equal(step2?.status, 'SKIPPED');
  assert.equal(step2?.details, 'No channel links found.');
  assert.equal(result.retryDirective, undefined);
});

test('truncated About response with zero links is treated as unacquired and owns a retry', async () => {
  const result = await runChannelInspection({
    ...baseInspection,
    liveChannelDataLoader: async () => ({ bio: 'z'.repeat(60), channelLinks: [], truncated: true }),
  });
  const step2 = result.steps.find(step => step.step === 'EXTERNAL_LINKS');
  assert.match(step2?.details || '', /retry scheduled/);
  assert.ok(
    (result.acquisitionOutcomes || []).some(item =>
      item.surface === 'CHANNEL_EXTERNAL_LINKS' && item.outcome === 'ACQUISITION_FAILED'),
  );
  assert.ok(result.retryDirective, 'truncated link-less About must produce a retry directive');
});
