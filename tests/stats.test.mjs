import test from "node:test";
import assert from "node:assert/strict";

import {
  recordRequest,
  recordFeedback,
  getEstimatedDurationMs,
  summarizeStats,
  readStats,
  resetStats,
  exportStatsJson,
  migrateTimingStore,
  statsKeyFor,
} from "../extension/lib/stats.js";
import { REQUEST_TIMINGS_KEY, STATS_KEY } from "../extension/lib/defaults.js";

function memoryStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    async get(key) { return { [key]: store[key] }; },
    async set(obj) { Object.assign(store, structuredClone(obj)); },
    async remove(key) { delete store[key]; },
  };
}

const URL_A = "https://saia.gwdg.de/v1";

test("requests are counted per host, model and thinking level", async () => {
  const storage = memoryStorage();
  await recordRequest({ baseUrl: URL_A, model: "glm-5.3", thinking: "low", ok: true, ms: 4000, chars: 300,
    suggestions: { spelling: 2, grammar: 1 } }, storage);
  await recordRequest({ baseUrl: URL_A, model: "glm-5.3", thinking: "low", ok: false, errorKind: "timeout" }, storage);
  await recordRequest({ baseUrl: URL_A, model: "glm-5.3", thinking: "high", ok: false, errorKind: "weird" }, storage);

  const rows = summarizeStats(await readStats(storage));
  assert.equal(rows.length, 2);
  const low = rows.find((r) => r.thinking === "low");
  assert.equal(low.host, "saia.gwdg.de");
  assert.equal(low.model, "glm-5.3");
  assert.equal(low.requests, 2);
  assert.equal(low.ok, 1);
  assert.equal(low.failed, 1);
  assert.equal(low.failures.timeout, 1);
  assert.deepEqual(low.suggestions, { spelling: 2, grammar: 1, style: 0 });
  assert.equal(low.medianMs, 4000);
  const high = rows.find((r) => r.thinking === "high");
  assert.equal(high.failures.other, 1, "unknown kinds count as other");
});

test("accepted and ignored suggestions give the acceptance rate", async () => {
  const storage = memoryStorage();
  await recordRequest({ baseUrl: URL_A, model: "m", thinking: null, ok: true, ms: 1000, chars: 10 }, storage);
  const key = statsKeyFor(URL_A, "m", null);
  await recordFeedback(key, { accepted: 3 }, storage);
  await recordFeedback(key, { ignored: 1 }, storage);
  await recordFeedback("https://other/v1::nobody", { accepted: 5 }, storage); // no such key: dropped

  const rows = summarizeStats(await readStats(storage));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].accepted, 3);
  assert.equal(rows[0].ignored, 1);
  assert.equal(rows[0].acceptanceRate, 0.75);
});

test("median and slowest 10 % come from the successful durations", async () => {
  const storage = memoryStorage();
  for (let i = 1; i <= 10; i += 1) {
    await recordRequest({ baseUrl: URL_A, model: "m", ok: true, ms: i * 1000, chars: 100 }, storage);
  }
  const [row] = summarizeStats(await readStats(storage));
  assert.equal(row.medianMs, 5000);
  assert.equal(row.slowestMs, 9000);
  assert.equal(row.acceptanceRate, null, "no decisions yet");
});

test("the time estimate uses the same key, so it is kept per thinking level", async () => {
  const storage = memoryStorage();
  assert.equal(await getEstimatedDurationMs(URL_A, "glm-5.3", "low", 100, storage), null);
  await recordRequest({ baseUrl: URL_A, model: "glm-5.3", thinking: "low", ok: true, ms: 3000, chars: 100 }, storage);
  await recordRequest({ baseUrl: `${URL_A}/`, model: "GLM-5.3", thinking: "low", ok: true, ms: 5000, chars: 100 }, storage);
  await recordRequest({ baseUrl: URL_A, model: "glm-5.3", thinking: "max", ok: true, ms: 90000, chars: 100 }, storage);
  assert.equal(await getEstimatedDurationMs(URL_A, "glm-5.3", "low", 100, storage), 4000);
  assert.equal(await getEstimatedDurationMs(URL_A, "glm-5.3", "max", 100, storage), 90000);
});

test("updates that finish together are all kept", async () => {
  const storage = memoryStorage();
  await Promise.all(Array.from({ length: 5 }, () =>
    recordRequest({ baseUrl: URL_A, model: "m", ok: true, ms: 1000, chars: 10 }, storage)));
  assert.equal(summarizeStats(await readStats(storage))[0].requests, 5);
});

test("Reset empties the statistics; Export JSON holds rows and raw data but no text", async () => {
  const storage = memoryStorage();
  await recordRequest({ baseUrl: URL_A, model: "m", ok: true, ms: 1000, chars: 10, suggestions: { spelling: 1 } }, storage);
  const json = JSON.parse(exportStatsJson(await readStats(storage), { now: new Date("2026-12-05T10:00:00Z") }));
  assert.equal(json.exportedAt, "2026-12-05T10:00:00.000Z");
  assert.equal(json.rows.length, 1);
  assert.equal(json.rows[0].suggestions.spelling, 1);
  assert.ok(json.raw[statsKeyFor(URL_A, "m", null)]);

  await resetStats(storage);
  assert.equal(storage.store[STATS_KEY], undefined);
  assert.deepEqual(summarizeStats(await readStats(storage)), []);
});

test("durations from the old timing store move into the statistics once", async () => {
  const storage = memoryStorage({
    [REQUEST_TIMINGS_KEY]: {
      "https://saia.gwdg.de/v1::glm-5.3#low": { samples: [{ ms: 3000, chars: 100 }], updatedAt: 5 },
    },
  });
  await migrateTimingStore(storage);
  assert.equal(storage.store[REQUEST_TIMINGS_KEY], undefined, "old store removed");
  const [row] = summarizeStats(await readStats(storage));
  assert.equal(row.model, "glm-5.3");
  assert.equal(row.thinking, "low");
  assert.equal(row.host, "saia.gwdg.de");
  assert.equal(row.requests, 0, "the old store did not count requests");
  assert.equal(await getEstimatedDurationMs("https://saia.gwdg.de/v1", "glm-5.3", "low", 100, storage), 3000);
});
