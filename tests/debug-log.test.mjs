import test from "node:test";
import assert from "node:assert/strict";

import {
  appendDebugEntry,
  readDebugLog,
  clearDebugLog,
  buildDebugLogText,
  describeSettings,
  describeError,
  pruneEntries,
  redactUrl,
  sanitizeStack,
  MAX_REQUEST_ENTRIES,
  MAX_OTHER_ENTRIES,
} from "../extension/lib/debug-log.js";
import { ProofreadError } from "../extension/lib/llm.js";

function memoryArea() {
  const store = {};
  return {
    store,
    async get(key) {
      if (key === null) return { ...store };
      return { [key]: store[key] };
    },
    async set(obj) {
      Object.assign(store, structuredClone(obj));
    },
    async remove(key) {
      delete store[key];
    },
  };
}

const SECRET_SETTINGS = {
  providerPreset: "custom",
  apiBaseUrl: "https://user:pw@chat-ai.academiccloud.de/v1?api-key=QUERYSECRET",
  apiKey: "sk-live-0123456789abcdef",
  model: "deepseek-v4.1-flash-1017",
  timeoutSeconds: 120,
  extraHeadersJson: '{"X-Api-Token": "header-secret-value", "X-Title": "AI Proofreader"}',
  customInstructions: "Mention Dr. Example in every answer.",
  personalIgnoreList: ["Brandstätter", "GWDG"],
  debugLogIncludeContent: false,
};

test("the ring buffer keeps the newest 20 requests and 40 other entries in order", () => {
  const entries = [];
  for (let i = 0; i < 30; i++) entries.push({ type: "request", n: i });
  for (let i = 0; i < 50; i++) entries.push({ type: "event", n: i });
  const kept = pruneEntries(entries);
  const requests = kept.filter((e) => e.type === "request");
  const events = kept.filter((e) => e.type === "event");
  assert.equal(requests.length, MAX_REQUEST_ENTRIES);
  assert.equal(events.length, MAX_OTHER_ENTRIES);
  assert.equal(requests[0].n, 10);
  assert.equal(requests.at(-1).n, 29);
  assert.equal(events[0].n, 10);
});

test("entries persist in local storage, content only in session storage", async () => {
  const local = memoryArea();
  const session = memoryArea();
  await appendDebugEntry({ id: "a", type: "request", outcome: "ok" }, { local, session, content: { rawOutput: "Hallo" } });
  await appendDebugEntry({ type: "lifecycle", event: "background_start" }, { local, session });

  const log = await readDebugLog({ local, session });
  assert.deepEqual(log.entries.map((e) => e.type), ["request", "lifecycle"]);
  assert.ok(log.entries[1].id && log.entries[1].at, "entries get an id and a timestamp");
  assert.deepEqual(log.content, { a: { rawOutput: "Hallo" } });
  assert.ok(!JSON.stringify(local.store).includes("Hallo"), "no content in local storage");

  await clearDebugLog({ local, session });
  const cleared = await readDebugLog({ local, session });
  assert.deepEqual(cleared, { entries: [], content: {} });
});

test("content of pruned requests is dropped from session storage", async () => {
  const local = memoryArea();
  const session = memoryArea();
  for (let i = 0; i < MAX_REQUEST_ENTRIES + 2; i++) {
    await appendDebugEntry({ id: `r${i}`, type: "request" }, { local, session, content: { n: i } });
  }
  const log = await readDebugLog({ local, session });
  assert.equal(log.entries.length, MAX_REQUEST_ENTRIES);
  assert.equal(Object.keys(log.content).length, MAX_REQUEST_ENTRIES);
  assert.equal(log.content.r0, undefined);
  assert.deepEqual(log.content.r21, { n: 21 });
});

test("concurrent appends lose no entries", async () => {
  const local = memoryArea();
  const session = memoryArea();
  await Promise.all(Array.from({ length: 10 }, (_, i) => appendDebugEntry({ type: "event", n: i }, { local, session })));
  const log = await readDebugLog({ local, session });
  assert.equal(log.entries.length, 10);
});

test("the settings snapshot holds no key, header values, instructions or ignored terms", () => {
  const described = describeSettings(SECRET_SETTINGS);
  const json = JSON.stringify(described);
  assert.equal(described.apiKey, "(set)");
  assert.equal(described.apiBaseUrl, "https://chat-ai.academiccloud.de/v1");
  assert.deepEqual(described.extraHeaders, ["X-Api-Token: (hidden)", "X-Title: (hidden)"]);
  for (const secret of ["sk-live", "header-secret-value", "QUERYSECRET", "pw@", "Dr. Example", "Brandstätter"]) {
    assert.ok(!json.includes(secret), `snapshot must not contain ${secret}`);
  }
  assert.equal(describeSettings({ apiKey: "" }).apiKey, "(empty)");
});

test("the copied text explains itself and never contains a secret, even one that leaked into an entry", () => {
  const text = buildDebugLogText({
    entries: [{ type: "request", error: { message: "HTTP 401: invalid key sk-live-0123456789abcdef" } }],
    content: { x: { rawOutput: "secret mail" } },
    settings: SECRET_SETTINGS,
    environment: { addonVersion: "0.2.0", application: "Thunderbird 140.5" },
  });
  assert.match(text, /^# AI Proofreader debug log/);
  assert.match(text, /How to read the JSON below/);
  assert.match(text, /Thunderbird 140\.5/);
  assert.ok(!text.includes("sk-live-0123456789abcdef"));
  assert.ok(!text.includes("header-secret-value"));
  assert.match(text, /invalid key \(removed\)/);
  assert.ok(!text.includes("secret mail"), "content only when the option is on");

  const withContent = buildDebugLogText({
    entries: [],
    content: { x: { rawOutput: "secret mail" } },
    settings: { ...SECRET_SETTINGS, debugLogIncludeContent: true },
  });
  assert.ok(withContent.includes("secret mail"));
});

test("only credential-like header values are scrubbed", async () => {
  const { collectSecrets } = await import("../extension/lib/debug-log.js");
  const secrets = collectSecrets({
    apiKey: "",
    extraHeadersJson: JSON.stringify({
      "X-Title": "AI Proofreader",
      "HTTP-Referer": "https://example.com",
      Authorization: "Bearer abc123",
      "X-Custom": "a1B2c3D4e5F6g7H8i9",
    }),
  });
  assert.deepEqual(secrets.sort(), ["a1B2c3D4e5F6g7H8i9", "abc123"]);
});

test("errors and stacks are described without the per-install extension id", () => {
  const err = new ProofreadError("Proofreading timed out after 120 s.", { kind: "timeout" });
  err.stack = "proofreadWithLlm@moz-extension://1b2c3d4e-aaaa-bbbb/lib/llm.js:10:5";
  const described = describeError(err);
  assert.equal(described.kind, "timeout");
  assert.equal(described.stack, "proofreadWithLlm@ext:/lib/llm.js:10:5");

  const abort = new Error("Proofreading cancelled.");
  abort.name = "AbortError";
  assert.equal(describeError(abort).kind, "cancelled");
  assert.equal(describeError(null), null);
  assert.equal(sanitizeStack(undefined), null);
  assert.equal(redactUrl("not a url"), "(invalid URL)");
});
