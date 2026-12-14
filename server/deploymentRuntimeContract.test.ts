import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const railwayConfig = readFileSync(new URL('../railway.json', import.meta.url), 'utf8');

test('production runtime starts the app directly instead of blocking on a pre-start migration shell', () => {
  // containerStart.sh launches the Moli supervisor then execs `npm run start`
  // directly (no migration shell); the app process itself is unchanged.
  assert.match(dockerfile, /CMD \["bash", "scripts\/containerStart\.sh"\]/);
  assert.doesNotMatch(dockerfile, /npm run migrate && npm run start/);
  assert.match(railwayConfig, /"builder": "DOCKERFILE"/);
  assert.match(railwayConfig, /"dockerfilePath": "Dockerfile"/);
  // Railway must not override the Dockerfile CMD/entrypoint (see d5eb4d43):
  // no startCommand at all, so containerStart.sh (supervisor + npm start) runs.
  assert.doesNotMatch(railwayConfig, /"startCommand"/);
  assert.doesNotMatch(railwayConfig, /npm run migrate && npm run start/);
});

