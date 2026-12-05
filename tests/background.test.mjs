/**
 * Loads background.js against a fake `browser` object (one module instance per
 * test file) and checks the Phase 1 message flow:
 * - Confirm and Retry answer at once; the model call runs on its own.
 * - KEEPALIVE tells whether the request still runs.
 * - Retry reuses the user's confirmation for the same host.
 * - A background start logs requests that were lost with the previous instance.
 * - The debug log holds no email text by default.
 */
import test from "node:test";
import assert from "node:assert/strict";

function memoryArea(initial = {}) {
  const store = structuredClone(initial);
  return {
    store,
    async get(key) {
      if (key === null || key === undefined) return structuredClone(store);
      return { [key]: structuredClone(store[key]) };
    },
    async set(obj) {
      Object.assign(store, structuredClone(obj));
    },
    async remove(key) {
      delete store[key];
    },
  };
}

const EMAIL_BODY = "Das nächste Spiel entwickelt Lichtfeld Interactive in Austin.";
const TAB = 7;

const local = memoryArea({
  aiProofreaderSettings: {
    apiBaseUrl: "https://llm.example.org/v1",
    apiKey: "sk-secret-key-123456",
    model: "test-model",
    confirmExternalApi: true,
    timeoutSeconds: 120,
    settingsVersion: 2,
  },
});
// A request that was running when the previous background instance was unloaded.
const session = memoryArea({
  "aiProofreaderTabState:99": {
    activeRequestSeq: 3,
    inFlight: { seq: 3, logId: "lost-1", model: "glm-5.3", startedAt: Date.now() - 31_000 },
  },
});

const toCompose = [];
const listeners = {};
// A test can answer EXTRACT_CONTENT itself (quoted text, Include).
let extractReply = null;

function composeReply(msg) {
  switch (msg.type) {
    case "PING":
      return { ok: true };
    case "EXTRACT_CONTENT":
      if (extractReply) return extractReply(msg);
      return { text: EMAIL_BODY, isSelectionOnly: false, wordCount: 8, charCount: EMAIL_BODY.length, skipped: null };
    case "SHOW_RESULTS":
      return { matchedBodyCount: msg.bodyIssues.length, matchedSubjectCount: 0 };
    default:
      return { ok: true };
  }
}

globalThis.browser = {
  storage: { local, session },
  runtime: {
    onMessage: { addListener: (fn) => { listeners.message = fn; } },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    getManifest: () => ({ version: "0.2.0" }),
    getBrowserInfo: async () => ({ name: "Thunderbird", version: "140.5.0" }),
    getPlatformInfo: async () => ({ os: "linux", arch: "x86-64" }),
    openOptionsPage: async () => {},
  },
  i18n: { getUILanguage: () => "de" },
  scripting: {
    compose: {
      getRegisteredScripts: async () => [],
      unregisterScripts: async () => {},
      registerScripts: async () => {},
    },
    insertCSS: async () => {},
    executeScript: async () => {},
  },
  menus: {
    removeAll: async () => {},
    create() {},
    update: async () => {},
    refresh: async () => {},
    onShown: { addListener() {} },
    onClicked: { addListener() {} },
  },
  composeAction: { onClicked: { addListener: (fn) => { listeners.toolbar = fn; } } },
  commands: { onCommand: { addListener() {} } },
  compose: {
    getComposeDetails: async () => ({ subject: "", isPlainText: false }),
    onBeforeSend: { addListener() {} },
    sendMessage: async () => {},
    setComposeDetails: async () => {},
  },
  tabs: {
    sendMessage: async (tabId, msg) => {
      toCompose.push({ tabId, ...msg });
      return composeReply(msg);
    },
    onRemoved: { addListener() {} },
    query: async () => [],
  },
};

// The model server: each test decides how it answers.
let fetchHandler = null;
globalThis.fetch = (url, init) => fetchHandler(url, init);

