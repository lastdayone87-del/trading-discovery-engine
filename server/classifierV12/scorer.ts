import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { QwenEvidenceSnapshot } from '../qwenLane/policy';

/**
 * Tier-2 local classifier (frozen v12): TF-IDF (word 1-2gram + char_wb 3-5gram,
 * sublinear, L2) -> multinomial LogisticRegression, exported from the frozen
 * sklearn artifact `clf_serving_lr_v12.pkl` for in-process TS inference.
 * The exported artifact is integrity-pinned twice: the .gz sha256 below and
 * the source pickle sha256 recorded inside the artifact, both verified on
 * first load. Inference replicates sklearn's analyzers exactly (see
 * scorer.test.ts equivalence fixtures against the Python model).
 */
export const CLASSIFIER_V12_SOURCE_PICKLE_SHA256 =
  'f7ff1a9596d3076b03ee2e34fb0fa2f469e067a3485500eb38a8032d6e240d4d';
export const CLASSIFIER_V12_ARTIFACT_GZ_SHA256 =
  'a3b20d9af995f2e10b8843b799d91d54478593a00ad002399845d07e09730791';
export const CLASSIFIER_V12_TAU_T = 0.7;
export const CLASSIFIER_V12_VERSION = 'classifier-v12-artifact-1';

interface V12ArtifactPart {
  vocab: Record<string, number>;
  idf: number[];
}

interface V12Artifact extends V12ArtifactPart {
  version: string;
  sourcePickleSha256: string;
  classes: string[];
  tauT: number;
  word: V12ArtifactPart;
  char: V12ArtifactPart;
  coef: number[][];
  intercept: number[];
}

let cachedArtifact: V12Artifact | null = null;
let cachedArtifactPath: string | null = null;
let cachedLoadFailure: { atMs: number; message: string } | null = null;
const LOAD_FAILURE_RETRY_COOLDOWN_MS = 60_000;

function candidateModelPaths(): string[] {
  const paths: string[] = [];
  const envPath = String(process.env.CLASSIFIER_V12_MODEL_PATH || '').trim();
  if (envPath) paths.push(envPath);
  paths.push(join(process.cwd(), 'server', 'classifierV12', 'model.json.gz'));
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    paths.push(join(here, 'model.json.gz'));
    paths.push(join(here, '..', '..', 'server', 'classifierV12', 'model.json.gz'));
  } catch {
    // Non-ESM runtime (bundled CJS): __dirname fallback below via cwd search.
  }
  const globalDirname = (globalThis as { __dirname?: string }).__dirname;
  if (globalDirname) paths.push(join(globalDirname, 'model.json.gz'));
  return [...new Set(paths)];
}

export function verifyClassifierV12ArtifactBytes(gzBytes: Buffer): { json: string; gzSha256: string } {
  const gzSha256 = createHash('sha256').update(gzBytes).digest('hex');
  if (gzSha256 !== CLASSIFIER_V12_ARTIFACT_GZ_SHA256) {
    throw new Error(
      `CLASSIFIER_V12_ARTIFACT_HASH_MISMATCH: expected ${CLASSIFIER_V12_ARTIFACT_GZ_SHA256} got ${gzSha256}`,
    );
  }
  return { json: gunzipSync(gzBytes).toString('utf8'), gzSha256 };
}

export function loadClassifierV12Artifact(): V12Artifact {
  if (cachedArtifact) return cachedArtifact;
  // A persistently bad artifact must not re-read+rehash the file (and log)
  // on every candidate now that the tier is default-on: fail fast from cache.
  if (cachedLoadFailure && Date.now() - cachedLoadFailure.atMs < LOAD_FAILURE_RETRY_COOLDOWN_MS) {
    throw new Error(cachedLoadFailure.message);
  }
  try {
    return loadClassifierV12ArtifactUncached();
  } catch (error) {
    cachedLoadFailure = {
      atMs: Date.now(),
      message: error instanceof Error ? error.message : String(error),
    };
    throw error;
  }
}

