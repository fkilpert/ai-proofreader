import {
  DEFAULT_SETTINGS,
  STORAGE_KEY,
  NO_TEMPERATURE_MODELS_KEY,
  REJECTED_REASONING_EFFORT_KEY,
  CACHED_MODELS_KEY,
  SETTINGS_VERSION,
  LEGACY_DEFAULT_TIMEOUT_SECONDS,
} from "./defaults.js";
import { sanitizeThinkingLevel } from "./models.js";

/**
 * Clamp a numeric value safely within bounds, treating empty/null/undefined as fallback.
 */
function clampNumber(value, min, max, fallback) {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Clamp an optional numeric setting that may legitimately be `null` (e.g., model-default temperature).
 */
function sanitizeOptionalTemperature(value) {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return null;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_SETTINGS.temperature;
  return Math.min(1.5, Math.max(0, num));
}

/**
 * Parse and validate a numeric form field without silently clamping out-of-range input.
 * Empty strings resolve to `null` (when `allowEmptyNull` is true) or `defaultValue`.
 */
export function parseNumericField(
  rawValue,
  { min, max, defaultValue, allowEmptyNull = false, label = "Value" } = {},
) {
  if (rawValue === null || rawValue === undefined || String(rawValue).trim() === "") {
    return {
      ok: true,
      value: allowEmptyNull ? null : defaultValue,
    };
  }
  const num = Number(String(rawValue).trim());
  if (!Number.isFinite(num)) {
    return {
      ok: false,
      error: `${label} must be a valid number.`,
    };
  }
  if (num < min || num > max) {
    return {
      ok: false,
      error: `${label} must be between ${min} and ${max}.`,
    };
  }
  return { ok: true, value: num };
}

/**
 * Normalize and deduplicate the personal ignore list.
 */
export function normalizeIgnoreList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(trimmed);
    }
  }
  return result;
}

/**
 * Merge a base stored ignore list with local delta changes (`added` terms and `removed` lowercase keys)
 * so concurrent additions from compose windows are preserved on Save.
 */
export function mergeIgnoreList(baseList, { added = [], removed = [] } = {}) {
  const removedKeys = new Set(
    Array.from(removed)
      .filter((t) => typeof t === "string" && t.trim())
      .map((t) => t.trim().toLowerCase()),
  );
  const kept = normalizeIgnoreList(baseList).filter(
    (term) => !removedKeys.has(term.toLowerCase()),
  );
  const addedTerms = Array.from(added).filter((t) => typeof t === "string" && t.trim());
  return normalizeIgnoreList([...kept, ...addedTerms]);
}

/**
 * Merge stored settings with defaults and sanitize types/ranges.
 */
/** Most models whose last thinking level is remembered; the oldest entries are dropped. */
const MAX_REMEMBERED_THINKING_LEVELS = 50;

function sanitizeThinkingLevelByModel(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [model, level] of Object.entries(raw)) {
    const key = model.trim().toLowerCase();
    if (key && typeof level === "string" && sanitizeThinkingLevel(level) === level) out[key] = level;
  }
  return out;
}

/** Record `level` as the current model's level, newest last, within the cap. */
function rememberThinkingLevel(map, model, level) {
  const key = model.trim().toLowerCase();
  if (!key) return map;
  delete map[key];
  map[key] = level;
  const keys = Object.keys(map);
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_THINKING_LEVELS))) {
    delete map[old];
  }
  return map;
}

/** The thinking level last used with `model`, or `null` if it was never used. */
export function rememberedThinkingLevel(settings, model) {
  const key = typeof model === "string" ? model.trim().toLowerCase() : "";
  const level = key ? settings?.thinkingLevelByModel?.[key] : undefined;
  return typeof level === "string" ? level : null;
}

