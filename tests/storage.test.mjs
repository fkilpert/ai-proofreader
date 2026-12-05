import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_SETTINGS } from "../extension/lib/defaults.js";
import {
  sanitizeSettings,
  normalizeIgnoreList,
  mergeIgnoreList,
  parseNumericField,
  parseExtraHeaders,
  getSettings,
  saveSettings,
  addIgnoredTerm,
  removeIgnoredTerm,
  isModelNoTemperature,
  markModelNoTemperature,
  buildSelectableModelList,
  getCachedModels,
  saveCachedModels,
  rememberedThinkingLevel,
} from "../extension/lib/storage.js";

function createMemoryStorage() {
  const store = {};
  return {
    async get(key) {
      return { [key]: store[key] };
    },
    async set(obj) {
      Object.assign(store, obj);
    },
  };
}

test("sanitizeSettings clamps numeric bounds, preserves empty defaults, and allows null temperature", () => {
  const defaults = sanitizeSettings({});
  assert.equal(defaults.timeoutSeconds, DEFAULT_SETTINGS.timeoutSeconds);
  assert.equal(defaults.temperature, null);
  assert.equal(defaults.maxCharWarningThreshold, DEFAULT_SETTINGS.maxCharWarningThreshold);

  // Empty strings restore defaults rather than clamping Number("") === 0 to min
  const emptyInputs = sanitizeSettings({
    timeoutSeconds: "",
    temperature: "",
    maxCharWarningThreshold: "",
  });
  assert.equal(emptyInputs.timeoutSeconds, DEFAULT_SETTINGS.timeoutSeconds);
  assert.equal(emptyInputs.temperature, null);
  assert.equal(emptyInputs.maxCharWarningThreshold, 12000);

  const clamped = sanitizeSettings({
    timeoutSeconds: 9999,
    temperature: -2,
    maxCharWarningThreshold: 10,
    personalIgnoreList: ["  foo ", "FOO", "bar", ""],
  });
  assert.equal(clamped.timeoutSeconds, 300);
  assert.equal(clamped.temperature, 0);
  assert.equal(clamped.maxCharWarningThreshold, 500);
  assert.deepEqual(clamped.personalIgnoreList, ["foo", "bar"]);
});

test("parseNumericField returns defaults on empty and errors on out-of-range values", () => {
  assert.deepEqual(
    parseNumericField("", { min: 5, max: 300, defaultValue: 45, label: "Timeout" }),
    { ok: true, value: 45 },
  );
  assert.deepEqual(
    parseNumericField("   ", { min: 0, max: 1.5, defaultValue: null, allowEmptyNull: true, label: "Temperature" }),
    { ok: true, value: null },
  );
  assert.deepEqual(
    parseNumericField("0.3", { min: 0, max: 1.5, defaultValue: null, allowEmptyNull: true, label: "Temperature" }),
    { ok: true, value: 0.3 },
  );

  const tooLow = parseNumericField("2", { min: 5, max: 300, defaultValue: 45, label: "Timeout" });
  assert.equal(tooLow.ok, false);
  assert.match(tooLow.error, /between 5 and 300/i);

  const notNum = parseNumericField("abc", { min: 5, max: 300, defaultValue: 45, label: "Timeout" });
  assert.equal(notNum.ok, false);
});

test("mergeIgnoreList preserves concurrent compose additions alongside local adds/removes", () => {
  const merged = mergeIgnoreList(["Initial", "AddedFromCompose"], {
    added: ["AddedInOptions"],
    removed: ["initial"],
  });
  assert.deepEqual(merged, ["AddedFromCompose", "AddedInOptions"]);
});

test("parseExtraHeaders validates object shape", () => {
  assert.deepEqual(parseExtraHeaders('{"HTTP-Referer":"https://app.local"}'), {
    ok: true,
    headers: { "HTTP-Referer": "https://app.local" },
  });
  assert.equal(parseExtraHeaders("[]").ok, false);
  assert.equal(parseExtraHeaders("{bad").ok, false);
  assert.equal(parseExtraHeaders('{"X-Test":{"nested":true}}').ok, false);
});

test("storage helpers persist and mutate personalIgnoreList and model capability cache", async () => {
  const mem = createMemoryStorage();
  await saveSettings({ model: "llama3.2", apiBaseUrl: "http://localhost:11434/v1" }, mem);
  await addIgnoredTerm("Thunderbird", mem);
  await addIgnoredTerm("thunderbird", mem);
  await addIgnoredTerm("Okonkwo", mem);

  let current = await getSettings(mem);
  assert.equal(current.model, "llama3.2");
  assert.deepEqual(current.personalIgnoreList, ["Thunderbird", "Okonkwo"]);

  await removeIgnoredTerm("thunderbird", mem);
  current = await getSettings(mem);
  assert.deepEqual(current.personalIgnoreList, ["Okonkwo"]);
  assert.deepEqual(normalizeIgnoreList(["A", "a", "B"]), ["A", "B"]);

  assert.equal(await isModelNoTemperature("https://api.openai.com/v1", "gpt-5", mem), false);
  await markModelNoTemperature("https://api.openai.com/v1/", "GPT-5", mem);
  assert.equal(await isModelNoTemperature("https://api.openai.com/v1", "gpt-5", mem), true);
});

