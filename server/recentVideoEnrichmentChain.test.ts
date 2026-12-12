import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRssVideoIds,
  assessRecentDescriptionsCoverage,
  VIDEO_SNIPPETS_MAX_IDS,
} from './youtube';

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
  <entry><yt:videoId>vid001</yt:videoId><title>First</title></entry>
  <entry><yt:videoId>vid002</yt:videoId><title>Second</title></entry>
  <entry><yt:videoId>vid001</yt:videoId><title>Duplicate</title></entry>
  <entry><yt:videoId>vid003</yt:videoId><title>Third</title></entry>
</feed>`;

test('parseRssVideoIds extracts unique IDs in feed order with a limit', () => {
  assert.deepEqual(parseRssVideoIds(RSS), ['vid001', 'vid002', 'vid003']);
  assert.deepEqual(parseRssVideoIds(RSS, 2), ['vid001', 'vid002']);
  assert.deepEqual(parseRssVideoIds('<feed></feed>'), []);
  assert.deepEqual(parseRssVideoIds(''), []);
});

test('coverage gate requires at least half the candidate IDs to have substantive descriptions', () => {
  const items = (descs: string[]) => descs.map(description => ({ videoId: 'x', description }));
  assert.equal(assessRecentDescriptionsCoverage(items(['a'.repeat(30), 'b'.repeat(30)]), 4).coverageOk, true);
  assert.equal(assessRecentDescriptionsCoverage(items(['a'.repeat(30)]), 4).coverageOk, false);
  assert.equal(assessRecentDescriptionsCoverage(items(['short', 'also short']), 4).coverageOk, false);
  assert.equal(assessRecentDescriptionsCoverage([], 0).coverageOk, false);
  assert.equal(assessRecentDescriptionsCoverage(items(['a'.repeat(21)]), 1).coverageOk, true);
});

test('videos.list per-request ID cap matches the API maximum of 50', () => {
  assert.equal(VIDEO_SNIPPETS_MAX_IDS, 50);
});
