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
  const events: Array<{ status: string; operation: string; actualCost: number; requestMetadata?: Record<string, string | null> }> = [];
  setInnertubeEmitSinkForTests(async event => {
    events.push({ status: event.status, operation: event.operation, actualCost: event.actualCost, requestMetadata: event.requestMetadata });
  });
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
    const success = events.find(event => event.status === 'SUCCESS' && event.operation === 'channel-playlists');
    assert.ok(success);
    assert.equal(success.actualCost, 0, 'InnerTube playlist reads are zero-cost');
    assert.equal(success.requestMetadata?.acquisitionStatus, 'AVAILABLE');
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


test('missing or non-array InnerTube playlists are incomplete, never authoritative empty', async () => {
  resetInnertubeCooldownForTests();
  resetInnertubePacingForTests();
  const events: Array<{ status: string; actualCost: number; requestMetadata?: Record<string, string | null> }> = [];
  setInnertubeEmitSinkForTests(async event => {
    events.push({ status: event.status, actualCost: event.actualCost, requestMetadata: event.requestMetadata });
  });
  try {
    for (const payload of [{}, { playlists: { items: [] } }, { playlists: null }]) {
      events.length = 0;
      setInnertubeSessionFactoryForTests(async () => ({
        search: async () => ({ videos: [] }),
        getBasicInfo: async () => ({ basic_info: {} }),
        getChannel: async () => ({ getPlaylists: async () => payload }),
      }) as any);
      const result = await fetchChannelPlaylistsViaInnertube('UC1234567890123456789012');
      assert.equal(result.status, 'INCOMPLETE_RESPONSE');
      assert.equal(result.reason, 'PLAYLISTS_PAYLOAD_MISSING');
      assert.deepEqual(result.items, []);
      const event = events.find(entry => entry.requestMetadata?.acquisitionStatus === 'INCOMPLETE_RESPONSE');
      assert.ok(event, 'incomplete payload emits telemetry');
      assert.equal(event.actualCost, 0);
      assert.equal(event.status, 'TRANSIENT_ERROR');
      assert.equal(event.requestMetadata?.errorClass, 'PLAYLISTS_PAYLOAD_MISSING');
    }
  } finally {
    setInnertubeSessionFactoryForTests(null);
    setInnertubeEmitSinkForTests(null);
    resetInnertubeCooldownForTests();
    resetInnertubePacingForTests();
  }
});

test('InnerTube channel lookup miss and not-found exceptions emit zero-cost NOT_FOUND telemetry', async () => {
  resetInnertubeCooldownForTests();
  resetInnertubePacingForTests();
  const events: Array<{ status: string; actualCost: number; requestMetadata?: Record<string, string | null> }> = [];
  setInnertubeEmitSinkForTests(async event => {
    events.push({ status: event.status, actualCost: event.actualCost, requestMetadata: event.requestMetadata });
  });
  try {
    setInnertubeSessionFactoryForTests(async () => ({
      search: async () => ({ videos: [] }),
      getBasicInfo: async () => ({ basic_info: {} }),
      getChannel: async () => null,
    }) as any);
    const missing = await fetchChannelPlaylistsViaInnertube('UC1234567890123456789012');
    assert.equal(missing.status, 'NOT_FOUND');
    assert.equal(events.length, 1);
    assert.equal(events[0].actualCost, 0);
    assert.equal(events[0].status, 'SUCCESS');
    assert.equal(events[0].requestMetadata?.acquisitionStatus, 'NOT_FOUND');

    events.length = 0;
    setInnertubeSessionFactoryForTests(async () => ({
      search: async () => ({ videos: [] }),
      getBasicInfo: async () => ({ basic_info: {} }),
      getChannel: async () => { throw Object.assign(new Error('channel not found'), { status: 404 }); },
    }) as any);
    const thrown = await fetchChannelPlaylistsViaInnertube('UC1234567890123456789012');
    assert.equal(thrown.status, 'NOT_FOUND');
    assert.equal(events.length, 1);
    assert.equal(events[0].actualCost, 0);
    assert.equal(events[0].requestMetadata?.acquisitionStatus, 'NOT_FOUND');
  } finally {
    setInnertubeSessionFactoryForTests(null);
    setInnertubeEmitSinkForTests(null);
    resetInnertubeCooldownForTests();
    resetInnertubePacingForTests();
  }
});