function modelAnswer() {
  return new Response(JSON.stringify({
    model: "test-model",
    choices: [{
      message: {
        role: "assistant",
        content: JSON.stringify({
          subjectIssues: [],
          bodyIssues: [{ original: "nächste", replacement: "nächste!", category: "grammar", reason: "x" }],
        }),
      },
      finish_reason: "stop",
    }],
  }), { status: 200, headers: { "content-type": "application/json" } });
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const sendFromCompose = (message) => listeners.message(message, { tab: { id: TAB } });
const composeMessages = (type) => toCompose.filter((m) => m.type === type);

await import("../extension/background/background.js");

test("a background start logs the request the previous instance lost", async () => {
  await waitFor(() => Array.isArray(local.store.aiProofreaderDebugLog), "the start entry");
  const start = local.store.aiProofreaderDebugLog.find((e) => e.event === "background_start");
  assert.ok(start);
  assert.equal(start.interruptedRequests.length, 1);
  assert.equal(start.interruptedRequests[0].model, "glm-5.3");
  assert.ok(start.interruptedRequests[0].runningForMs >= 31_000);
  assert.equal(session.store["aiProofreaderTabState:99"].inFlight, null, "marker cleared");
});

test("confirming answers at once; the result arrives later as its own message", async () => {
  let releaseModel;
  fetchHandler = () => new Promise((resolve) => {
    releaseModel = () => resolve(modelAnswer());
  });

  await listeners.toolbar({ id: TAB });
  const confirm = composeMessages("SHOW_CONFIRM").at(-1);
  assert.ok(confirm, "an external host needs confirmation");
  assert.equal(confirm.model, "test-model");

  const reply = await sendFromCompose({ type: "CONFIRM_PROOFREAD", token: confirm.token });
  assert.deepEqual(reply, { ok: true, accepted: true });
  await waitFor(() => typeof releaseModel === "function", "the model request");
  assert.equal(composeMessages("SHOW_RESULTS").length, 0, "the reply did not wait for the model");

  const loading = composeMessages("SHOW_LOADING").at(-1);
  assert.equal(loading.timeoutMs, 120_000);
  assert.equal(typeof loading.instance, "string");

  const alive = await sendFromCompose({ type: "KEEPALIVE", requestSeq: loading.requestSeq });
  assert.equal(alive.active, true);
  assert.equal(alive.instance, loading.instance);

  releaseModel();
  await waitFor(() => composeMessages("SHOW_RESULTS").length === 1, "the results");
  const results = composeMessages("SHOW_RESULTS")[0];
  assert.equal(results.model, "test-model");
  assert.equal(results.bodyIssues.length, 1);

  const after = await sendFromCompose({ type: "KEEPALIVE", requestSeq: loading.requestSeq });
  assert.equal(after.active, false, "nothing runs any more");

  await waitFor(
    () => (local.store.aiProofreaderDebugLog || []).some((e) => e.type === "request"),
    "the request log entry",
  );
  const entry = local.store.aiProofreaderDebugLog.find((e) => e.type === "request");
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.trigger, "toolbar");
  assert.equal(entry.confirmation.shown, true);
  assert.equal(entry.model, "test-model");
  assert.deepEqual(entry.matched, { body: 1, subject: 0 });
  assert.equal(entry.trace.parse, "ok");
  assert.equal(entry.trace.attempts.length, 1);
  const stored = JSON.stringify(local.store) + JSON.stringify(session.store);
  assert.ok(!stored.includes("Lichtfeld"), "no email text in storage by default");
  assert.equal(session.store["aiProofreaderTabState:7"].inFlight, null, "in-flight marker cleared");
});

test("an error names the model, its kind and the elapsed time", async () => {
  fetchHandler = async () => new Response(JSON.stringify({ error: { message: "The model does not exist" } }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });
  const before = composeMessages("SHOW_ERROR").length;
  // Retry reuses the consent from the confirmation above: no second confirm bar.
  const confirmsBefore = composeMessages("SHOW_CONFIRM").length;
  const reply = await sendFromCompose({ type: "RETRY_PROOFREAD", scope: "auto" });
  assert.deepEqual(reply, { ok: true, accepted: true });
  await waitFor(() => composeMessages("SHOW_ERROR").length > before, "the error");

  assert.equal(composeMessages("SHOW_CONFIRM").length, confirmsBefore, "Retry did not ask again");
  const error = composeMessages("SHOW_ERROR").at(-1);
  assert.equal(error.model, "test-model");
  assert.equal(error.errorKind, "http");
  assert.equal(error.showSettingsButton, true);
  assert.equal(typeof error.elapsedMs, "number");
  assert.match(error.message, /404/);
});

