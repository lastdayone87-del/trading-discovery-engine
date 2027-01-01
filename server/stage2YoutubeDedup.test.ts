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
  assert.equal(result.acquisitionOutcomes?.some(outcome => outcome.surface === 'YOUTUBE_ABOUT'), false);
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

  const scraped = await scrapeRecentVideoDescriptionsWithCoverage(
    'https://www.youtube.com/@stage2scrapedl',
    (async (url: string) => {
      if (url.endsWith('/videos')) {
        return { html, finalUrl: url, status: 200 };
      }
      watchCalls++;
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
});

test('fetchLiveYouTubeChannelData returns null instead of aboutDefinitiveNotFound when root fetch is skipped by deadline', async () => {
  const realNow = Date.now;
  let nowValue = 1_000_000;
  Date.now = () => nowValue;
  let calls = 0;
  try {
    const result = await fetchLiveYouTubeChannelData(
      'https://www.youtube.com/@stage2rootdl',
      false,
      (async () => {
        calls++;
        // Simulate aboutFetch returning 404 after consuming the deadline.
        nowValue = 1_005_000;
        return new Response('Not Found', { status: 404 });
      }) as typeof fetch,
      { deadlineAt: 1_002_000 },
    );
    assert.equal(calls, 1);
    assert.equal(result, null);
  } finally {
    Date.now = realNow;
  }
});

test('runChannelInspection preserves retryable failure outcomes when youtubeDeadlineAt has already elapsed', async () => {
  let aboutCalls = 0;
  let videoApiCalls = 0;

  const result = await runChannelInspection({
    channelId: 'UC_stage2_expired',
    channelBio: '',
    channelLinks: [],
    videoDescriptions: [],
    youtubeUrl: 'https://www.youtube.com/@stage2expired',
    creatorLikelyTrading: true,
    youtubeDeadlineAt: Date.now() - 50,
    liveChannelDataLoader: async () => {
      aboutCalls++;
      return null;
    },
    recentVideoDescriptionsLoader: async () => {
      videoApiCalls++;
      return [];
    },
    externalFetchImpl: async () => {
      throw new Error('unexpected external fetch');
    },
  });

  assert.equal(aboutCalls, 0);
  assert.equal(videoApiCalls, 0);
  const outcomes = result.acquisitionOutcomes || [];
  assert.ok(
    outcomes.some(o => o.surface === 'YOUTUBE_ABOUT' && o.outcome === 'ACQUISITION_FAILED' && o.retryable === true),
    'expected retryable YOUTUBE_ABOUT failure when skipped by deadline',
  );
  assert.ok(
    outcomes.some(o => o.surface === 'RECENT_VIDEO_DESCRIPTIONS' && o.outcome === 'ACQUISITION_FAILED' && o.retryable === true && o.failureClass === 'RECENT_VIDEO_DESCRIPTION_DEADLINE_EXCEEDED'),
    'expected retryable RECENT_VIDEO_DESCRIPTION_DEADLINE_EXCEEDED when skipped by deadline',
  );
  assert.equal(
    outcomes.some(o => o.surface === 'RECENT_VIDEO_DESCRIPTIONS' && o.outcome === 'INSPECTED_NO_MATCH'),
    false,
    'deadline-skipped video surfaces must never emit terminal INSPECTED_NO_MATCH',
  );
});

test('urlOnlyRetry with forceLiveFetch still refreshes YouTube About and videos', async () => {
  let aboutCalls = 0;
  let videoApiCalls = 0;

  await runChannelInspection({
    channelId: 'UC_stage2_forcelive',
    channelBio: 'Stored bio text long enough to exceed twenty characters.',
    channelLinks: ['https://example.com/community'],
    videoDescriptions: ['Stored snippet description.'],
    youtubeUrl: 'https://www.youtube.com/@stage2forcelive',
    creatorLikelyTrading: true,
    urlOnlyRetry: true,
    forceLiveFetch: true,
    liveChannelDataLoader: async () => {
      aboutCalls++;
      return { bio: 'Refreshed bio', channelLinks: [], rawHtml: '', fetchLog: '' };
    },
    recentVideoDescriptionsLoader: async () => {
      videoApiCalls++;
      return Array.from({ length: 8 }, (_, idx) => ({
        videoId: `fl_${idx}`,
        description: `Trading episode ${idx}`,
      }));
    },
    externalFetchImpl: async () => {
      throw new Error('unexpected external fetch');
    },
  });

  assert.equal(aboutCalls, 1);
  assert.equal(videoApiCalls, 1);
});

test('urlOnlyRetry does not skip About when only bio exists or videos when authoritative sample is empty', async () => {
  let aboutCalls = 0;
  let videoApiCalls = 0;

  await runChannelInspection({
    channelId: 'UC_stage2_bioonly',
    channelBio: 'A long stored channel bio without any observed external links yet.',
    channelLinks: [],
    videoDescriptions: [],
    videoDescriptionsAuthoritative: true,
    recentVideoDescriptions: [],
    youtubeUrl: 'https://www.youtube.com/@stage2bioonly',
    creatorLikelyTrading: true,
    urlOnlyRetry: true,
    forceLiveFetch: false,
    liveChannelDataLoader: async () => {
      aboutCalls++;
      return { bio: 'About bio', channelLinks: [], rawHtml: '', fetchLog: '' };
    },
    recentVideoDescriptionsLoader: async () => {
      videoApiCalls++;
      return Array.from({ length: 8 }, (_, idx) => ({
        videoId: `bo_${idx}`,
        description: `Trading episode ${idx}`,
      }));
    },
    externalFetchImpl: async () => {
      throw new Error('unexpected external fetch');
    },
  });

  assert.equal(aboutCalls, 1);
  assert.equal(videoApiCalls, 1);
});

test('rootSkippedByDeadline preserves partial About metadata while keeping retryable failure ownership', async () => {
  const result = await runChannelInspection({
    channelId: 'UC_stage2_rootpartial',
    channelBio: '',
    channelLinks: [],
    videoDescriptions: ['Existing video description text.'],
    youtubeUrl: 'https://www.youtube.com/@stage2rootpartial',
    creatorLikelyTrading: true,
    urlOnlyRetry: true,
    forceLiveFetch: false,
    liveChannelDataLoader: async () => ({
      bio: 'Trading education',
      channelLinks: [],
      externalLinksIncomplete: true,
      rootSkippedByDeadline: true,
      rawHtml: '',
      fetchLog: '',
    }),
    externalFetchImpl: async () => {
      throw new Error('unexpected external fetch');
    },
  });

  const outcomes = result.acquisitionOutcomes || [];
  assert.equal(result.observedAboutBio, 'Trading education');
  assert.ok(
    outcomes.some(o => o.surface === 'YOUTUBE_ABOUT' && o.outcome === 'ACQUISITION_FAILED' && o.retryable === true),
    'expected retryable YOUTUBE_ABOUT failure when root surface was skipped at deadline',
  );
  assert.ok(
    outcomes.some(o => o.surface === 'CHANNEL_EXTERNAL_LINKS' && o.outcome === 'ACQUISITION_FAILED' && o.retryable === true),
    'expected retryable CHANNEL_EXTERNAL_LINKS failure when root surface was skipped and links are empty',
  );
});

test('scrapeRecentVideoDescriptionsWithCoverage counts attempted only for started watch fetches', async () => {
  const html = Array.from({ length: 6 }, (_, idx) => `"videoId":"cnt0000000${idx}"`).join(',');
  const startedAt = Date.now();
  const partial = await scrapeRecentVideoDescriptionsWithCoverage(
    'https://www.youtube.com/@stage2cnt',
    (async (url: string) => {
      if (url.endsWith('/videos')) return { html, finalUrl: url, status: 200 };
      await new Promise(resolve => setTimeout(resolve, 40));
      return { html: '<html><head><meta name="description" content="desc"></head></html>', finalUrl: url, status: 200 };
    }) as never,
    { deadlineAt: startedAt + 20 },
  );
  assert.equal(partial.attempted, 1, 'only the single watch fetch that started before deadline should be counted as attempted');
  assert.equal(partial.acquired, 0);
});

test('fetchLiveYouTubeChannelData sets rootSkippedByDeadline when root pacing slot exceeds deadline', async () => {
  const { fetchLiveYouTubeChannelData } = await import('./youtubePublicAbout');
  const requestedUrls: string[] = [];
  const startedAt = Date.now();
  const aboutHtml = `<html><head><title>Trader Channel</title></head><body><script>var ytInitialData = {"metadata":{"channelMetadataRenderer":{"description":"Live forex education"}}};</script></body></html>`;
  const result = await fetchLiveYouTubeChannelData(
    'https://www.youtube.com/@stage2rootpace',
    false,
    (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      // About finishes well before deadline while advancing the next global pacing slot past deadline.
      return new Response(aboutHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }) as typeof fetch,
    { deadlineAt: startedAt + 50 },
  );

  assert.equal(requestedUrls.length, 1, 'root HTTP request must not start when pacing slot exceeds deadline');
  assert.ok(requestedUrls[0].endsWith('/about'));
  assert.equal(result?.rootSkippedByDeadline, true);
  assert.equal(result?.externalLinksIncomplete, true);
  assert.equal(result?.bio, 'Live forex education');
});

test('scrapeRecentVideoDescriptionsWithCoverage sets hitDeadline=true even when attempted equals acquired', async () => {
  const html = '"videoId":"cut00000001","videoId":"cut00000002"';
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    const partial = await scrapeRecentVideoDescriptionsWithCoverage(
      'https://www.youtube.com/@stage2cut',
      (async (url: string) => {
        if (url.endsWith('/videos')) return { html, finalUrl: url, status: 200 };
        return await new Promise(resolve => {
          setTimeout(() => {
            fakeNow += 50;
            resolve({ html: '<html><head><meta name="description" content="first video"></head></html>', finalUrl: url, status: 200 });
          }, 0);
        });
      }) as never,
      { deadlineAt: fakeNow + 20 },
    );
    assert.equal(partial.attempted, 1);
    assert.equal(partial.acquired, 1);
    assert.equal(partial.hitDeadline, true);
  } finally {
    Date.now = realNow;
  }
});