export function sanitizeSettings(raw = {}) {
  const rawObj = raw && typeof raw === "object" ? raw : {};
  const merged = { ...DEFAULT_SETTINGS, ...rawObj };

  // Settings saved before version 2 that still hold the old 45 s default move to the
  // new default. A value the user chose deliberately (anything else) is kept, and
  // once saved as version 2 an explicit 45 stays 45.
  const storedVersion = Number(rawObj.settingsVersion) || 1;
  if (storedVersion < 2 && Number(rawObj.timeoutSeconds) === LEGACY_DEFAULT_TIMEOUT_SECONDS) {
    merged.timeoutSeconds = DEFAULT_SETTINGS.timeoutSeconds;
  }
  // Before version 3 every saved form stored "underline", the default then, whether
  // chosen or not. Those move to the new default, text marker colors, once.
  if (storedVersion < 3 && rawObj.highlightStyle === "underline") {
    merged.highlightStyle = DEFAULT_SETTINGS.highlightStyle;
  }
  // Before version 4 "match_email" was the default and stored by every saved form.
  // Those move to the new default, Thunderbird's UI language, once; any other choice
  // is kept.
  if (storedVersion < 4 && rawObj.explanationLanguage === "match_email") {
    merged.explanationLanguage = DEFAULT_SETTINGS.explanationLanguage;
  }

  return {
    providerPreset: typeof merged.providerPreset === "string" ? merged.providerPreset : DEFAULT_SETTINGS.providerPreset,
    apiBaseUrl: typeof merged.apiBaseUrl === "string" ? merged.apiBaseUrl.trim() : DEFAULT_SETTINGS.apiBaseUrl,
    apiKey: typeof merged.apiKey === "string" ? merged.apiKey.trim() : "",
    model: typeof merged.model === "string" ? merged.model.trim() : DEFAULT_SETTINGS.model,

    includeStyleSuggestions: Boolean(merged.includeStyleSuggestions),
    emailLanguage: typeof merged.emailLanguage === "string" && merged.emailLanguage.trim()
      ? merged.emailLanguage.trim()
      : "auto",
    explanationLanguage: typeof merged.explanationLanguage === "string" && merged.explanationLanguage.trim()
      ? merged.explanationLanguage.trim()
      : DEFAULT_SETTINGS.explanationLanguage,
    customInstructions: typeof merged.customInstructions === "string" ? merged.customInstructions : "",
    personalIgnoreList: normalizeIgnoreList(merged.personalIgnoreList),
    highlightStyle: merged.highlightStyle === "underline" ? "underline" : "background",

    confirmExternalApi: Boolean(merged.confirmExternalApi),
    warnEncryptedExternal: Boolean(merged.warnEncryptedExternal),
    warnUnresolvedOnSend: Boolean(merged.warnUnresolvedOnSend),
    autoProofreadBeforeSend: Boolean(merged.autoProofreadBeforeSend),

    timeoutSeconds: clampNumber(merged.timeoutSeconds, 5, 300, DEFAULT_SETTINGS.timeoutSeconds),
    temperature: sanitizeOptionalTemperature(merged.temperature),
    thinkingLevel: sanitizeThinkingLevel(merged.thinkingLevel),
    thinkingLevelByModel: rememberThinkingLevel(
      sanitizeThinkingLevelByModel(merged.thinkingLevelByModel),
      typeof merged.model === "string" ? merged.model : "",
      sanitizeThinkingLevel(merged.thinkingLevel),
    ),
    maxCharWarningThreshold: clampNumber(
      merged.maxCharWarningThreshold,
      500,
      200000,
      DEFAULT_SETTINGS.maxCharWarningThreshold,
    ),
    extraHeadersJson: typeof merged.extraHeadersJson === "string" ? merged.extraHeadersJson.trim() || "{}" : "{}",

    debugLogIncludeContent: Boolean(merged.debugLogIncludeContent),
    settingsVersion: SETTINGS_VERSION,
  };
}

/**
 * Validate and parse extra HTTP headers JSON string.
 * Returns { ok: true, headers } or { ok: false, error }.
 */