test("Retry with 2× timeout sends at once with the longer timeout", async () => {
  fetchHandler = async () => modelAnswer();
  const loadingsBefore = composeMessages("SHOW_LOADING").length;
  const confirmsBefore = composeMessages("SHOW_CONFIRM").length;
  await sendFromCompose({ type: "RETRY_PROOFREAD", scope: "auto", timeoutSeconds: 240 });
  await waitFor(() => composeMessages("SHOW_LOADING").length > loadingsBefore, "the loading bar");
  assert.equal(composeMessages("SHOW_CONFIRM").length, confirmsBefore);
  assert.equal(composeMessages("SHOW_LOADING").at(-1).timeoutMs, 240_000);
  await waitFor(() => composeMessages("SHOW_RESULTS").length === 2, "the results");
});

test("a new toolbar click still asks for confirmation", async () => {
  const confirmsBefore = composeMessages("SHOW_CONFIRM").length;
  await listeners.toolbar({ id: TAB });
  assert.equal(composeMessages("SHOW_CONFIRM").length, confirmsBefore + 1);
  await sendFromCompose({ type: "CANCEL_REQUEST" });
});

test("the copied debug log has the header, the environment and no API key", async () => {
  await sendFromCompose({ type: "CLIENT_EVENT", event: "lost_contact", reason: "restarted", model: "m", elapsedMs: 31000 });
  const reply = await sendFromCompose({ type: "GET_DEBUG_LOG" });
  assert.equal(reply.ok, true);
  assert.match(reply.text, /^# AI Proofreader debug log/);
  assert.match(reply.text, /Thunderbird 140\.5\.0/);
  assert.match(reply.text, /"event": "lost_contact"/);
  assert.match(reply.text, /"interruptedRequests"/);
  assert.ok(!reply.text.includes("sk-secret-key-123456"));
  assert.ok(!reply.text.includes("Lichtfeld"));
});

test("the bar names the thinking level, and a rejected level gets a notice", async () => {
  local.store.aiProofreaderSettings = { ...local.store.aiProofreaderSettings, model: "glm-5.3" };
  const bodies = [];
  fetchHandler = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return modelAnswer();
  };
  const resultsBefore = composeMessages("SHOW_RESULTS").length;
  await sendFromCompose({ type: "RETRY_PROOFREAD", scope: "auto" });
  await waitFor(() => composeMessages("SHOW_RESULTS").length > resultsBefore, "the results");
  assert.equal(bodies.at(-1).reasoning_effort, "low");
  assert.equal(composeMessages("SHOW_LOADING").at(-1).thinking, "Low");
  const results = composeMessages("SHOW_RESULTS").at(-1);
  assert.equal(results.thinking, "Low");
  assert.equal(results.thinkingNotice, "");

  // An unknown model with a level its server rejects.
  local.store.aiProofreaderSettings = {
    ...local.store.aiProofreaderSettings,
    model: "other-model",
    thinkingLevel: "high",
  };
  fetchHandler = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return JSON.parse(init.body).reasoning_effort
      ? new Response(JSON.stringify({ error: { message: "Unexpected reasoning effort high" } }), { status: 400 })
      : modelAnswer();
  };
  const countBefore = composeMessages("SHOW_RESULTS").length;
  await sendFromCompose({ type: "RETRY_PROOFREAD", scope: "auto" });
  await waitFor(() => composeMessages("SHOW_RESULTS").length > countBefore, "the results");
  const rejected = composeMessages("SHOW_RESULTS").at(-1);
  assert.equal(rejected.thinking, "");
  assert.match(rejected.thinkingNotice, /does not accept the thinking level "High"/);
});

test("no own text but quoted text: the bar offers to proofread the quote", async () => {
  extractReply = () => ({
    text: "", isSelectionOnly: false, wordCount: 0, charCount: 0,
    skipped: { quotes: true, signature: false, forwarded: false },
    skippedWords: { quotes: 12, signature: 0, forwarded: 0 }, includedQuoted: false,
  });
  const confirmsBefore = composeMessages("SHOW_CONFIRM").length;
  try {
    await listeners.toolbar({ id: TAB });
    const offer = composeMessages("SHOW_QUOTED_ONLY").at(-1);
    assert.ok(offer, "offer shown instead of 'Nothing to proofread yet.'");
    assert.equal(offer.skippedWords.quotes, 12);
    assert.equal(composeMessages("SHOW_CONFIRM").length, confirmsBefore, "nothing to confirm yet");
  } finally {
    extractReply = null;
  }
});

