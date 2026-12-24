import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasLocalClassifierV13Model, scoreClassifierV13Detailed, warmupClassifierV13 } from './scorer.ts';

interface ParityFixture {
  id: string;
  expected: string;
  script: string;
  channelName: string;
  description: string;
  titles: string[];
  vdescs: string[];
  links: string[];
  e5Text: string;
  cleanText: string;
  C: number[];
  V: number[];
  U: number[];
  pE5_int8: number[];
  pE5b_int8: number[] | null;
  pTf: number[];
  pPyFp32: { pA: number; pN: number; pT: number };
  pPyInt8: { pA: number; pN: number; pT: number };
}

interface ParityFile {
  version: string;
  count: number;
  fixtures: ParityFixture[];
}

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, 'parity_fixtures.json');
const requireModel = process.env.CLASSIFIER_V13_REQUIRE_MODEL === '1';
const modelAvailable = hasLocalClassifierV13Model();

test(
  'Node.js INT8 v13 matches Python INT8 within < 0.01 across all 50+ multilingual fixtures',
  { skip: !modelAvailable && !requireModel ? 'model.int8.onnx not present (set CLASSIFIER_V13_REQUIRE_MODEL=1 to require)' : false },
  async () => {
    const payload = JSON.parse(readFileSync(fixturePath, 'utf8')) as ParityFile;
    assert.ok(payload.fixtures.length >= 50, `expected >=50 fixtures, got ${payload.fixtures.length}`);

    const meta = await warmupClassifierV13();
    assert.equal(meta.version, payload.version);

    let maxDeltaInt8 = 0;
    let maxDeltaInt8Id = '';
    let maxDeltaFp32 = 0;
    let sumDeltaPt = 0;
    let sumDeltaAll = 0;
    let sumDeltaFp32 = 0;
    let maxDomDiff = 0;
    let maxDomInfo = '';
    let maxTfDiff = 0;
    let maxTfId = '';
    let maxE5Diff = 0;
    let maxE5Id = '';

    const mismatches: string[] = [];
    for (const fx of payload.fixtures) {
      const out = await scoreClassifierV13Detailed({
        channelName: fx.channelName,
        description: fx.description,
        titles: fx.titles,
        descriptions: fx.vdescs,
        links: fx.links,
      });

      assert.ok(
        Number.isFinite(out.pA) && Number.isFinite(out.pN) && Number.isFinite(out.pT),
        `${fx.id}: non-finite node probabilities (${out.pA}, ${out.pN}, ${out.pT})`,
      );
      assert.ok(
        Number.isFinite(fx.pPyInt8.pA) && Number.isFinite(fx.pPyInt8.pN) && Number.isFinite(fx.pPyInt8.pT),
        `${fx.id}: non-finite python reference probabilities`,
      );

      const dT = Math.abs(out.pT - fx.pPyInt8.pT);
      const dA = Math.abs(out.pA - fx.pPyInt8.pA);
      const dN = Math.abs(out.pN - fx.pPyInt8.pN);
      const dMax = Math.max(dT, dA, dN);
      sumDeltaPt += dT;
      sumDeltaAll += dA + dN + dT;
      if (dMax > maxDeltaInt8) {
        maxDeltaInt8 = dMax;
        maxDeltaInt8Id = `${fx.id} (${fx.script})`;
      }

      const dFp = Math.abs(fx.pPyInt8.pT - fx.pPyFp32.pT);
      sumDeltaFp32 += dFp;
      if (dFp > maxDeltaFp32) maxDeltaFp32 = dFp;

      for (const [label, got, exp] of [
        ['C', out.C, fx.C],
        ['V', out.V, fx.V],
        ['U', out.U, fx.U],
      ] as const) {
        for (let i = 0; i < exp.length; i += 1) {
          const diff = Math.abs(got[i] - exp[i]);
          if (diff > maxDomDiff) {
            maxDomDiff = diff;
            maxDomInfo = `${fx.id} ${label}[${i}] node=${got[i]} py=${exp[i]}`;
          }
        }
      }

      const tfDiff = Math.max(...out.pTf.map((v, i) => Math.abs(v - fx.pTf[i])));
      if (tfDiff > maxTfDiff) {
        maxTfDiff = tfDiff;
        maxTfId = fx.id;
      }

      const e5Diff = Math.max(...out.pE5.map((v, i) => Math.abs(v - fx.pE5_int8[i])));
      if (e5Diff > maxE5Diff) {
        maxE5Diff = e5Diff;
        maxE5Id = fx.id;
      }

      if (dMax >= 0.01) {
        mismatches.push(
          `${fx.id} [${fx.script}]: node=(${out.pA.toFixed(4)},${out.pN.toFixed(4)},${out.pT.toFixed(4)}) ` +
            `pyInt8=(${fx.pPyInt8.pA.toFixed(4)},${fx.pPyInt8.pN.toFixed(4)},${fx.pPyInt8.pT.toFixed(4)}) ` +
            `dMax=${dMax.toFixed(5)} tfDiff=${tfDiff.toFixed(5)} e5Diff=${e5Diff.toFixed(5)}`,
        );
      }
    }

    console.log(
      `[v13 parity] n=${payload.fixtures.length} ` +
        `max|node-pyINT8|=${maxDeltaInt8.toFixed(6)} (${maxDeltaInt8Id}) ` +
        `meanAll=${(sumDeltaAll / (payload.fixtures.length * 3)).toFixed(6)} ` +
        `meanPt=${(sumDeltaPt / payload.fixtures.length).toFixed(6)} | ` +
        `pyINT8-vs-FP32 max=${maxDeltaFp32.toFixed(5)} mean=${(sumDeltaFp32 / payload.fixtures.length).toFixed(5)} | ` +
        `maxTfDiff=${maxTfDiff.toFixed(6)} (${maxTfId}) | maxE5Diff=${maxE5Diff.toFixed(6)} (${maxE5Id}) | maxDomDiff=${maxDomDiff.toFixed(6)} (${maxDomInfo})`,
    );

    assert.equal(mismatches.length, 0, `Parity mismatches (>= 0.01):\n${mismatches.join('\n')}`);
    assert.ok(maxDeltaInt8 < 0.01, `max |p_node - p_py_int8| = ${maxDeltaInt8} >= 0.01`);
  },
);
