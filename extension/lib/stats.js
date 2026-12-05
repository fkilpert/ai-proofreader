/**
 * Usage statistics per host + model + thinking level: requests, failures by kind,
 * durations, suggestions by category, and how many suggestions were accepted or
 * ignored. Numbers only: no email text, no API key.
 *
 * The durations of successful requests also feed the time estimate on the confirm and
 * loading bars (this replaced the separate timing store).
 */
import { REQUEST_TIMINGS_KEY, STATS_KEY } from "./defaults.js";
import { buildModelCapabilityKey } from "./storage.js";
import { timingModelKey } from "./models.js";
import { appendTimingSample, estimateDurationMs } from "./timing.js";

/** Duration samples kept per key: enough for a median and a "slowest 10 %". */
export const MAX_DURATION_SAMPLES = 30;
/** Cap on distinct keys so storage cannot grow without bound. */
const MAX_STATS_KEYS = 100;

/** Failure classes, from the request error kinds; "background" = lost when the background stopped. */
export const FAILURE_CLASSES = Object.freeze([
  "timeout", "stall", "rate_limit", "http", "network", "empty", "parse", "background", "other",
]);
const SUGGESTION_CATEGORIES = Object.freeze(["spelling", "grammar", "style"]);

/** The key for a request: API URL, model and the thinking value sent (`null` = none). */
export function statsKeyFor(baseUrl, model, sent) {
  return buildModelCapabilityKey(baseUrl, timingModelKey(model, sent));
}

function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return String(baseUrl || "");
  }
}

function emptyEntry({ baseUrl = "", model = "", thinking = null } = {}) {
  return {
    host: hostOf(baseUrl),
    model: typeof model === "string" ? model.trim() : "",
    thinking: thinking ?? null,
    requests: 0,
    ok: 0,
    failures: Object.fromEntries(FAILURE_CLASSES.map((c) => [c, 0])),
    samples: [],
    suggestions: Object.fromEntries(SUGGESTION_CATEGORIES.map((c) => [c, 0])),
    accepted: 0,
    ignored: 0,
    updatedAt: 0,
  };
}

/** Fill in fields an entry stored by an older version may lack. */
function normalizeEntry(raw) {
  const base = emptyEntry();
  if (!raw || typeof raw !== "object") return base;
  return {
    ...base,
    ...raw,
    failures: { ...base.failures, ...(raw.failures || {}) },
    suggestions: { ...base.suggestions, ...(raw.suggestions || {}) },
    samples: Array.isArray(raw.samples) ? raw.samples : [],
  };
}

async function readMap(storageArea) {
  if (!storageArea || typeof storageArea.get !== "function") return {};
  try {
    const data = await storageArea.get(STATS_KEY);
    const map = data?.[STATS_KEY];
    return map && typeof map === "object" ? map : {};
  } catch {
    return {};
  }
}

function trim(map) {
  const entries = Object.entries(map);
  if (entries.length <= MAX_STATS_KEYS) return map;
  return Object.fromEntries(
    entries
      .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0))
      .slice(0, MAX_STATS_KEYS),
  );
}

// Updates run one after another, so two finishing requests cannot overwrite each other.
let queue = Promise.resolve();

function update(storageArea, key, change, { onlyExisting = false } = {}) {
  if (!key || !storageArea || typeof storageArea.set !== "function") return Promise.resolve();
  const run = queue.then(async () => {
    const map = { ...(await readMap(storageArea)) };
    if (onlyExisting && !map[key]) return;
    const entry = normalizeEntry(map[key]);
    change(entry);
    entry.updatedAt = Date.now();
    map[key] = entry;
    await storageArea.set({ [STATS_KEY]: trim(map) });
  }).catch(() => {
    // Statistics are a nicety; a storage error must never break proofreading.
  });
  queue = run;
  return run;
}

/**
 * Record one finished request.
 * - `ok`: whether results came back
 * - `errorKind`: the error's kind on failure (mapped to a failure class)
 * - `ms`, `chars`: duration and email length of a successful request
 * - `suggestions`: issues returned, by category
 */
export function recordRequest(
  { baseUrl, model, thinking = null, ok, errorKind = null, ms = null, chars = 0, suggestions = null },
  storageArea = globalThis.browser?.storage?.local,
) {
  const key = statsKeyFor(baseUrl, model, thinking);
  return update(storageArea, key, (entry) => {
    entry.host = hostOf(baseUrl);
    entry.model = model.trim();
    entry.thinking = thinking ?? null;
    entry.requests += 1;
    if (ok) {
      entry.ok += 1;
      entry.samples = appendTimingSample(entry.samples, { ms, chars }).slice(-MAX_DURATION_SAMPLES);
      for (const category of SUGGESTION_CATEGORIES) {
        entry.suggestions[category] += Math.max(0, Number(suggestions?.[category]) || 0);
      }
    } else {
      const cls = FAILURE_CLASSES.includes(errorKind) ? errorKind : "other";
      entry.failures[cls] += 1;
    }
  });
}

