import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { adaptInnertubeVideosToRecentItems, shouldAttemptAdmissionPublicAbout } from './youtube';

test('InnerTube channel videos are adapted into the official playlist-item shape', () => {
  const adapted = adaptInnertubeVideosToRecentItems([
    { videoId: 'v1', title: 'NQ futures recap', description: 'Execution and risk.', publishedAt: '2026-11-20' },
    { videoId: 'v2', description: 'Title omitted by provider' },
    { videoId: '', title: 'No id' },
  ]);
  assert.equal(adapted.items.length, 2);
  assert.deepEqual(adapted.items[0], {
    id: { videoId: 'v1' },
    snippet: {
      title: 'NQ futures recap',
      description: 'Execution and risk.',
      publishedAt: '2026-11-20',
    },
  });
  // A provider response may omit the title but still carry a creator-authored
  // description; do not discard that evidence.
  assert.deepEqual(adapted.items[1], {
    id: { videoId: 'v2' },
    snippet: { title: '', description: 'Title omitted by provider' },
  });
});

test('public About is attempted only when bio or links are insufficient', () => {
  assert.equal(shouldAttemptAdmissionPublicAbout({ description: '', links: [] }), true);
  assert.equal(
    shouldAttemptAdmissionPublicAbout({ description: 'Share your videos with friends, family, and the world', links: ['https://a.example'] }),
    true,
  );
  assert.equal(shouldAttemptAdmissionPublicAbout({ description: 'Short bio', links: ['https://a.example'] }), false);
  assert.equal(
    shouldAttemptAdmissionPublicAbout({ description: 'A sufficiently descriptive creator bio.', links: ['https://a.example'] }),
    false,
  );
  assert.equal(
    shouldAttemptAdmissionPublicAbout({ description: 'A sufficiently descriptive creator bio.', links: [], hasVideoSample: true }),
    false,
  );
  assert.equal(
    shouldAttemptAdmissionPublicAbout({ description: 'A sufficiently descriptive creator bio.', links: [], hasVideoSample: false }),
    true,
  );
});

test('enrichment wires topicDetails, Innertube uploads fallback, and public About fallback', () => {
  const source = readFileSync(new URL('./youtube.ts', import.meta.url), 'utf8');
  assert.match(source, /part:'snippet,brandingSettings,statistics,contentDetails,topicDetails'/);
  assert.match(source, /parseChannelTopicDetails\(channel\)/);
  assert.match(source, /fetchChannelVideoDescriptionsViaInnertube\(channelId/);
  assert.match(source, /fetchChannelPlaylistsViaInnertube\(channelId/);
  assert.match(source, /event: 'youtube_innertube_sample_unavailable'/);
  assert.match(source, /fetchPublicAboutEvidence\(`https:\/\/www\.youtube\.com\/channel\/\$\{channelId\}`\)/);
  assert.match(source, /fetchChannelAboutViaInnertube\(channelId\)/);
  assert.match(source, /channelTopics: parseChannelTopicDetails\(channel\)/);
  assert.match(source, /publicAboutCheckpoint !== undefined/);
  assert.match(source, /shouldAttemptAdmissionPublicAbout\(\{ description, links: extractedLinks, hasVideoSample: hasUsableRecentVideo \}\)/);
  assert.match(source, /hasMeaningfulCreatorText\(description\)/);
  assert.match(source, /evidenceAcquisitionFailure: evidenceAcquisitionFailure \|\| videoSampleFailure/);
  assert.match(source, /playlistDiscoveryJustified/);
  assert.match(source, /videos\.length === 0/);
  assert.match(source, /PLAYLIST_DISCOVERY_SIGNAL/);
  assert.match(source, /videoSampleFailure/);
  // Playlist discovery must try keyless InnerTube before the capped 100-unit fallback.
  const playlistBlock = source.slice(
    source.indexOf('const playlistDiscoveryJustified'),
    source.indexOf('// The 1-unit videos.list follow-up'),
  );
  assert.ok(playlistBlock.length > 0, 'playlist discovery block remains discoverable');
  assert.ok(playlistBlock.indexOf('loadInnertubePlaylists()') >= 0);
  assert.ok(playlistBlock.indexOf("consumeOfficialHundredUnitFallbackCall('enrichment-playlists')")
    > playlistBlock.indexOf('loadInnertubePlaylists()'));
});
