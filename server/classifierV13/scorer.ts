import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Tokenizer } from '@huggingface/tokenizers';
import * as ort from 'onnxruntime-node';
import type { QwenEvidenceSnapshot } from '../qwenLane/policy';
import {
  charWbNgrams,
  combinedCleanText,
  extractDomainFeaturesC,
  extractUrlDomainFeaturesU,
  extractVendorHypeFeaturesV,
  formatChannelText,
  linearProba,
  rawWithVdescs,
  rawWordNgrams,
  softmax,
  tfidfWeightedLogits,
  v13WordAnalyzer,
  type ClassifierV13Input,
  type TfidfPart,
} from './features';

/**
 * Local standalone v13 classifier (NO v12 dependency):
 *   - INT8 quantized intfloat/multilingual-e5-small ONNX encoder (384-dim, mean pool + L2)
 *   - Sublinear L2-normalized word 1-2gram (+ CJK 2-3gram) & char_wb TF-IDF head
 *   - Explicit bio-vs-video domain features (C=21), vendor/hype cues (V=7), URL domains (U=6)
 *   - Calibrated multinomial LogisticRegression meta head
 *
 * Strictly T-only at the admission gate (never rejects a channel directly).
 */

export const CLASSIFIER_V13_VERSION = 'classifier-v13-me5-int8-1';
export const ADMISSION_V13_TAU_T = 0.93;

interface LinearHead {
  coef: number[][];
  intercept: number[];
}

export interface V13HeadArtifact {
  version: string;
  variant: string;
  servedHead: string;
  tfTextMode?: string;
  classes: string[]; // ['A', 'N', 'T']
  tauT: number;
  maxLen: number;
  modelInt8Sha256: string;
  tokenizerGzSha256: string;
  charNgramRange: [number, number];
  hasE5b: boolean;
  word: TfidfPart;
  char: TfidfPart;
  clfE5: LinearHead;
  clfE5b: LinearHead | null;
  clfTf: LinearHead;
  meta: LinearHead;
}

export interface ClassifierV13Scores {
  pA: number;
  pN: number;
  pT: number;
  version: string;
  modelSha256?: string;
}

export interface ClassifierV13DetailedScores extends ClassifierV13Scores {
  e5Text: string;
  cleanText: string;
  C: number[];
  V: number[];
  U: number[];
  pE5: number[];
  pE5b: number[] | null;
  pTf: number[];
}

interface LoadedV13Runtime {
  head: V13HeadArtifact;
  headSha256: string;
  modelSha256: string;
  wordVocabLen: number;
  tokenizer: Tokenizer;
  session: ort.InferenceSession;
  inputNames: Set<string>;
  outputName: string;
  tIdx: number;
  aIdx: number;
  nIdx: number;
}

let cachedRuntime: LoadedV13Runtime | null = null;
let loadingPromise: Promise<LoadedV13Runtime> | null = null;
let cachedLoadFailure: { atMs: number; message: string } | null = null;
const LOAD_FAILURE_RETRY_COOLDOWN_MS = 60_000;

export function classifierV13AdmissionThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.CLASSIFIER_V13_TAU_T || '').trim();
  if (!raw) return ADMISSION_V13_TAU_T;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) return ADMISSION_V13_TAU_T;
  return parsed;
}

function candidateArtifactDirs(): string[] {
  const dirs: string[] = [];
  const envDir = String(process.env.CLASSIFIER_V13_MODEL_DIR || '').trim();
  if (envDir) dirs.push(envDir);
  dirs.push(join(process.cwd(), 'server', 'classifierV13'));
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    dirs.push(here);
    dirs.push(join(here, '..', '..', 'server', 'classifierV13'));
  } catch {
    // Bundled CJS runtime: fall back to __dirname below.
  }
  const globalDirname = (globalThis as { __dirname?: string }).__dirname;
  if (globalDirname) dirs.push(globalDirname);
  return [...new Set(dirs)];
}

function resolveArtifactDir(): string {
  for (const dir of candidateArtifactDirs()) {
    if (
      existsSync(join(dir, 'v13_head.json.gz')) &&
      existsSync(join(dir, 'tokenizer.json.gz')) &&
      existsSync(join(dir, 'model.int8.onnx'))
    ) {
      return dir;
    }
  }
  throw new Error(
    `CLASSIFIER_V13_ARTIFACTS_NOT_FOUND: searched ${candidateArtifactDirs().join(', ')}`,
  );
}

