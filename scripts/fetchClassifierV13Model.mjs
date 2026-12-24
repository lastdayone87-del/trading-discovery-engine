#!/usr/bin/env node
/**
 * Build-time fetcher & SHA-256 verifier for server/classifierV13/model.int8.onnx.
 *
 * Keeps the 113 MiB INT8 ONNX model binary out of Git while guaranteeing
 * integrity against the exact `modelInt8Sha256` recorded inside
 * `server/classifierV13/v13_head.json.gz`.
 *
 * Usage:
 *   node scripts/fetchClassifierV13Model.mjs [--url <url>] [--local <path>] [--out <path>] [--verify-only] [--allow-missing]
 *
 * Env vars:
 *   CLASSIFIER_V13_MODEL_URL           HTTPS URL to download model.int8.onnx
 *   CLASSIFIER_V13_MODEL_LOCAL_PATH    Optional local file path to copy from
 *   CLASSIFIER_V13_MODEL_BEARER_TOKEN  Optional Authorization Bearer token for private artifact hosts
 *   CLASSIFIER_V13_MODEL_OUT           Override destination path (default: server/classifierV13/model.int8.onnx)
 */

import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const defaultHeadPath = join(repoRoot, 'server', 'classifierV13', 'v13_head.json.gz');
const defaultOutPath = join(repoRoot, 'server', 'classifierV13', 'model.int8.onnx');

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : '';
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

function sha256File(filePath) {
  const buf = readFileSync(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

function readExpectedSha256(headPath) {
  if (!existsSync(headPath)) {
    throw new Error(`CLASSIFIER_V13_HEAD_NOT_FOUND: ${headPath}`);
  }
  const parsed = JSON.parse(gunzipSync(readFileSync(headPath)).toString('utf8'));
  const expected = String(parsed.modelInt8Sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(`CLASSIFIER_V13_HEAD_INVALID_SHA256: ${headPath}`);
  }
  return expected;
}

function sanitizeUrlForLog(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

function assertHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('CLASSIFIER_V13_MODEL_URL_INVALID');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`CLASSIFIER_V13_MODEL_URL_MUST_USE_HTTPS: ${parsed.protocol}`);
  }
  return parsed;
}

const MAX_REDIRECTS = 5;

async function fetchWithSafeRedirects(initialUrl, bearerToken, signal) {
  let current = assertHttpsUrl(initialUrl);
  const headers = bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {};
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    // Authenticated requests never follow redirects so bearer tokens cannot leak
    // across hosts or downgrade schemes. Unauthenticated public release assets
    // (e.g. GitHub Releases 302 -> release-assets.githubusercontent.com) follow
    // redirects manually while enforcing https: on every hop.
    const res = await fetch(current, {
      headers,
      redirect: bearerToken ? 'error' : 'manual',
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(`Download redirect missing Location: HTTP ${res.status} from ${sanitizeUrlForLog(current.href)}`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Download exceeded max redirects (${MAX_REDIRECTS}) from ${sanitizeUrlForLog(initialUrl)}`);
      }
      current = assertHttpsUrl(new URL(location, current).href);
      continue;
    }
    return { res, finalUrl: current.href };
  }
  throw new Error(`Download exceeded max redirects (${MAX_REDIRECTS})`);
}

async function downloadToFile(url, destPath, bearerToken) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5 * 60 * 1000);
  try {
    const { res, finalUrl } = await fetchWithSafeRedirects(url, bearerToken, controller.signal);
    if (!res.ok || !res.body) {
      throw new Error(`Download failed: HTTP ${res.status} ${res.statusText} from ${sanitizeUrlForLog(finalUrl)}`);
    }
    const ws = createWriteStream(destPath);
    await pipeline(Readable.fromWeb(res.body), ws);
  } finally {
    clearTimeout(timeout);
  }
}

async function main() {
  const headPath = getArg('--head') || defaultHeadPath;
  const outPath = getArg('--out') || process.env.CLASSIFIER_V13_MODEL_OUT || defaultOutPath;
  const localSrc = getArg('--local') || process.env.CLASSIFIER_V13_MODEL_LOCAL_PATH || '';
  const url = getArg('--url') || process.env.CLASSIFIER_V13_MODEL_URL || '';
  const bearerToken = process.env.CLASSIFIER_V13_MODEL_BEARER_TOKEN || '';
  const verifyOnly = hasFlag('--verify-only');
  const allowMissing = hasFlag('--allow-missing');

  const expectedSha = readExpectedSha256(headPath);

  if (existsSync(outPath)) {
    const actualSha = sha256File(outPath);
    if (actualSha === expectedSha) {
      const mb = (statSync(outPath).size / (1024 * 1024)).toFixed(2);
      console.log(`[v13-fetch] OK existing ${outPath} (${mb} MiB, sha256=${actualSha.slice(0, 12)}...)`);
      return;
    }
    if (verifyOnly || (!localSrc && !url)) {
      throw new Error(`CLASSIFIER_V13_MODEL_HASH_MISMATCH: expected ${expectedSha}, got ${actualSha}`);
    }
    console.warn(`[v13-fetch] existing file sha256 mismatch (${actualSha.slice(0, 12)} != ${expectedSha.slice(0, 12)}); refreshing...`);
  } else if (verifyOnly) {
    throw new Error(`CLASSIFIER_V13_MODEL_MISSING: ${outPath}`);
  }

  if (!localSrc && !url) {
    if (allowMissing) {
      console.warn(
        `[v13-fetch] CLASSIFIER_V13_MODEL_MISSING: neither CLASSIFIER_V13_MODEL_URL nor --local set; ` +
        `preSemanticGate will fall through to the semantic judge until model.int8.onnx is provided (expected sha256=${expectedSha}).`,
      );
      return;
    }
    throw new Error(
      `CLASSIFIER_V13_MODEL_SOURCE_MISSING: provide --url / CLASSIFIER_V13_MODEL_URL or --local / CLASSIFIER_V13_MODEL_LOCAL_PATH (expected sha256=${expectedSha}).`,
    );
  }

  mkdirSync(dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp-${process.pid}`;
  try {
    if (localSrc) {
      if (!existsSync(localSrc)) {
        throw new Error(`CLASSIFIER_V13_LOCAL_SOURCE_MISSING: ${localSrc}`);
      }
      console.log(`[v13-fetch] copying ${localSrc} -> ${tmpPath}`);
      copyFileSync(localSrc, tmpPath);
    } else {
      assertHttpsUrl(url);
      console.log(`[v13-fetch] downloading ${sanitizeUrlForLog(url)} -> ${tmpPath}`);
      await downloadToFile(url, tmpPath, bearerToken);
    }
    const gotSha = sha256File(tmpPath);
    if (gotSha !== expectedSha) {
      throw new Error(`CLASSIFIER_V13_MODEL_HASH_MISMATCH: expected ${expectedSha}, got ${gotSha}`);
    }
    renameSync(tmpPath, outPath);
    const mb = (statSync(outPath).size / (1024 * 1024)).toFixed(2);
    console.log(`[v13-fetch] VERIFIED ${outPath} (${mb} MiB, sha256=${gotSha.slice(0, 12)}...)`);
  } finally {
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
  }
}

main().catch((err) => {
  console.error(`[v13-fetch] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
