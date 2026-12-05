import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeBaseUrl,
  buildRequestHeaders,
  buildChatCompletionBody,
  detectRetryableParameterCause,
  extractMessageContent,
  extractJsonFromContent,
  normalizeIssues,
  fetchModels,
  testConnection,
  proofreadWithLlm,
} from "../extension/lib/llm.js";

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

test("normalizeBaseUrl strips trailing slashes and full endpoint suffixes", () => {
  assert.equal(normalizeBaseUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("http://localhost:11434/v1/chat/completions"), "http://localhost:11434/v1");
  assert.equal(normalizeBaseUrl("https://example.com/v1/models/"), "https://example.com/v1");
});

test("buildRequestHeaders omits Authorization when apiKey is empty and merges extra headers", () => {
  const localHeaders = buildRequestHeaders({
    apiKey: "",
    extraHeadersJson: '{"X-Custom":"abc"}',
  });
  assert.equal(localHeaders.Authorization, undefined);
  assert.equal(localHeaders["X-Custom"], "abc");

  const cloudHeaders = buildRequestHeaders({
    apiKey: "sk-test",
    extraHeadersJson: "{}",
  });
  assert.equal(cloudHeaders.Authorization, "Bearer sk-test");
});

test("buildChatCompletionBody omits temperature when null and never injects max_tokens", () => {
  const body = buildChatCompletionBody({
    model: "gpt-5",
    messages: [{ role: "user", content: "hi" }],
    temperature: null,
    stream: false,
  });
  assert.equal(body.model, "gpt-5");
  assert.equal("temperature" in body, false);
  assert.equal("max_tokens" in body, false);
  assert.equal("stream" in body, false);

  const withTemp = buildChatCompletionBody({
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "hi" }],
    temperature: 0.2,
    stream: true,
    useStreamOptions: true,
    useJsonResponseFormat: true,
  });
  assert.equal(withTemp.temperature, 0.2);
  assert.equal(withTemp.stream, true);
  assert.deepEqual(withTemp.stream_options, { include_usage: true });
  assert.deepEqual(withTemp.response_format, { type: "json_object" });
});

test("detectRetryableParameterCause matches only explicitly named active options", () => {
  const allOn = {
    useJsonResponseFormat: true,
    useStreamOptions: true,
    stream: true,
    includeTemperature: true,
  };
  assert.equal(detectRetryableParameterCause("Unsupported parameter: response_format", allOn), "response_format");
  assert.equal(detectRetryableParameterCause("json_object is not supported", allOn), "response_format");
  assert.equal(detectRetryableParameterCause("Unknown field stream_options", allOn), "stream_options");
  assert.equal(detectRetryableParameterCause("Streaming is not enabled for this model", allOn), "stream");
  assert.equal(detectRetryableParameterCause("Unsupported value: 'temperature' does not support 0.1", allOn), "temperature");
  assert.equal(detectRetryableParameterCause("maximum context length exceeded", allOn), null);
  assert.equal(detectRetryableParameterCause("The model `nope` does not exist", allOn), null);
});

test("extractJsonFromContent handles raw JSON, markdown fences, <think> tags, and extra prose", () => {
  assert.deepEqual(extractJsonFromContent('{"bodyIssues":[]}'), { bodyIssues: [] });
  assert.deepEqual(
    extractJsonFromContent('Here you go:\n```json\n{"subjectIssues":[],"bodyIssues":[]}\n```'),
    { subjectIssues: [], bodyIssues: [] },
  );
  assert.deepEqual(
    extractJsonFromContent('<think>Thinking about {not json}...</think>\n{"subjectIssues":[],"bodyIssues":[{"original":"a","replacement":"b"}]}'),
    { subjectIssues: [], bodyIssues: [{ original: "a", replacement: "b" }] },
  );
  assert.deepEqual(
    extractJsonFromContent('Result: {"subjectIssues":[],"bodyIssues":[{"original":"a","replacement":"b"}]} done'),
    { subjectIssues: [], bodyIssues: [{ original: "a", replacement: "b" }] },
  );
});

