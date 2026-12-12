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

test('parser finds ytInitialData deep inside a long inline script', () => {
  const ytData = {
    metadata: { channelMetadataRenderer: { description: 'deep script bio' } },
    contents: { links: [{ channelExternalLinkViewModel: { title: { content: 'Deep' }, link: { content: 'deep.example/join' } } }] },
  };
  const preamble = 'x'.repeat(1200);
  const html = `<html><body><script>var warmup = "${preamble}"; ytInitialData = ${JSON.stringify(ytData)};</script></body></html>`;
  const parsed = parseYouTubeChannelAboutFromHtml(html);
  assert.equal(parsed.bio, 'deep script bio');
  assert.ok(parsed.channelLinks?.includes('deep.example/join'), JSON.stringify(parsed.channelLinks));
});

test('fetchLiveYouTubeChannelData fetches About then root sequentially and merges both surfaces', async () => {
  resetPublicAboutPacingForTests();
  const calls: string[] = [];
  const rootOnlyHtml = (() => {
    const ytData = {
      metadata: { channelMetadataRenderer: { description: 'root bio' } },
      contents: { links: [{ channelExternalLinkViewModel: { title: { content: 'RootOnly' }, link: { content: 'rootonly.example/join' } } }] },
    };
    return `<html><body><script>var ytInitialData = ${JSON.stringify(ytData)};</script></body></html>`;
  })();
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    calls.push(url);
    const body = url.endsWith('/about') ? aboutFixtureHtml() : rootOnlyHtml;
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const live = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCtest000000000000001', false, fetchImpl);
  assert.equal(calls.length, 2, `expected sequential About then root, got ${JSON.stringify(calls)}`);
  assert.ok(calls[0].endsWith('/about'));
  assert.ok(!calls[1].endsWith('/about'));
  assert.ok(live?.channelLinks?.includes('edgeful.com/?via=ray'), 'About links merged');
  assert.ok(live?.channelLinks?.includes('rootonly.example/join'), 'root-only header link merged');
});

test('fetchLiveYouTubeChannelData flags incomplete links when About fails but root has a bio', async () => {
  resetPublicAboutPacingForTests();
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    if (url.endsWith('/about')) return new Response('boom', { status: 500, headers: { 'content-type': 'text/html' } });
    const ytData = { metadata: { channelMetadataRenderer: { description: 'root bio only' } }, contents: {} };
    return new Response(`<html><body><script>var ytInitialData = ${JSON.stringify(ytData)};</script></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const live = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCtest000000000000003', false, fetchImpl);
  assert.equal(live?.bio, 'root bio only');
  assert.equal(live?.externalLinksIncomplete, true);
});

test('fetchLiveYouTubeChannelData returns definitive-not-found when both surfaces are 404', async () => {
  resetPublicAboutPacingForTests();
  const fetchImpl = (async () => new Response('nope', { status: 404, headers: { 'content-type': 'text/html' } })) as typeof fetch;
  const live = await fetchLiveYouTubeChannelData('https://www.youtube.com/channel/UCtest000000000000004', false, fetchImpl);
  assert.equal(live?.aboutDefinitiveNotFound, true);
  assert.equal(live?.externalLinksIncomplete, undefined);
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

test('incomplete About signal (root bio, About failed) owns a retry when no links were captured', async () => {
  const result = await runChannelInspection({
    ...baseInspection,
    liveChannelDataLoader: async () => ({ bio: 'rootbioonly'.repeat(6), channelLinks: [], externalLinksIncomplete: true }),
  });
  assert.ok(result.retryDirective, 'externalLinksIncomplete with zero links must produce a retry directive');
  const step2 = result.steps.find(step => step.step === 'EXTERNAL_LINKS');
  assert.match(step2?.details || '', /retry scheduled/);
});

test('definitive About 404 (removed channel) does not consume community retries', async () => {
  const result = await runChannelInspection({
    ...baseInspection,
    liveChannelDataLoader: async () => ({ aboutDefinitiveNotFound: true }),
  });
  assert.equal(result.retryDirective, undefined);
  assert.ok(!(result.acquisitionOutcomes || []).some(item =>
    item.surface === 'CHANNEL_EXTERNAL_LINKS' && item.outcome === 'ACQUISITION_FAILED'));
  // Stronger: the definitive-not-found branch must not record the
  // successful-acquisition completion outcome either — treating the result
  // as acquired would emit CHANNEL_EXTERNAL_LINKS INSPECTED_NO_MATCH here.
  assert.ok(!(result.acquisitionOutcomes || []).some(item => item.surface === 'CHANNEL_EXTERNAL_LINKS'),
    `expected no CHANNEL_EXTERNAL_LINKS outcomes, got ${JSON.stringify(result.acquisitionOutcomes)}`);
  assert.equal(result.acquisitionStatus, 'INSPECTED_NO_MATCH');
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
