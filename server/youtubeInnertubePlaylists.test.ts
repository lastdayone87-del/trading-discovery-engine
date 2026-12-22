import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchChannelPlaylistsViaInnertube,
  mapInnertubePlaylistsToEvidence,
  resetInnertubeCooldownForTests,
  resetInnertubePacingForTests,
  setInnertubeEmitSinkForTests,
  setInnertubeSessionFactoryForTests,
} from './youtubeInnertubeProvider';

test('InnerTube playlist parser maps GridPlaylist, Playlist and playlist LockupView nodes', () => {
  const items = mapInnertubePlaylistsToEvidence([
    { id: 'PL1', title: { text: 'Futures trading course' } },
    { id: 'PL2', title: 'Crypto setups', description_snippet: { text: 'Weekly altcoin reviews' } },
    { content_type: 'VIDEO', content_id: 'VID1', metadata: { title: { text: 'Not a playlist' } } },
    { content_type: 'PLAYLIST', content_id: 'PL3', metadata: { title: { text: 'Risk management' } } },
    { id: 'PL1', title: { text: 'Duplicate' } },
    { id: 'PL4', title: { text: '   ' } },
  ], 10);
  assert.deepEqual(items, [
    { id: 'PL1', name: 'Futures trading course', description: '' },
    { id: 'PL2', name: 'Crypto setups', description: 'Weekly altcoin reviews' },
    { id: 'PL3', name: 'Risk management', description: '' },
  ]);
  assert.equal(mapInnertubePlaylistsToEvidence([
    { id: 'a', title: 'One' }, { id: 'b', title: 'Two' }, { id: 'c', title: 'Three' },
  ], 2).length, 2);
});

test('InnerTube playlists fetch returns AVAILABLE items and emits zero-cost telemetry', async () => {
  resetInnertubeCooldownForTests();
  resetInnertubePacingForTests();
  const events: Array<{ status: string; operation: string }> = [];
  setInnertubeEmitSinkForTests(async event => { events.push({ status: event.status, operation: event.operation }); });
  setInnertubeSessionFactoryForTests(async () => ({
    search: async () => ({ videos: [] }),
    getBasicInfo: async () => ({ basic_info: {} }),
    getChannel: async () => ({
      getPlaylists: async () => ({
        playlists: [{ id: 'PL1', title: { text: 'Trading recaps' } }],
      }),
    }),
  }) as any);
  try {
    const result = await fetchChannelPlaylistsViaInnertube('UC1234567890123456789012');
    assert.equal(result.status, 'AVAILABLE');
    assert.deepEqual(result.items, [{ id: 'PL1', name: 'Trading recaps', description: '' }]);
    assert.ok(events.some(event => event.status === 'SUCCESS' && event.operation === 'channel-playlists'));
  } finally {
    setInnertubeSessionFactoryForTests(null);
    setInnertubeEmitSinkForTests(null);
    resetInnertubeCooldownForTests();
    resetInnertubePacingForTests();
  }
});

test('InnerTube playlists distinguishes authoritative empty from transient failure', async () => {
  resetInnertubeCooldownForTests();
  resetInnertubePacingForTests();
  setInnertubeEmitSinkForTests(async () => undefined);
  try {
    setInnertubeSessionFactoryForTests(async () => ({
      search: async () => ({ videos: [] }),
      getBasicInfo: async () => ({ basic_info: {} }),
      getChannel: async () => ({
        getPlaylists: async () => { throw new Error('Tab "playlists" not found'); },
      }),
    }) as any);
    const empty = await fetchChannelPlaylistsViaInnertube('UC1234567890123456789012');
    assert.equal(empty.status, 'AUTHORITATIVE_EMPTY');
    assert.deepEqual(empty.items, []);

    setInnertubeSessionFactoryForTests(async () => ({
      search: async () => ({ videos: [] }),
      getBasicInfo: async () => ({ basic_info: {} }),
      getChannel: async () => ({
        getPlaylists: async () => { throw Object.assign(new Error('Too Many Requests'), { status: 429 }); },
      }),
    }) as any);
    const limited = await fetchChannelPlaylistsViaInnertube('UC1234567890123456789012');
    assert.equal(limited.status, 'RATE_LIMITED');
    assert.deepEqual(limited.items, []);
  } finally {
    setInnertubeSessionFactoryForTests(null);
    setInnertubeEmitSinkForTests(null);
    resetInnertubeCooldownForTests();
    resetInnertubePacingForTests();
  }
});