test("Include extracts again with the quotes and asks once more with the larger count", async () => {
  extractReply = (msg) => (msg.includeQuoted
    ? {
      text: `${EMAIL_BODY}\nQuoted question here?`, isSelectionOnly: false, wordCount: 11, charCount: 80,
      skipped: { quotes: false, signature: false, forwarded: false },
      skippedWords: { quotes: 0, signature: 0, forwarded: 0 }, includedQuoted: true,
    }
    : {
      text: EMAIL_BODY, isSelectionOnly: false, wordCount: 8, charCount: EMAIL_BODY.length,
      skipped: { quotes: true, signature: false, forwarded: false },
      skippedWords: { quotes: 3, signature: 0, forwarded: 0 }, includedQuoted: false,
    });
  try {
    await listeners.toolbar({ id: TAB });
    const first = composeMessages("SHOW_CONFIRM").at(-1);
    assert.equal(first.wordCount, 8);
    assert.deepEqual(first.skippedWords, { quotes: 3, signature: 0, forwarded: 0 });

    const reply = await sendFromCompose({ type: "INCLUDE_QUOTED", scope: "auto", fromLoading: false });
    assert.deepEqual(reply, { ok: true, accepted: true });
    await waitFor(() => composeMessages("SHOW_CONFIRM").at(-1) !== first, "the new confirm bar");
    const second = composeMessages("SHOW_CONFIRM").at(-1);
    assert.equal(second.wordCount, 11);
    assert.equal(second.includedQuoted, true);
    assert.equal(composeMessages("EXTRACT_CONTENT").at(-1).includeQuoted, true);
  } finally {
    extractReply = null;
    await sendFromCompose({ type: "CANCEL_REQUEST" });
  }
});

test("finished requests and feedback land in the statistics, without email text", async () => {
  fetchHandler = async () => modelAnswer();
  await listeners.toolbar({ id: TAB });
  const confirm = composeMessages("SHOW_CONFIRM").at(-1);
  const before = composeMessages("SHOW_RESULTS").length;
  await sendFromCompose({ type: "CONFIRM_PROOFREAD", token: confirm.token });
  await waitFor(() => composeMessages("SHOW_RESULTS").length > before, "the results");
  const results = composeMessages("SHOW_RESULTS").at(-1);
  assert.equal(typeof results.statsKey, "string");

  await sendFromCompose({ type: "STATS_FEEDBACK", statsKey: results.statsKey, accepted: 1, ignored: 0 });
  const entry = local.store.aiProofreaderStats[results.statsKey];
  assert.ok(entry.requests >= 1);
  assert.ok(entry.ok >= 1);
  assert.equal(entry.suggestions.grammar >= 1, true);
  assert.equal(entry.accepted, 1);
  assert.equal(entry.host, "llm.example.org");
  const raw = JSON.stringify(local.store.aiProofreaderStats);
  assert.ok(!raw.includes("Lichtfeld"), "no email text");
  assert.ok(!raw.includes("sk-secret"), "no API key");
});

test("confirm, results and error bars receive barConfig, and UPDATE_BAR_CONFIG switches model and effort live", async () => {
  local.store.aiProofreaderSettings = {
    ...local.store.aiProofreaderSettings,
    model: "qwen3.8-27b",
    thinkingLevel: "xhigh",
  };
  await listeners.toolbar({ id: TAB });
  const confirm = composeMessages("SHOW_CONFIRM").at(-1);
  assert.ok(confirm.barConfig, "confirm bar receives model/effort config");
  assert.equal(confirm.barConfig.model, "qwen3.8-27b");
  assert.equal(confirm.barConfig.thinkingLevel, "xhigh");
  assert.ok(confirm.barConfig.thinkingOptions.some((o) => o.value === "xhigh"));

  // Switch model to glm-5.3 (which lacks xhigh) -> falls back to recommended (low)
  const switchedModel = await sendFromCompose({
    type: "UPDATE_BAR_CONFIG",
    model: "glm-5.3",
    charCount: confirm.charCount,
  });
  assert.equal(switchedModel.ok, true);
  assert.equal(switchedModel.model, "glm-5.3");
  assert.equal(switchedModel.thinkingLevel, "recommended");
  assert.equal(switchedModel.thinking, "Low");
  assert.equal(local.store.aiProofreaderSettings.model, "glm-5.3");
  assert.equal(local.store.aiProofreaderSettings.thinkingLevel, "recommended");

  // Raise reasoning effort to high before clicking Proofread
  const switchedEffort = await sendFromCompose({
    type: "UPDATE_BAR_CONFIG",
    model: "glm-5.3",
    thinkingLevel: "high",
    charCount: confirm.charCount,
  });
  assert.equal(switchedEffort.ok, true);
  assert.equal(switchedEffort.thinkingLevel, "high");
  assert.equal(switchedEffort.thinking, "High");

  // Confirm now runs with the newly chosen model and effort
  const sentBodies = [];
  fetchHandler = async (_url, init) => {
    sentBodies.push(JSON.parse(init.body));
    return modelAnswer();
  };
  const resultsBefore = composeMessages("SHOW_RESULTS").length;
  await sendFromCompose({ type: "CONFIRM_PROOFREAD", token: confirm.token });
  await waitFor(() => composeMessages("SHOW_RESULTS").length > resultsBefore, "results with switched model");
  assert.equal(sentBodies.at(-1).model, "glm-5.3");
  assert.equal(sentBodies.at(-1).reasoning_effort, "high");
  const results = composeMessages("SHOW_RESULTS").at(-1);
  assert.equal(results.barConfig.model, "glm-5.3");
  assert.equal(results.barConfig.thinkingLevel, "high");
  assert.ok(Number.isFinite(results.durationMs) && results.durationMs >= 0, "results carry the request duration");
});