test("sanitizeSettings keeps only known highlight styles", () => {
  assert.equal(sanitizeSettings({}).highlightStyle, "background");
  assert.equal(sanitizeSettings({ highlightStyle: "underline", settingsVersion: 3 }).highlightStyle, "underline");
  assert.equal(sanitizeSettings({ highlightStyle: "sparkles" }).highlightStyle, "background");
});

test("the default timeout is 120 s", () => {
  assert.equal(DEFAULT_SETTINGS.timeoutSeconds, 120);
  assert.equal(sanitizeSettings({}).timeoutSeconds, 120);
});

test("settings saved before version 2 with the old 45 s default move to 120 s", () => {
  // Stored by the old version: no settingsVersion, timeout still at the old default.
  const migrated = sanitizeSettings({ model: "m", timeoutSeconds: 45 });
  assert.equal(migrated.timeoutSeconds, 120);
  assert.equal(migrated.settingsVersion, 4);

  // A value the user chose deliberately is kept.
  assert.equal(sanitizeSettings({ timeoutSeconds: 60 }).timeoutSeconds, 60);
  assert.equal(sanitizeSettings({ timeoutSeconds: 30 }).timeoutSeconds, 30);
});

test("an explicit 45 s saved as version 2 stays 45 s", () => {
  const saved = sanitizeSettings({ timeoutSeconds: 45, settingsVersion: 2 });
  assert.equal(saved.timeoutSeconds, 45);
});

test("underline saved before version 3 (the old default) moves to text marker colors once", () => {
  assert.equal(sanitizeSettings({ highlightStyle: "underline", settingsVersion: 2 }).highlightStyle, "background");
  assert.equal(sanitizeSettings({ highlightStyle: "underline" }).highlightStyle, "background");
  // Chosen again after the change, it stays.
  assert.equal(sanitizeSettings({ highlightStyle: "underline", settingsVersion: 3 }).highlightStyle, "underline");
});

test("explanations are in Thunderbird's UI language by default", () => {
  assert.equal(DEFAULT_SETTINGS.explanationLanguage, "ui");
  assert.equal(sanitizeSettings({}).explanationLanguage, "ui");
  assert.equal(sanitizeSettings({ explanationLanguage: "  " }).explanationLanguage, "ui");
});

test("match_email saved before version 4 (the old default) moves to the UI language once", () => {
  assert.equal(sanitizeSettings({ explanationLanguage: "match_email", settingsVersion: 3 }).explanationLanguage, "ui");
  assert.equal(sanitizeSettings({ explanationLanguage: "match_email" }).explanationLanguage, "ui");
  // Any other choice is kept, and match_email chosen again after the change stays.
  assert.equal(sanitizeSettings({ explanationLanguage: "German", settingsVersion: 3 }).explanationLanguage, "German");
  assert.equal(sanitizeSettings({ explanationLanguage: "English", settingsVersion: 3 }).explanationLanguage, "English");
  assert.equal(sanitizeSettings({ explanationLanguage: "match_email", settingsVersion: 4 }).explanationLanguage, "match_email");
});

test("the debug log content option defaults to off", () => {
  assert.equal(sanitizeSettings({}).debugLogIncludeContent, false);
  assert.equal(sanitizeSettings({ debugLogIncludeContent: true }).debugLogIncludeContent, true);
});

test("cached models persist per normalized API URL and merge cleanly with current and stats models", async () => {
  const mem = createMemoryStorage();
  assert.deepEqual(await getCachedModels("https://llm.example.org/v1", mem), { models: [], fetchedAt: 0 });

  await saveCachedModels(
    "https://llm.example.org/v1/chat/completions",
    ["glm-5.3", "deepseek-v4.1-flash-1017", "GLM-5.3"],
    mem,
    123456,
  );
  const loaded = await getCachedModels("https://llm.example.org/v1/", mem);
  assert.deepEqual(loaded, {
    models: ["deepseek-v4.1-flash-1017", "glm-5.3"],
    fetchedAt: 123456,
  });

  const merged = buildSelectableModelList({
    currentModel: "custom-model",
    cachedModels: loaded.models,
    statsModels: ["gemma-4-31b-it", "glm-5.3"],
  });
  assert.deepEqual(merged, ["custom-model", "deepseek-v4.1-flash-1017", "gemma-4-31b-it", "glm-5.3"]);
});

test("settings remember the last thinking level per model, newest 50 only", () => {
  const settings = sanitizeSettings({
    model: "GLM-5.3",
    thinkingLevel: "high",
    thinkingLevelByModel: { "qwen3.8-27b": "off", broken: "nonsense", "": "low" },
  });
  assert.deepEqual(settings.thinkingLevelByModel, { "qwen3.8-27b": "off", "glm-5.3": "high" });
  assert.equal(rememberedThinkingLevel(settings, "glm-5.3"), "high");
  assert.equal(rememberedThinkingLevel(settings, "Qwen3.8-27B"), "off");
  assert.equal(rememberedThinkingLevel(settings, "unknown"), null);

  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`m${i}`, "low"]));
  const capped = sanitizeSettings({ model: "last", thinkingLevel: "low", thinkingLevelByModel: many });
  const keys = Object.keys(capped.thinkingLevelByModel);
  assert.equal(keys.length, 50);
  assert.equal(keys.at(-1), "last");
  assert.ok(!keys.includes("m0"), "oldest dropped");
});