/** Count suggestions the user applied (`accepted`) or dismissed (`ignored`). */
export function recordFeedback(key, { accepted = 0, ignored = 0 }, storageArea = globalThis.browser?.storage?.local) {
  const a = Math.max(0, Math.floor(Number(accepted) || 0));
  const i = Math.max(0, Math.floor(Number(ignored) || 0));
  if (typeof key !== "string" || (!a && !i)) return Promise.resolve();
  // Feedback only adds to a key that a request created.
  return update(storageArea, key, (entry) => {
    entry.accepted += a;
    entry.ignored += i;
  }, { onlyExisting: true });
}

/** Estimated duration in ms for a request with `chars` characters, or `null` without history. */
export async function getEstimatedDurationMs(
  baseUrl,
  model,
  thinking,
  chars,
  storageArea = globalThis.browser?.storage?.local,
) {
  const key = statsKeyFor(baseUrl, model, thinking);
  if (!key) return null;
  const map = await readMap(storageArea);
  return estimateDurationMs(map[key]?.samples, chars);
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

/** One row per key for the Settings table, most recently used first. */
export function summarizeStats(map) {
  return Object.entries(map && typeof map === "object" ? map : {})
    .map(([key, raw]) => {
      const e = normalizeEntry(raw);
      const durations = e.samples.map((s) => s.ms).filter((ms) => Number.isFinite(ms));
      const failed = Object.values(e.failures).reduce((n, v) => n + (Number(v) || 0), 0);
      const decided = e.accepted + e.ignored;
      return {
        key,
        host: e.host,
        model: e.model,
        thinking: e.thinking,
        requests: e.requests,
        ok: e.ok,
        failed,
        failures: e.failures,
        medianMs: percentile(durations, 50),
        slowestMs: percentile(durations, 90),
        suggestions: e.suggestions,
        accepted: e.accepted,
        ignored: e.ignored,
        acceptanceRate: decided ? e.accepted / decided : null,
        updatedAt: e.updatedAt,
      };
    })
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function readStats(storageArea = globalThis.browser?.storage?.local) {
  return readMap(storageArea);
}

export async function resetStats(storageArea = globalThis.browser?.storage?.local) {
  await queue;
  if (storageArea && typeof storageArea.remove === "function") {
    await storageArea.remove(STATS_KEY);
  }
}

/** The statistics as JSON text for "Export JSON": the table rows and the raw entries. */
export function exportStatsJson(map, { now = new Date() } = {}) {
  return JSON.stringify({
    exportedAt: now.toISOString(),
    rows: summarizeStats(map).map(({ updatedAt, ...row }) => ({ ...row, updatedAt: new Date(updatedAt).toISOString() })),
    raw: map,
  }, null, 2);
}

/**
 * Move durations from the old timing store (before version 0.5) into the statistics,
 * once. Keys are the same (API URL :: model#thinking). Requests are not counted: the
 * old store only knew durations.
 */
export async function migrateTimingStore(storageArea = globalThis.browser?.storage?.local) {
  if (!storageArea || typeof storageArea.get !== "function") return;
  try {
    const data = await storageArea.get(REQUEST_TIMINGS_KEY);
    const old = data?.[REQUEST_TIMINGS_KEY];
    if (!old || typeof old !== "object") return;
    await (queue = queue.then(async () => {
      const map = { ...(await readMap(storageArea)) };
      for (const [key, value] of Object.entries(old)) {
        if (map[key] || !Array.isArray(value?.samples)) continue;
        const sep = key.lastIndexOf("::");
        const modelPart = sep === -1 ? "" : key.slice(sep + 2);
        const [model, thinking = null] = modelPart.split("#");
        const entry = emptyEntry({ baseUrl: sep === -1 ? "" : key.slice(0, sep), model, thinking });
        entry.samples = value.samples.slice(-MAX_DURATION_SAMPLES);
        entry.updatedAt = Number(value.updatedAt) || 0;
        map[key] = entry;
      }
      await storageArea.set({ [STATS_KEY]: trim(map) });
      if (typeof storageArea.remove === "function") await storageArea.remove(REQUEST_TIMINGS_KEY);
    }).catch(() => {}));
  } catch {
    // ignore
  }
}