test("extractMessageContent and testConnection handle reasoning models without max_tokens or hardcoded temperature", async () => {
  const reasoningResponse = {
    model: "deepseek-r1",
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          reasoning_content: "Let me reply OK...",
        },
        finish_reason: "length",
      },
    ],
  };

  const strict = extractMessageContent(reasoningResponse, { allowReasoningFallback: false });
  assert.equal(strict.ok, false);
  assert.match(strict.diagnostic, /reasoning_content/i);

  const permissive = extractMessageContent(reasoningResponse, { allowReasoningFallback: true });
  assert.equal(permissive.ok, true);
  assert.equal(permissive.usedReasoningFallback, true);

  let sentBody = null;
  const conn = await testConnection(
    {
      apiBaseUrl: "https://api.openai.com/v1",
      apiKey: "key",
      model: "gpt-5",
      temperature: null,
      extraHeadersJson: "{}",
    },
    {
      fetchImpl: async (_url, options) => {
        sentBody = JSON.parse(options.body);
        return {
          ok: true,
          status: 200,
          json: async () => reasoningResponse,
        };
      },
    },
  );
  assert.equal(conn.ok, true);
  assert.equal(conn.model, "deepseek-r1");
  assert.equal("max_tokens" in sentBody, false);
  assert.equal("temperature" in sentBody, false);
});

test("normalizeIssues filters no-ops, ignored terms, and disallowed style category", () => {
  const raw = [
    { original: "helo", replacement: "hello", category: "spelling", reason: "Typo." },
    { original: "same", replacement: "same", category: "grammar", reason: "No-op" },
    { original: "AcronymX", replacement: "Acronym X", category: "spelling", reason: "Unknown word" },
    { original: "very good", replacement: "excellent", category: "style", reason: "Stronger word" },
  ];

  const strict = normalizeIssues(raw, { includeStyle: false, ignoreList: ["acronymx"] });
  assert.equal(strict.length, 1);
  assert.equal(strict[0].original, "helo");
  assert.equal(strict[0].category, "spelling");

  const withStyle = normalizeIssues(raw, { includeStyle: true, ignoreList: ["acronymx"] });
  assert.equal(withStyle.length, 2);
  assert.equal(withStyle[1].category, "style");
});

test("proofreadWithLlm retries without response_format on HTTP 400", async () => {
  let calls = 0;
  const payloads = [];
  const fakeFetch = async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    payloads.push(body);
    if (calls === 1) {
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        text: async () => JSON.stringify({ error: { message: "response_format not supported" } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: "local-llama",
        choices: [
          {
            message: {
              content: '```json\n{"subjectIssues":[],"bodyIssues":[{"original":"recieve","replacement":"receive","category":"spelling","reason":"Spelling mistake."}]}\n```',
            },
          },
        ],
      }),
    };
  };

  const result = await proofreadWithLlm({
    settings: {
      apiBaseUrl: "http://localhost:11434/v1",
      apiKey: "",
      model: "llama3.2",
      timeoutSeconds: 10,
      temperature: 0.1,
      extraHeadersJson: "{}",
      includeStyleSuggestions: false,
      personalIgnoreList: [],
    },
    subject: "",
    body: "I hope you recieve this.",
    fetchImpl: fakeFetch,
  });

  assert.equal(calls, 2);
  assert.deepEqual(payloads[0].response_format, { type: "json_object" });
  assert.equal(payloads[1].response_format, undefined);
  assert.equal(result.bodyIssues.length, 1);
  assert.equal(result.bodyIssues[0].replacement, "receive");
});

test("proofreadWithLlm retries without temperature on temperature 400 and remembers model in storage", async () => {
  const storage = createMemoryStorage();
  const payloads = [];
  const fakeFetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    payloads.push(body);
    if ("temperature" in body) {
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        text: async () => JSON.stringify({
          error: { message: "Unsupported value: 'temperature' does not support 0.1 with this model." },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: "gpt-5",
        choices: [{ message: { content: '{"subjectIssues":[],"bodyIssues":[]}' } }],
      }),
    };
  };

  const settings = {
    apiBaseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
    model: "gpt-5",
    timeoutSeconds: 10,
    temperature: 0.1,
    extraHeadersJson: "{}",
    includeStyleSuggestions: false,
    personalIgnoreList: [],
  };

  // First call: attempt 1 includes temperature -> 400 -> attempt 2 omits temperature -> succeeds
  await proofreadWithLlm({ settings, body: "Hello world.", fetchImpl: fakeFetch, storageArea: storage });
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].temperature, 0.1);
  assert.equal("temperature" in payloads[1], false);

  // Second call: remembers model rejects temperature, omits it on first attempt (only 1 request)
  await proofreadWithLlm({ settings, body: "Hello again.", fetchImpl: fakeFetch, storageArea: storage });
  assert.equal(payloads.length, 3);
  assert.equal("temperature" in payloads[2], false);
});