function loadClassifierV12ArtifactUncached(): V12Artifact {
  const found = candidateModelPaths().find((path) => existsSync(path));
  if (!found) {
    throw new Error(`CLASSIFIER_V12_MODEL_NOT_FOUND: searched ${candidateModelPaths().join(', ')}`);
  }
  const gzBytes = readFileSync(found);
  const { json, gzSha256 } = verifyClassifierV12ArtifactBytes(gzBytes);
  const parsed = JSON.parse(json) as V12Artifact;
  if (parsed.version !== CLASSIFIER_V12_VERSION) {
    throw new Error(`CLASSIFIER_V12_ARTIFACT_VERSION_UNSUPPORTED: ${String(parsed.version)}`);
  }
  if (parsed.sourcePickleSha256 !== CLASSIFIER_V12_SOURCE_PICKLE_SHA256) {
    throw new Error(
      `CLASSIFIER_V12_SOURCE_HASH_MISMATCH: artifact source ${parsed.sourcePickleSha256} != frozen pickle ${CLASSIFIER_V12_SOURCE_PICKLE_SHA256}`,
    );
  }
  cachedArtifact = parsed;
  cachedArtifactPath = found;
  console.log(
    `[ClassifierV12] artifact verified path=${found} gzSha256=${gzSha256} sourcePickleSha256=${parsed.sourcePickleSha256} tauT=${parsed.tauT}`,
  );
  return parsed;
}

export function classifierV12ArtifactPath(): string | null {
  return cachedArtifactPath;
}

/** Test hook: allow injecting a pre-parsed artifact without touching disk state in prod paths. */
export function __setClassifierV12ArtifactForTests(artifact: V12Artifact | null): void {
  cachedArtifact = artifact;
  cachedArtifactPath = artifact ? '<test-injected>' : null;
  cachedLoadFailure = null;
}

/** Exact training text composition (clf_train_v12.py text_of). */
export function buildClassifierV12Text(snapshot: QwenEvidenceSnapshot): string {
  const titles = snapshot.titles || [];
  const descriptions = snapshot.descriptions || [];
  const parts: string[] = [];
  const count = Math.max(titles.length, descriptions.length);
  for (let i = 0; i < count; i += 1) {
    const title = titles[i] || '';
    const description = descriptions[i] || '';
    if (title || description) parts.push(`${title} ${description}`);
  }
  const name = snapshot.channelName || '';
  return `${name} ${name} ${snapshot.description || ''} ${parts.join(' ')}`;
}

// Python re \w (sklearn's (?u)\b\w\w+\b) = alphanumeric + underscore only:
// combining marks (M*) break tokens, and connector punctuation other than
// '_' is excluded. [\p{L}\p{N}_] replicates that exactly.
const WORD_TOKEN_PATTERN = /[\p{L}\p{N}_]{2,}/gu;

export function wordAnalyzerNgrams(text: string): string[] {
  const lowered = text.toLowerCase();
  const tokens = [...lowered.matchAll(WORD_TOKEN_PATTERN)].map((match) => match[0]);
  const ngrams: string[] = [...tokens];
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    ngrams.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return ngrams;
}

export function charWbAnalyzerNgrams(text: string): string[] {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ');
  const ngrams: string[] = [];
  for (const rawWord of normalized.split(' ')) {
    if (!rawWord) continue;
    // Operate on code points (Python str semantics), never UTF-16 surrogates.
    const chars = [' ', ...rawWord, ' '];
    const wordLength = chars.length;
    for (let n = 3; n <= 5; n += 1) {
      let offset = 0;
      ngrams.push(chars.slice(offset, offset + n).join(''));
      while (offset + n < wordLength) {
        offset += 1;
        ngrams.push(chars.slice(offset, offset + n).join(''));
      }
      if (offset === 0) break;
    }
  }
  return ngrams;
}