test("REFRESH_BAR_MODELS fetches /models, caches them per endpoint, and returns the sorted list", async () => {
  fetchHandler = async (url) => {
    assert.match(String(url), /\/models$/);
    return new Response(JSON.stringify({
      data: [{ id: "gemma-4-31b-it" }, { id: "deepseek-v4.1-flash-1017" }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const resp = await sendFromCompose({ type: "REFRESH_BAR_MODELS" });
  assert.equal(resp.ok, true);
  assert.equal(resp.fetchedCount, 2);
  assert.ok(resp.availableModels.includes("deepseek-v4.1-flash-1017"));
  assert.ok(resp.availableModels.includes("gemma-4-31b-it"));
  assert.ok(resp.availableModels.includes("glm-5.3"), "current model stays included");
  assert.ok(local.store.aiProofreaderCachedModels["https://llm.example.org/v1"], "cached in storage.local");
});

test("switching models in a bar restores each model's own thinking level", async () => {
  local.store.aiProofreaderSettings = {
    ...local.store.aiProofreaderSettings,
    model: "qwen3.8-27b",
    thinkingLevel: "off",
    thinkingLevelByModel: {},
  };
  // glm-5.3 has no "off" and was never used: Recommended
  let reply = await sendFromCompose({ type: "UPDATE_BAR_CONFIG", model: "glm-5.3" });
  assert.equal(reply.thinkingLevel, "recommended");
  reply = await sendFromCompose({ type: "UPDATE_BAR_CONFIG", model: "glm-5.3", thinkingLevel: "high" });
  assert.equal(reply.thinkingLevel, "high");

  // Back to Qwen: its "off" is still there; and back to GLM: its "high"
  reply = await sendFromCompose({ type: "UPDATE_BAR_CONFIG", model: "qwen3.8-27b" });
  assert.equal(reply.thinkingLevel, "off");
  assert.equal(local.store.aiProofreaderSettings.thinkingLevel, "off");
  reply = await sendFromCompose({ type: "UPDATE_BAR_CONFIG", model: "glm-5.3" });
  assert.equal(reply.thinkingLevel, "high");

  // A model without a thinking mode does not wipe the others' levels
  await sendFromCompose({ type: "UPDATE_BAR_CONFIG", model: "qwen3-30b-a3b-instruct-2507" });
  reply = await sendFromCompose({ type: "UPDATE_BAR_CONFIG", model: "qwen3.8-27b" });
  assert.equal(reply.thinkingLevel, "off");
});

test("GET_BAR_CONFIG reports the saved model and effort without changing them", async () => {
  local.store.aiProofreaderSettings = {
    ...local.store.aiProofreaderSettings,
    model: "glm-5.3",
    thinkingLevel: "high",
  };
  const before = JSON.stringify(local.store.aiProofreaderSettings);
  const reply = await sendFromCompose({ type: "GET_BAR_CONFIG", charCount: 0 });
  assert.equal(reply.ok, true);
  assert.equal(reply.model, "glm-5.3");
  assert.equal(reply.thinkingLevel, "high");
  assert.equal(reply.thinking, "High");
  assert.ok(reply.thinkingOptions.some((o) => o.value === "high"));
  assert.equal(JSON.stringify(local.store.aiProofreaderSettings), before);
});