test("proofreadWithLlm fails immediately on unrelated HTTP 400 without retrying", async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls++;
    return {
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: async () => JSON.stringify({
        error: { message: "This model's maximum context length is 8192 tokens." },
      }),
    };
  };

  await assert.rejects(
    () =>
      proofreadWithLlm({
        settings: {
          apiBaseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test",
          model: "gpt-4o-mini",
          timeoutSeconds: 10,
          temperature: null,
          extraHeadersJson: "{}",
          includeStyleSuggestions: false,
          personalIgnoreList: [],
        },
        body: "Hello world.",
        fetchImpl: fakeFetch,
      }),
    /maximum context length/i,
  );
  assert.equal(calls, 1);
});

test("proofreadWithLlm shows the last error when a retry fails for a new reason", async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls++;
    if (calls === 1) {
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        text: async () => JSON.stringify({ error: { message: "response_format is unsupported" } }),
      };
    }
    return {
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: async () => JSON.stringify({ error: { message: "unknown model foo-bar" } }),
    };
  };

  await assert.rejects(
    () =>
      proofreadWithLlm({
        settings: {
          apiBaseUrl: "http://localhost:11434/v1",
          apiKey: "",
          model: "foo-bar",
          timeoutSeconds: 10,
          temperature: null,
          extraHeadersJson: "{}",
        },
        body: "Hello world.",
        fetchImpl: fakeFetch,
      }),
    /unknown model foo-bar/i,
  );
  assert.equal(calls, 2);
});

test("proofreadWithLlm streams SSE chunks and reports live token count and tokens/sec", async () => {
  const sseChunks = [
    'data: {"model":"qwen3-32b","choices":[{"delta":{"reasoning_content":"Checking"}}]}\n\n',
    'data: {"model":"qwen3-32b","choices":[{"delta":{"reasoning_content":" text"}}]}\n\n',
    'data: {"model":"qwen3-32b","choices":[{"delta":{"content":"{\\"subjectIssues\\":[],"}}]}\n\n',
    'data: {"model":"qwen3-32b","choices":[{"delta":{"content":"\\"bodyIssues\\":[{\\"original\\":\\"helo\\",\\"replacement\\":\\"hello\\",\\"category\\":\\"spelling\\",\\"reason\\":\\"Typo.\\"}]}"}}]}\n\n',
    'data: {"model":"qwen3-32b","choices":[],"usage":{"completion_tokens":18}}\n\n',
    "data: [DONE]\n\n",
  ];

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of sseChunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

  const progressUpdates = [];
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: stream,
  });

  const result = await proofreadWithLlm({
    settings: {
      apiBaseUrl: "https://saia.gwdg.de/v1",
      apiKey: "key",
      model: "qwen3-32b",
      timeoutSeconds: 10,
      temperature: null,
      extraHeadersJson: "{}",
      includeStyleSuggestions: false,
      personalIgnoreList: [],
    },
    subject: "",
    body: "helo world",
    fetchImpl: fakeFetch,
    onProgress: (stats) => progressUpdates.push(stats),
  });

  assert.equal(result.bodyIssues.length, 1);
  assert.equal(result.bodyIssues[0].replacement, "hello");
  assert.equal(result.stats.tokens, 18);
  assert.equal(result.stats.exactUsage, true);
  assert.ok(result.stats.tokensPerSec > 0);
  assert.ok(progressUpdates.length >= 1);
});

test("fetchModels parses OpenAI data array and sorts alphabetically", async () => {
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }, { id: "claude-3.5" }],
    }),
  });

  const models = await fetchModels(
    { apiBaseUrl: "https://api.openai.com/v1", apiKey: "sk-1", extraHeadersJson: "{}" },
    { fetchImpl: fakeFetch },
  );
  assert.deepEqual(models, ["claude-3.5", "gpt-4o", "gpt-4o-mini"]);
});
