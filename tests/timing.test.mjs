import test from "node:test";
import assert from "node:assert/strict";

import {
  estimateDurationMs,
  appendTimingSample,
  MAX_TIMING_SAMPLES,
} from "../extension/lib/timing.js";

test("estimateDurationMs returns null without history and the median with 1-2 samples", () => {
  assert.equal(estimateDurationMs([], 500), null);
  assert.equal(estimateDurationMs(undefined, 500), null);
  assert.equal(estimateDurationMs([{ ms: 4000, chars: 100 }], 5000), 4000);
  assert.equal(estimateDurationMs([{ ms: 4000, chars: 100 }, { ms: 6000, chars: 200 }], 150), 5000);
});

test("estimateDurationMs fits fixed overhead plus per-character time", () => {
  // 2000 ms overhead + 2 ms per character
  const samples = [100, 400, 800, 1500, 3000].map((chars) => ({ ms: 2000 + 2 * chars, chars }));
  assert.equal(estimateDurationMs(samples, 1000), 4000);
  // Short emails keep the overhead instead of scaling to almost nothing
  assert.equal(estimateDurationMs(samples, 50), 2200);
});

test("estimateDurationMs ignores a single slow outlier", () => {
  const samples = [100, 400, 800, 1500, 3000].map((chars) => ({ ms: 2000 + 2 * chars, chars }));
  samples.push({ ms: 60000, chars: 500 });
  const estimate = estimateDurationMs(samples, 1000);
  assert.ok(estimate >= 3800 && estimate <= 4400, `estimate ${estimate}`);
});

test("estimateDurationMs falls back to the median when all samples have the same length", () => {
  const samples = [3000, 5000, 4000].map((ms) => ({ ms, chars: 300 }));
  assert.equal(estimateDurationMs(samples, 300), 4000);
});

test("appendTimingSample keeps only the newest samples", () => {
  let list = [];
  for (let i = 1; i <= MAX_TIMING_SAMPLES + 5; i += 1) {
    list = appendTimingSample(list, { ms: i * 100, chars: i });
  }
  assert.equal(list.length, MAX_TIMING_SAMPLES);
  assert.equal(list[0].ms, 600);
  assert.deepEqual(appendTimingSample(list, { ms: NaN, chars: 1 }), list);
});
