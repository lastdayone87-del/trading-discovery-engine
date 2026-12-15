import assert from 'node:assert/strict';
import test from 'node:test';
import { request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { parseConnectAuthority, resolvePinnedPublicAddress, startBrowserEgressProxy } from './browserEgressProxy';

const PUBLIC = { address: '93.184.216.1', family: 4 };
const PRIVATE = { address: '10.0.0.5', family: 4 };

const proxyRequest = (proxyUrl: string, path: string): Promise<number> => new Promise((resolve, reject) => {
  const port = Number(new URL(proxyUrl).port);
  const request = httpRequest({ host: '127.0.0.1', port, method: 'GET', path }, response => {
    response.resume();
    resolve(response.statusCode ?? 0);
  });
  request.once('error', reject);
  request.end();
});

const connectRequest = (proxyUrl: string, authority: string): Promise<string> => new Promise((resolve, reject) => {
  const port = Number(new URL(proxyUrl).port);
  const socket = netConnect({ host: '127.0.0.1', port }, () => {
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });
  let data = '';
  socket.setEncoding('utf8');
  socket.once('data', chunk => {
    data += chunk;
    socket.destroy();
    resolve(data);
  });
  socket.once('error', reject);
  socket.setTimeout(2_000, () => {
    socket.destroy();
    reject(new Error('proxy response timeout'));
  });
});

test('pinned browser resolution accepts only wholly public answers', async () => {
  let lookups = 0;
  const pinned = await resolvePinnedPublicAddress('public.example', async () => {
    lookups++;
    return [PUBLIC];
  });
  assert.deepEqual(pinned, PUBLIC);
  assert.equal(lookups, 1);

  assert.deepEqual(await resolvePinnedPublicAddress('93.184.216.1'), PUBLIC);
  await assert.rejects(resolvePinnedPublicAddress('169.254.169.254'), /BLOCKED_DESTINATION/);
  await assert.rejects(resolvePinnedPublicAddress('private.example', async () => [PRIVATE]), /BLOCKED_DESTINATION/);
  await assert.rejects(
    resolvePinnedPublicAddress('mixed.example', async () => [PUBLIC, PRIVATE]),
    /BLOCKED_DESTINATION/,
  );
  await assert.rejects(resolvePinnedPublicAddress('empty.example', async () => []), /BLOCKED_DESTINATION/);
});

test('CONNECT authority parsing preserves explicit ports and rejects ambiguity', () => {
  assert.deepEqual(parseConnectAuthority('public.example:80'), { hostname: 'public.example', port: 80 });
  assert.deepEqual(parseConnectAuthority('public.example'), { hostname: 'public.example', port: 443 });
  assert.deepEqual(parseConnectAuthority('public.example:443'), { hostname: 'public.example', port: 443 });
  assert.deepEqual(parseConnectAuthority('[2001:4860:4860::8888]:443'), {
    hostname: '[2001:4860:4860::8888]',
    port: 443,
  });
  assert.equal(parseConnectAuthority('user@public.example:443'), undefined);
  assert.equal(parseConnectAuthority('public.example:443/path'), undefined);
  assert.equal(parseConnectAuthority('public.example:not-a-port'), undefined);
  assert.equal(parseConnectAuthority(undefined), undefined);
});

test('pinned browser resolution has a bounded DNS deadline', async () => {
  await assert.rejects(
    resolvePinnedPublicAddress('slow.example', () => new Promise(() => undefined), 20),
    /DNS_TIMEOUT/,
  );
});

test('browser proxy blocks private plain-HTTP destinations without caching', async () => {
  let lookups = 0;
  const proxy = await startBrowserEgressProxy({
    lookup: async () => {
      lookups++;
      return [PRIVATE];
    },
  });
  try {
    assert.equal(await proxyRequest(proxy.url, 'http://internal.example/'), 403);
    assert.equal(await proxyRequest(proxy.url, 'http://internal.example/second'), 403);
    assert.equal(lookups, 2, 'each connection attempt must perform a fresh lookup');
  } finally {
    await proxy.close();
  }
});

test('browser proxy blocks private CONNECT destinations and disallowed ports', async () => {
  const proxy = await startBrowserEgressProxy({ lookup: async () => [PRIVATE] });
  try {
    assert.match(await connectRequest(proxy.url, 'internal.example:443'), /^HTTP\/1\.1 403/);
    assert.equal(await proxyRequest(proxy.url, 'http://public.example:8080/'), 403);
  } finally {
    await proxy.close();
  }
});

test('fixed-port bind uses the requested port and a second bind rejects (Moli fail-closed contract)', async () => {
  const { createServer } = await import('node:http');
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const address = probe.address();
  assert.ok(address && typeof address === 'object');
  const port = (address as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const proxy = await startBrowserEgressProxy({ port });
  try {
    assert.equal(proxy.url, `http://127.0.0.1:${port}`);
    await assert.rejects(() => startBrowserEgressProxy({ port }));
  } finally {
    await proxy.close();
  }
});

test('started proxy does not keep a child process alive (unref regression)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'egress-unref-'));
  try {
    const scriptPath = join(dir, 'child.mts');
    const proxyUrl = pathToFileURL(new URL('./browserEgressProxy.ts', import.meta.url).pathname).href;
    writeFileSync(scriptPath, `import { startBrowserEgressProxy } from ${JSON.stringify(proxyUrl)};\nconst p = await startBrowserEgressProxy({ port: 0 });\nconsole.log('PROXY_URL=' + p.url);\n`);
    const result = spawnSync(process.execPath, ['--import', 'tsx', scriptPath], { encoding: 'utf8', timeout: 30000, cwd: new URL('..', import.meta.url).pathname });
    assert.equal(result.status, 0, `child must exit on its own (unref) — stdout=${result.stdout} stderr=${String(result.stderr).slice(0, 300)}`);
    assert.match(result.stdout || '', /PROXY_URL=http:\/\/127\.0\.0\.1:\d+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