/** True when all local v13 artifacts (incl. gitignored model.int8.onnx) exist on disk. */
export function hasLocalClassifierV13Model(): boolean {
  try {
    resolveArtifactDir();
    return true;
  } catch {
    return false;
  }
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function initRuntime(): Promise<LoadedV13Runtime> {
  const dir = resolveArtifactDir();
  const headGz = readFileSync(join(dir, 'v13_head.json.gz'));
  const headSha256 = sha256Hex(headGz);
  const head = JSON.parse(gunzipSync(headGz).toString('utf8')) as V13HeadArtifact;

  if (head.version !== CLASSIFIER_V13_VERSION) {
    throw new Error(`CLASSIFIER_V13_VERSION_UNSUPPORTED: ${String(head.version)}`);
  }

  const tokGz = readFileSync(join(dir, 'tokenizer.json.gz'));
  const tokGzSha = sha256Hex(tokGz);
  if (tokGzSha !== head.tokenizerGzSha256) {
    throw new Error(
      `CLASSIFIER_V13_TOKENIZER_HASH_MISMATCH: expected ${head.tokenizerGzSha256} got ${tokGzSha}`,
    );
  }
  const tokJson = JSON.parse(gunzipSync(tokGz).toString('utf8'));
  const tokenizer = new Tokenizer(tokJson, { model_max_length: head.maxLen || 192 });

  const modelBytes = readFileSync(join(dir, 'model.int8.onnx'));
  const modelSha256 = sha256Hex(modelBytes);
  if (modelSha256 !== head.modelInt8Sha256) {
    throw new Error(
      `CLASSIFIER_V13_MODEL_HASH_MISMATCH: expected ${head.modelInt8Sha256} got ${modelSha256}`,
    );
  }

  const nThreads = Math.max(1, Math.min(4, cpus().length || 2));
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads: nThreads,
    interOpNumThreads: 1,
  });

  const tIdx = head.classes.indexOf('T');
  const aIdx = head.classes.indexOf('A');
  const nIdx = head.classes.indexOf('N');
  if (tIdx < 0 || aIdx < 0 || nIdx < 0) {
    throw new Error(`CLASSIFIER_V13_INVALID_CLASSES: ${JSON.stringify(head.classes)}`);
  }

  return {
    head,
    headSha256,
    modelSha256,
    wordVocabLen: head.word.idf.length,
    tokenizer,
    session,
    inputNames: new Set(session.inputNames),
    outputName: session.outputNames[0],
    tIdx,
    aIdx,
    nIdx,
  };
}

export async function loadClassifierV13Runtime(): Promise<LoadedV13Runtime> {
  if (cachedRuntime) return cachedRuntime;
  if (cachedLoadFailure && Date.now() - cachedLoadFailure.atMs < LOAD_FAILURE_RETRY_COOLDOWN_MS) {
    throw new Error(cachedLoadFailure.message);
  }
  if (loadingPromise) return loadingPromise;
  loadingPromise = initRuntime()
    .then((rt) => {
      cachedRuntime = rt;
      cachedLoadFailure = null;
      return rt;
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      cachedLoadFailure = { atMs: Date.now(), message };
      console.error(`[ClassifierV13] runtime load failed (retrying after ${LOAD_FAILURE_RETRY_COOLDOWN_MS / 1000}s): ${message}`);
      throw err;
    })
    .finally(() => {
      loadingPromise = null;
    });
  return loadingPromise;
}

export async function warmupClassifierV13(): Promise<{ version: string; modelSha256: string; headSha256: string }> {
  const rt = await loadClassifierV13Runtime();
  return { version: rt.head.version, modelSha256: rt.modelSha256, headSha256: rt.headSha256 };
}

export function resetClassifierV13ForTest(): void {
  cachedRuntime = null;
  loadingPromise = null;
  cachedLoadFailure = null;
}