function tfidfBlockVector(
  ngrams: string[],
  vocab: Record<string, number>,
  idf: number[],
): Array<[number, number]> {
  const counts = new Map<number, number>();
  for (const ngram of ngrams) {
    // Own-property check: 'constructor'/'toString' must not resolve through
    // Object.prototype into a bogus index (NaN scores).
    if (!Object.prototype.hasOwnProperty.call(vocab, ngram)) continue;
    const index = vocab[ngram];
    counts.set(index, (counts.get(index) || 0) + 1);
  }
  const entries: Array<[number, number]> = [];
  let normSq = 0;
  for (const [index, count] of counts) {
    const value = (1 + Math.log(count)) * idf[index];
    entries.push([index, value]);
    normSq += value * value;
  }
  if (normSq <= 0) return entries;
  const norm = Math.sqrt(normSq);
  return entries.map(([index, value]) => [index, value / norm]);
}

export interface ClassifierV12Scores {
  pA: number;
  pN: number;
  pT: number;
}

export function scoreClassifierV12Text(text: string, artifact: V12Artifact = loadClassifierV12Artifact()): ClassifierV12Scores {
  const wordVector = tfidfBlockVector(wordAnalyzerNgrams(text), artifact.word.vocab, artifact.word.idf);
  const charVector = tfidfBlockVector(charWbAnalyzerNgrams(text), artifact.char.vocab, artifact.char.idf);
  const classIndex = (label: string): number => artifact.classes.indexOf(label);
  const logits = artifact.classes.map((_, classIdx) => {
    let logit = artifact.intercept[classIdx];
    const row = artifact.coef[classIdx];
    for (const [index, value] of wordVector) logit += row[index] * value;
    const charOffset = artifact.word.idf.length;
    for (const [index, value] of charVector) logit += row[charOffset + index] * value;
    return logit;
  });
  const maxLogit = Math.max(...logits);
  const exps = logits.map((logit) => Math.exp(logit - maxLogit));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return {
    pA: exps[classIndex('A')] / total,
    pN: exps[classIndex('N')] / total,
    pT: exps[classIndex('T')] / total,
  };
}

/**
 * V12-specific input projection preserving per-video title/description
 * pairing (empty slots included). The shared Qwen snapshot projection
 * filters empty titles/descriptions independently, which would attach a
 * later video's description to an earlier title and invent features that
 * never existed in the frozen training text composition.
 */
export function buildClassifierV12Snapshot(input: {
  channel_name?: string;
  description?: string;
  videos?: Array<{ title?: string; description?: string }>;
  video_titles?: string[];
  video_descriptions?: string[];
}): QwenEvidenceSnapshot {
  const channelName = input.channel_name || '';
  const description = input.description || '';
  const videos = input.videos || [];
  if (videos.length) {
    return {
      channelName,
      description,
      titles: videos.map((video) => String(video.title || '')),
      descriptions: videos.map((video) => String(video.description || '')),
      playlists: [],
      languages: [],
    };
  }
  const titles = input.video_titles || [];
  const descriptions = input.video_descriptions || [];
  const count = Math.max(titles.length, descriptions.length);
  return {
    channelName,
    description,
    titles: Array.from({ length: count }, (_, i) => String(titles[i] || '')),
    descriptions: Array.from({ length: count }, (_, i) => String(descriptions[i] || '')),
    playlists: [],
    languages: [],
  };
}

export function scoreClassifierV12Snapshot(
  snapshot: QwenEvidenceSnapshot,
  artifact?: V12Artifact,
): ClassifierV12Scores {
  return scoreClassifierV12Text(buildClassifierV12Text(snapshot), artifact);
}

/**
 * Kill switch (opt-out): enabled by default so the approved cascade stays
 * active across restarts/redeploys/VPS migrations by construction.
 * CLASSIFIER_V12_ENABLED=false (or 0) in the deployment environment
 * disables the tier; the seam then falls through to the next stage.
 */
export function classifierV12Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.CLASSIFIER_V12_ENABLED || '').trim().toLowerCase();
  // Unset/blank = default ON (approved rollout). Explicit off-words from any
  // previous opt-in-era configuration ('off', 'no', 'disabled') stay OFF.
  return !['false', '0', 'off', 'no', 'disabled'].includes(value);
}
