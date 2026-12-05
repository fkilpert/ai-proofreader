import test from "node:test";
import assert from "node:assert/strict";

import {
  proofreadWithLlm,
  fetchWithStallRetry,
  ProofreadError,
} from "../extension/lib/llm.js";

const OK_JSON = '{"subjectIssues":[],"bodyIssues":[{"original":"recieve","replacement":"receive","category":"spelling","reason":"Typo."}]}';

function settings(overrides = {}) {
  return {
    apiBaseUrl: "https://llm.example.org/v1",
    apiKey: "sk-test-secret",
    model: "test-model",
    timeoutSeconds: 10,
    temperature: null,
    extraHeadersJson: "{}",
    includeStyleSuggestions: false,
    personalIgnoreList: [],
    ...overrides,
  };
}

/** A fetch that never answers until its signal aborts, like a stalled server. */
function hangingFetch(_url, { signal }) {
  return new Promise((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
      { once: true },
    );
  });
}

function jsonResponse(content = OK_JSON) {
  return new Response(JSON.stringify({
    model: "test-model",
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function errorResponse(status, message) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** SSE response whose chunks arrive slowly, after the headers. */
function slowSseResponse(content, { delayMs }) {
  const encoder = new TextEncoder();
  const half = Math.floor(content.length / 2);
  const parts = [content.slice(0, half), content.slice(half)];
  const stream = new ReadableStream({
    async start(controller) {
      for (const part of parts) {
        await new Promise((r) => setTimeout(r, delayMs));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`));
      }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("a stalled request is sent again and the retry is reported", async () => {
  let calls = 0;
  const fetchImpl = (url, init) => {
    calls++;
    return calls === 1 ? hangingFetch(url, init) : Promise.resolve(jsonResponse());
  };
  const retries = [];
  const trace = {};

  const result = await proofreadWithLlm({
    settings: settings(),
    body: "I hope you recieve this.",
    fetchImpl,
    stallTimeoutMs: 40,
    onRetry: (info) => retries.push(info),
    trace,
  });

  assert.equal(calls, 2);
  assert.deepEqual(retries, [{ attempt: 2, maxAttempts: 3, reason: "stall" }]);
  assert.deepEqual(trace.attempts.map((a) => a.outcome), ["stall", "ok"]);
  assert.equal(result.bodyIssues.length, 1);
});

test("after the last stalled attempt the error says so, with kind 'stall'", async () => {
  let calls = 0;
  const fetchImpl = (url, init) => {
    calls++;
    return hangingFetch(url, init);
  };

  await assert.rejects(
    proofreadWithLlm({ settings: settings(), body: "Text.", fetchImpl, stallTimeoutMs: 30 }),
    (err) => {
      assert.ok(err instanceof ProofreadError);
      assert.equal(err.kind, "stall");
      assert.match(err.message, /No response from the server after 3 attempts/);
      return true;
    },
  );
  assert.equal(calls, 3);
});

test("an instant 5xx is retried, a 4xx is not", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return calls === 1 ? errorResponse(503, "Service busy") : jsonResponse();
  };
  const trace = {};
  const result = await proofreadWithLlm({ settings: settings(), body: "x", fetchImpl, trace });
  assert.equal(calls, 2);
  assert.equal(trace.attempts[0].outcome, "http_5xx");
  assert.match(trace.attempts[0].error, /503/);
  assert.equal(result.bodyIssues.length, 1);

  let calls404 = 0;
  await assert.rejects(
    proofreadWithLlm({
      settings: settings(),
      body: "x",
      fetchImpl: async () => {
        calls404++;
        return errorResponse(404, "The model does not exist");
      },
    }),
    (err) => err.kind === "http" && err.status === 404,
  );
  assert.equal(calls404, 1);
});

test("HTTP 429 fails at once with kind 'rate_limit'", async () => {
  let calls = 0;
  await assert.rejects(
    proofreadWithLlm({
      settings: settings(),
      body: "x",
      fetchImpl: async () => {
        calls++;
        return errorResponse(429, "Too many requests");
      },
    }),
    (err) => err.kind === "rate_limit" && /Rate limited/.test(err.message),
  );
  assert.equal(calls, 1);
});

test("a response that is streaming is never cut by the stall detector", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    // Headers at once, then the body takes far longer than the stall timeout.
    return slowSseResponse(OK_JSON, { delayMs: 60 });
  };
  const result = await proofreadWithLlm({
    settings: settings(),
    body: "I hope you recieve this.",
    fetchImpl,
    stallTimeoutMs: 20,
  });
  assert.equal(calls, 1);
  assert.equal(result.bodyIssues[0].replacement, "receive");
});

test("the overall timeout covers the whole retry series", async () => {
  let calls = 0;
  const fetchImpl = (url, init) => {
    calls++;
    return hangingFetch(url, init);
  };
  const started = Date.now();
  await assert.rejects(
    proofreadWithLlm({
      settings: settings({ timeoutSeconds: 1 }),
      body: "x",
      fetchImpl,
      stallTimeoutMs: 400,
      maxAttempts: 10,
    }),
    (err) => err.kind === "timeout" && /timed out after 1 s/.test(err.message),
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `stopped after ${elapsed} ms`);
  assert.equal(calls, 3);
});

test("cancelling stops a stalled attempt without retrying", async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetchImpl = (url, init) => {
    calls++;
    return hangingFetch(url, init);
  };
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    proofreadWithLlm({ settings: settings(), body: "x", fetchImpl, signal: controller.signal, stallTimeoutMs: 1000 }),
    (err) => err.name === "AbortError",
  );
  assert.equal(calls, 1);
});

test("an unreachable host gives kind 'network' and names the host", async () => {
  await assert.rejects(
    proofreadWithLlm({
      settings: settings(),
      body: "x",
      fetchImpl: async () => {
        throw new TypeError("NetworkError when attempting to fetch resource.");
      },
    }),
    (err) => err.kind === "network" && /llm\.example\.org/.test(err.message),
  );
});

test("empty content and invalid JSON are told apart", async () => {
  const empty = new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  const trace = {};
  await assert.rejects(
    proofreadWithLlm({ settings: settings(), body: "x", fetchImpl: async () => empty, trace }),
    (err) => err.kind === "empty",
  );
  assert.equal(trace.parse, "no_content");
  assert.deepEqual(trace.response.messageKeys, ["role", "content"]);

  await assert.rejects(
    proofreadWithLlm({ settings: settings(), body: "x", fetchImpl: async () => jsonResponse("not json at all") }),
    (err) => err.kind === "parse",
  );
});

test("the trace counts returned, kept and dropped issues without email text by default", async () => {
  const content = JSON.stringify({
    subjectIssues: [],
    bodyIssues: [
      { original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
      { original: "same", replacement: "same", category: "spelling" },
      { original: "nice", replacement: "pleasant", category: "style" },
    ],
  });
  const trace = {};
  await proofreadWithLlm({
    settings: settings(),
    body: "I hope you recieve this same nice text.",
    fetchImpl: async () => jsonResponse(content),
    trace,
  });
  assert.equal(trace.parse, "ok");
  assert.equal(trace.finishReason, "stop");
  assert.deepEqual(
    { returned: trace.issues.returnedBody, kept: trace.issues.keptBody },
    { returned: 3, kept: 1 },
  );
  assert.deepEqual(trace.issues.dropped.map((d) => d.code), ["no_change", "style_disabled"]);
  assert.equal(trace.content, undefined);
  const serialized = JSON.stringify(trace);
  assert.ok(!serialized.includes("recieve"), "no email text in the trace");
  assert.ok(!serialized.includes("sk-test-secret"), "no API key in the trace");
});

test("with captureContent the trace keeps the prompt and the raw output", async () => {
  const trace = {};
  await proofreadWithLlm({
    settings: settings(),
    body: "I hope you recieve this.",
    fetchImpl: async () => jsonResponse(),
    trace,
    captureContent: true,
  });
  assert.equal(trace.content.messages.length, 2);
  assert.match(trace.content.messages[1].content, /recieve/);
  assert.match(trace.content.rawOutput, /receive/);
});

test("fetchWithStallRetry passes a cancel during body reading through to the attempt", async () => {
  const outer = new AbortController();
  let attemptSignal;
  const response = await fetchWithStallRetry("https://x/", {}, {
    fetchImpl: async (_url, init) => {
      attemptSignal = init.signal;
      return new Response("ok");
    },
    signal: outer.signal,
    stallTimeoutMs: 1000,
  });
  assert.equal(response.status, 200);
  assert.equal(attemptSignal.aborted, false);
  outer.abort();
  assert.equal(attemptSignal.aborted, true);
});

/* ---------------------------------------------------------------------------
 * Thinking level (Phase 2)
 * ------------------------------------------------------------------------- */

function memoryStorage() {
  const store = {};
  return {
    store,
    async get(key) {
      return { [key]: structuredClone(store[key]) };
    },
    async set(obj) {
      Object.assign(store, structuredClone(obj));
    },
  };
}

/** Runs one request and returns the JSON bodies that were posted. */
async function postedBodies(overrides, { respond = async () => jsonResponse(), storageArea = memoryStorage() } = {}) {
  const bodies = [];
  const trace = {};
  const result = await proofreadWithLlm({
    settings: settings(overrides),
    body: "I hope you recieve this.",
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return respond(bodies.length);
    },
    trace,
    storageArea,
  });
  return { bodies, trace, result };
}

test("the request carries reasoning_effort per model class", async () => {
  const cases = [
    ["glm-5.3", "recommended", "low"],
    ["qwen3.8-27b", "recommended", "none"],
    ["qwen3.5-397b-a17b", "recommended", "none"],
    ["deepseek-v4-flash-0731", "recommended", "none"], // thinks unless told not to
    ["gemma-4-31b-it", "recommended", undefined], // does not think without a level
    ["devstral-2-123b-instruct-2512", "high", undefined],
    ["some-unknown-model", "recommended", undefined],
    ["some-unknown-model", "medium", "medium"],
    ["glm-5.3", "model_default", undefined],
  ];
  for (const [model, thinkingLevel, expected] of cases) {
    const { bodies, trace } = await postedBodies({ model, thinkingLevel });
    assert.equal(bodies[0].reasoning_effort, expected, `${model} / ${thinkingLevel}`);
    assert.equal(trace.thinking.sent, expected ?? null);
  }
});

test("a rejected level is dropped once, remembered, and reported", async () => {
  const storageArea = memoryStorage();
  const respond = async (n) => (n === 1
    ? errorResponse(400, "Unexpected reasoning effort 'high'")
    : jsonResponse());
  const first = await postedBodies({ model: "some-unknown-model", thinkingLevel: "high" }, { respond, storageArea });
  assert.equal(first.bodies.length, 2);
  assert.equal(first.bodies[0].reasoning_effort, "high");
  assert.equal(first.bodies[1].reasoning_effort, undefined);
  assert.deepEqual(first.trace.paramFallbacks, ["reasoning_effort"]);
  assert.equal(first.result.thinking.rejected, "high");
  assert.equal(first.trace.thinking.rejected, "high");

  // The next request skips the level at once, and still says it was not used.
  const second = await postedBodies({ model: "some-unknown-model", thinkingLevel: "high" }, { storageArea });
  assert.equal(second.bodies.length, 1);
  assert.equal(second.bodies[0].reasoning_effort, undefined);
  assert.equal(second.result.thinking.rejected, "high");

  // Another level is still tried.
  const third = await postedBodies({ model: "some-unknown-model", thinkingLevel: "low" }, { storageArea });
  assert.equal(third.bodies[0].reasoning_effort, "low");
});

test("a 400 about something else is not taken for a rejected level", async () => {
  await assert.rejects(
    postedBodies(
      { model: "glm-5.3", thinkingLevel: "recommended" },
      { respond: async () => errorResponse(400, "This model's maximum context length is 8192 tokens") },
    ),
    (err) => err.kind === "http" && err.status === 400,
  );
});

/** SSE that sends reasoning tokens and never gets to the answer. */
function thinkingForeverSse(signal) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      for (let i = 0; i < 50 && !signal.aborted; i++) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "hmm " } }] })}\n\n`));
        await new Promise((r) => setTimeout(r, 100));
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("a timeout while the model thinks says so and points to Settings", async () => {
  const trace = {};
  await assert.rejects(
    proofreadWithLlm({
      settings: settings({ model: "glm-5.3", thinkingLevel: "model_default", timeoutSeconds: 1 }),
      body: "x",
      fetchImpl: async (_url, init) => thinkingForeverSse(init.signal),
      trace,
    }),
    (err) => {
      assert.equal(err.kind, "timeout");
      assert.equal(err.phase, "thinking");
      assert.equal(err.settingsHint, true);
      assert.match(err.message, /timed out after 1 s\. The model was still thinking \(about \d+ tokens\)/);
      return true;
    },
  );
  assert.equal(trace.partial.phase, "thinking");
  assert.ok(trace.partial.tokens > 0);
  assert.ok(Number.isFinite(trace.partial.firstTokenMs));
});

test("running out of tokens while thinking is named as such", async () => {
  const response = new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content: "", reasoning_content: "long thoughts" }, finish_reason: "length" }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  await assert.rejects(
    proofreadWithLlm({ settings: settings(), body: "x", fetchImpl: async () => response }),
    (err) => err.kind === "empty" && err.settingsHint && /ran out of tokens while thinking/.test(err.message),
  );
});