export function parseExtraHeaders(jsonString) {
  const trimmed = (jsonString || "").trim();
  if (!trimmed) {
    return { ok: true, headers: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, error: `Invalid JSON in extra headers: ${err.message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Extra headers must be a JSON object mapping header names to string values." };
  }
  const headers = {};
  for (const [key, value] of Object.entries(parsed)) {
    const k = key.trim();
    if (!k) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return { ok: false, error: `Header "${k}" must have a string value.` };
    }
    headers[k] = String(value);
  }
  return { ok: true, headers };
}

/**
 * Load settings strictly from browser.storage.local (never synced).
 */
export async function getSettings(storageArea = globalThis.browser?.storage?.local) {
  if (!storageArea) {
    return sanitizeSettings({});
  }
  const data = await storageArea.get(STORAGE_KEY);
  return sanitizeSettings(data?.[STORAGE_KEY]);
}

/**
 * Save settings strictly to browser.storage.local.
 */
export async function saveSettings(partial, storageArea = globalThis.browser?.storage?.local) {
  const current = await getSettings(storageArea);
  const next = sanitizeSettings({ ...current, ...partial });
  if (storageArea) {
    await storageArea.set({ [STORAGE_KEY]: next });
  }
  return next;
}

/**
 * Add a word or phrase to the local personal ignore list.
 */
export async function addIgnoredTerm(term, storageArea = globalThis.browser?.storage?.local) {
  const trimmed = typeof term === "string" ? term.trim() : "";
  if (!trimmed) return getSettings(storageArea);
  const current = await getSettings(storageArea);
  const nextList = normalizeIgnoreList([...current.personalIgnoreList, trimmed]);
  return saveSettings({ personalIgnoreList: nextList }, storageArea);
}

/**
 * Remove a word or phrase from the local personal ignore list.
 */
export async function removeIgnoredTerm(term, storageArea = globalThis.browser?.storage?.local) {
  const target = typeof term === "string" ? term.trim().toLowerCase() : "";
  const current = await getSettings(storageArea);
  const nextList = current.personalIgnoreList.filter((item) => item.toLowerCase() !== target);
  return saveSettings({ personalIgnoreList: nextList }, storageArea);
}

/**
 * Build a stable capability key for (baseUrl, model).
 */
export function buildModelCapabilityKey(baseUrl, model) {
  const url = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/, "").toLowerCase() : "";
  const mod = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (!url || !mod) return "";
  return `${url}::${mod}`;
}

async function hasCapabilityFlag(mapKey, key, storageArea) {
  if (!key || !storageArea || typeof storageArea.get !== "function") return false;
  try {
    const data = await storageArea.get(mapKey);
    const map = data?.[mapKey];
    return Boolean(map && typeof map === "object" && map[key]);
  } catch {
    return false;
  }
}

async function setCapabilityFlag(mapKey, key, storageArea) {
  if (!key || !storageArea || typeof storageArea.get !== "function" || typeof storageArea.set !== "function") {
    return;
  }
  try {
    const data = await storageArea.get(mapKey);
    const existing = data?.[mapKey];
    const map = existing && typeof existing === "object" ? { ...existing } : {};
    map[key] = Date.now();
    // Cap stored entries to avoid unbounded growth
    const entries = Object.entries(map);
    if (entries.length > 200) {
      entries.sort((a, b) => (Number(b[1]) || 0) - (Number(a[1]) || 0));
      await storageArea.set({ [mapKey]: Object.fromEntries(entries.slice(0, 200)) });
      return;
    }
    await storageArea.set({ [mapKey]: map });
  } catch {
    // Ignore capability-cache write errors
  }
}

/**
 * Check whether `(baseUrl, model)` previously rejected custom `temperature` values.
 */
export function isModelNoTemperature(baseUrl, model, storageArea = globalThis.browser?.storage?.local) {
  return hasCapabilityFlag(NO_TEMPERATURE_MODELS_KEY, buildModelCapabilityKey(baseUrl, model), storageArea);
}

/**
 * Remember that `(baseUrl, model)` rejects custom `temperature` values so subsequent
 * calls omit `temperature` immediately without a failed round trip.
 */
export function markModelNoTemperature(baseUrl, model, storageArea = globalThis.browser?.storage?.local) {
  return setCapabilityFlag(NO_TEMPERATURE_MODELS_KEY, buildModelCapabilityKey(baseUrl, model), storageArea);
}

function reasoningEffortKey(baseUrl, model, value) {
  const key = buildModelCapabilityKey(baseUrl, model);
  return key && typeof value === "string" && value ? `${key}::${value.toLowerCase()}` : "";
}

/**
 * Check whether `(baseUrl, model)` rejected this `reasoning_effort` value before.
 * Each value is remembered on its own, so another level is still tried.
 */
export function isReasoningEffortRejected(baseUrl, model, value, storageArea = globalThis.browser?.storage?.local) {
  return hasCapabilityFlag(REJECTED_REASONING_EFFORT_KEY, reasoningEffortKey(baseUrl, model, value), storageArea);
}

export function markReasoningEffortRejected(baseUrl, model, value, storageArea = globalThis.browser?.storage?.local) {
  return setCapabilityFlag(REJECTED_REASONING_EFFORT_KEY, reasoningEffortKey(baseUrl, model, value), storageArea);
}

function normalizeUrlCacheKey(baseUrl) {
  if (typeof baseUrl !== "string") return "";
  let url = baseUrl.trim().replace(/\/+$/, "");
  url = url.replace(/\/chat\/completions$/i, "").replace(/\/models$/i, "").replace(/\/+$/, "");
  return url.toLowerCase();
}

/**
 * Merge and deduplicate selectable model IDs for the compose bar dropdown.
 * Guarantees `currentModel` is present if non-empty.
 */
export function buildSelectableModelList({ currentModel = "", cachedModels = [], statsModels = [] } = {}) {
  const seen = new Map();
  const add = (id) => {
    if (typeof id !== "string") return;
    const trimmed = id.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) seen.set(key, trimmed);
  };
  for (const id of Array.isArray(cachedModels) ? cachedModels : []) add(id);
  for (const id of Array.isArray(statsModels) ? statsModels : []) add(id);
  add(currentModel);
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
}

/**
 * Read the cached `/models` list for an API base URL.
 * Returns `{ models: string[], fetchedAt: number }`.
 */
export async function getCachedModels(baseUrl, storageArea = globalThis.browser?.storage?.local) {
  const key = normalizeUrlCacheKey(baseUrl);
  if (!key || !storageArea || typeof storageArea.get !== "function") {
    return { models: [], fetchedAt: 0 };
  }
  try {
    const data = await storageArea.get(CACHED_MODELS_KEY);
    const entry = data?.[CACHED_MODELS_KEY]?.[key];
    if (!entry || !Array.isArray(entry.models)) return { models: [], fetchedAt: 0 };
    const models = entry.models.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim());
    const fetchedAt = Number.isFinite(entry.fetchedAt) ? entry.fetchedAt : 0;
    return { models, fetchedAt };
  } catch {
    return { models: [], fetchedAt: 0 };
  }
}

/**
 * Persist a fetched `/models` list per normalized API base URL (capped to 20 endpoints).
 */
export async function saveCachedModels(
  baseUrl,
  models,
  storageArea = globalThis.browser?.storage?.local,
  now = Date.now(),
) {
  const key = normalizeUrlCacheKey(baseUrl);
  if (!key || !storageArea || typeof storageArea.get !== "function" || typeof storageArea.set !== "function") {
    return [];
  }
  const normalized = buildSelectableModelList({ cachedModels: models });
  try {
    const data = await storageArea.get(CACHED_MODELS_KEY);
    const existing = data?.[CACHED_MODELS_KEY];
    const map = existing && typeof existing === "object" ? { ...existing } : {};
    map[key] = { models: normalized, fetchedAt: now };
    const entries = Object.entries(map);
    if (entries.length > 20) {
      entries.sort((a, b) => (Number(b[1]?.fetchedAt) || 0) - (Number(a[1]?.fetchedAt) || 0));
      await storageArea.set({ [CACHED_MODELS_KEY]: Object.fromEntries(entries.slice(0, 20)) });
      return normalized;
    }
    await storageArea.set({ [CACHED_MODELS_KEY]: map });
  } catch {
    // Ignore cache write errors
  }
  return normalized;
}
