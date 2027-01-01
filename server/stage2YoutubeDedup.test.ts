import test from 'node:test';
import assert from 'node:assert/strict';
import { runChannelInspection, scrapeRecentVideoDescriptionsWithCoverage } from './inspector';
import { fetchLiveYouTubeChannelData } from './youtubePublicAbout';

test('urlOnlyRetry skips redundant YouTube About, API, InnerTube, and /videos fetches when stored context exists', async () => {
  let aboutCalls = 0;
  let videoApiCalls = 0;

  const result = await runChannelInspection({
    channelId: 'UC_stage2_skip',
    channelBio: 'Experienced forex and futures trading educator with daily live market reviews.',
    channelLinks: ['https://example.com/trading-community'],
    videoDescriptions: ['Join our trading analysis sessions every weekday morning.'],
    youtubeUrl: 'https://www.youtube.com/@stage2skip',
    creatorLikelyTrading: true,
    urlOnlyRetry: true,
    forceLiveFetch: false,
    liveChannelDataLoader: async () => {
      aboutCalls++;
      return {
        bio: 'should not be fetched',
        channelLinks: ['https://discord.gg/ShouldNotFetch'],
        rawHtml: '',
        fetchLog: '',
      };
    },
    recentVideoDescriptionsLoader: async () => {
      videoApiCalls++;
      return [{ videoId: 'v1', description: 'should not be fetched' }];
    },
    externalFetchImpl: async () => {
      throw new Error('unexpected external fetch');
    },
  });

  assert.equal(aboutCalls, 0);
  assert.equal(videoApiCalls, 0);
  assert.ok(result, 'inspection should still complete cleanly');
  assert.equal(result.steps.some(step => (step.step as string) === 'CHANNEL_ABOUT'), false);
  // Preloaded discovery snippets must NOT be promoted into authoritative observedVideoDescriptions.
  assert.equal(result.observedVideoDescriptions?.length ?? 0, 0);
});

test('urlOnlyRetry still fetches YouTube metadata when stored channel context is missing', async () => {
  let aboutCalls = 0;
  let videoApiCalls = 0;

  await runChannelInspection({
    channelId: 'UC_stage2_missing',
    channelBio: '',
    channelLinks: [],
    videoDescriptions: [],
    youtubeUrl: 'https://www.youtube.com/@stage2missing',
    creatorLikelyTrading: true,
    urlOnlyRetry: true,
    forceLiveFetch: false,
    liveChannelDataLoader: async () => {
      aboutCalls++;
      return {
        bio: 'Live trading mentor covering indices and FX.',
        channelLinks: [],
        rawHtml: '',
        fetchLog: '',
      };
    },
    recentVideoDescriptionsLoader: async () => {
      videoApiCalls++;
      return Array.from({ length: 8 }, (_, idx) => ({
        videoId: `vid_${idx}`,
        description: `Trading breakdown episode ${idx} covering risk management.`,
      }));
    },
    externalFetchImpl: async () => {
      throw new Error('unexpected external fetch');
    },
  });

  assert.equal(aboutCalls, 1);
  assert.equal(videoApiCalls, 1);
});

test('fetchLiveYouTubeChannelData skips root/about fetch once deadlineAt has elapsed', async () => {
  let calls = 0;
  const result = await fetchLiveYouTubeChannelData(
    'https://www.youtube.com/@stage2deadline',
    false,
    (async () => {
      calls++;
      throw new Error('fetch should not run after deadline');
    }) as typeof fetch,
    { deadlineAt: Date.now() - 10 },
  );

  assert.equal(result, null);
  assert.equal(calls, 0);
});

test('scrapeRecentVideoDescriptionsWithCoverage stops cleanly at deadlineAt without throwing', async () => {
  let watchCalls = 0;
  const html = Array.from({ length: 5 }, (_, idx) => `"videoId":"vid0000000${idx}"`).join(',');
  const deadlineAt = Date.now() + 200;

  const scraped = await scrapeRecentVideoDescriptionsWithCoverage(
    'https://www.youtube.com/@stage2scrapedl',
    (async (url: string) => {
      if (url.endsWith('/videos')) {
        return { html, finalUrl: url, status: 200 };
      }
      watchCalls++;
      // Advance past deadline on the first watch page call so subsequent pages are skipped.
      return {
        html: '<html><head><meta name="description" content="Trading guide video"></head></html>',
        finalUrl: url,
        status: 200,
      };
    }) as never,
    { deadlineAt: Date.now() - 1 },
  );

  assert.equal(watchCalls, 0);
  assert.deepEqual(scraped.descriptions, []);
  assert.equal(scraped.acquired, 0);

  // Elapsed mid-loop returns partial coverage instead of throwing.
  let midLoopCalls = 0;
  const startedAt = Date.now();
  const partial = await scrapeRecentVideoDescriptionsWithCoverage(
    'https://www.youtube.com/@stage2scrapedl2',
    (async (url: string) => {
      if (url.endsWith('/videos')) {
        return { html, finalUrl: url, status: 200 };
      }
      midLoopCalls++;
      await new Promise(resolve => setTimeout(resolve, 40));
      return {
        html: '<html><head><meta name="description" content="Trading guide video"></head></html>',
        finalUrl: url,
        status: 200,
      };
    }) as never,
    { deadlineAt: startedAt + 25 },
  );

  assert.ok(midLoopCalls <= 1, `expected at most 1 watch fetch before deadline, got ${midLoopCalls}`);
  assert.ok(partial.attempted > 0);
  assert.ok(partial.acquired <= 1);
  assert.ok(deadlineAt > 0);
});