async function encodeE5(rt: LoadedV13Runtime, text: string): Promise<number[]> {
  const maxLen = rt.head.maxLen || 192;
  const enc = rt.tokenizer.encode(text);
  let ids = enc.ids;
  if (ids.length > maxLen) {
    ids = ids.slice(0, maxLen - 1);
    ids.push(2); // Preserve </s> EOS token
  }
  if (!ids.length) {
    ids = [0, 2];
  }
  const seqLen = ids.length;
  const inputIds = new BigInt64Array(seqLen);
  const attentionMask = new BigInt64Array(seqLen);
  for (let i = 0; i < seqLen; i += 1) {
    inputIds[i] = BigInt(ids[i]);
    attentionMask[i] = 1n;
  }
  const feeds: Record<string, ort.Tensor> = {
    input_ids: new ort.Tensor('int64', inputIds, [1, seqLen]),
    attention_mask: new ort.Tensor('int64', attentionMask, [1, seqLen]),
  };
  if (rt.inputNames.has('token_type_ids')) {
    feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(seqLen), [1, seqLen]);
  }
  const outputs = await rt.session.run(feeds);
  const hiddenTensor = outputs[rt.outputName];
  const hidden = hiddenTensor.data as Float32Array;
  const dim = hiddenTensor.dims[hiddenTensor.dims.length - 1] as number;

  const pooled = new Array<number>(dim).fill(0);
  for (let t = 0; t < seqLen; t += 1) {
    const base = t * dim;
    for (let d = 0; d < dim; d += 1) {
      pooled[d] += hidden[base + d];
    }
  }
  const invLen = 1 / Math.max(seqLen, 1);
  let normSq = 0;
  for (let d = 0; d < dim; d += 1) {
    pooled[d] *= invLen;
    normSq += pooled[d] * pooled[d];
  }
  const invNorm = 1 / Math.max(Math.sqrt(normSq), 1e-8);
  for (let d = 0; d < dim; d += 1) {
    pooled[d] *= invNorm;
  }
  return pooled;
}

function logClip(probs: number[]): number[] {
  return probs.map((p) => Math.log(Math.min(1, Math.max(1e-5, p))));
}

export function snapshotToClassifierV13Input(
  snapshot: QwenEvidenceSnapshot,
  links: string[] = [],
): ClassifierV13Input {
  return {
    channelName: snapshot.channelName || '',
    description: snapshot.description || '',
    titles: (snapshot.titles || []).map((t) => String(t || '')),
    descriptions: (snapshot.descriptions || []).map((d) => String(d || '')),
    links,
    playlists: snapshot.playlists || [],
    languages: snapshot.languages || [],
  };
}

export async function scoreClassifierV13Detailed(
  input: ClassifierV13Input,
): Promise<ClassifierV13DetailedScores> {
  const rt = await loadClassifierV13Runtime();
  const { head } = rt;

  const e5Text = formatChannelText(input);
  const cleanText = combinedCleanText(input);

  // 1. Multilingual e5-small INT8 embedding + linear head(s)
  const emb = await encodeE5(rt, e5Text);
  const pE5 = linearProba(emb, head.clfE5);
  const pE5b = head.hasE5b && head.clfE5b ? linearProba(emb, head.clfE5b) : null;

  // 2. Sublinear L2-normalized word + char_wb TF-IDF linear head
  const useRawVdesc = head.tfTextMode === 'raw_vdesc_12_c35';
  const tfText = useRawVdesc ? rawWithVdescs(input) : cleanText;
  const wordTokens = useRawVdesc ? rawWordNgrams(tfText) : v13WordAnalyzer(tfText);
  const charTokens = charWbNgrams(tfText, head.charNgramRange[0], head.charNgramRange[1]);
  const tfLogits = head.clfTf.intercept.slice();
  tfidfWeightedLogits(wordTokens, head.word, head.clfTf.coef, 0, tfLogits);
  tfidfWeightedLogits(charTokens, head.char, head.clfTf.coef, rt.wordVocabLen, tfLogits);
  const pTf = softmax(tfLogits);

  // 3. Explicit bio-vs-video domain (C=21), vendor/hype (V=7), URL-domain (U=6) features
  const C = extractDomainFeaturesC(input);
  const V = extractVendorHypeFeaturesV(input);
  const U = extractUrlDomainFeaturesU(input);

  // 4. Meta stack (NO v12!)
  const metaFeats: number[] = [...logClip(pE5), ...logClip(pTf)];
  if (pE5b) metaFeats.push(...logClip(pE5b));
  metaFeats.push(...C, ...V, ...U);

  const probs = linearProba(metaFeats, head.meta);

  return {
    pA: probs[rt.aIdx],
    pN: probs[rt.nIdx],
    pT: probs[rt.tIdx],
    version: head.version,
    modelSha256: rt.modelSha256,
    e5Text,
    cleanText,
    C,
    V,
    U,
    pE5,
    pE5b,
    pTf,
  };
}

export async function scoreClassifierV13Snapshot(
  snapshot: QwenEvidenceSnapshot,
  links: string[] = [],
): Promise<ClassifierV13Scores> {
  const detailed = await scoreClassifierV13Detailed(snapshotToClassifierV13Input(snapshot, links));
  return {
    pA: detailed.pA,
    pN: detailed.pN,
    pT: detailed.pT,
    version: detailed.version,
    modelSha256: detailed.modelSha256,
  };
}
