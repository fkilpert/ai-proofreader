import { buildProofreadMessages } from "./prompt.js";
import {
  parseExtraHeaders,
  isModelNoTemperature,
  markModelNoTemperature,
  isReasoningEffortRejected,
  markReasoningEffortRejected,
} from "./storage.js";
import { resolveThinking, THINKING_LEVEL_LABELS } from "./models.js";

/** Fallback when settings carry no timeout. Matches DEFAULT_SETTINGS.timeoutSeconds. */
const FALLBACK_TIMEOUT_SECONDS = 120;

/**
 * A request that gets no response headers within this time is treated as stalled
 * and sent again. Shared servers (GWDG) sometimes never answer a request while
 * answering an identical one in under a second.
 */
export const DEFAULT_STALL_TIMEOUT_MS = 20_000;
/** Attempts per request when the server stalls or fails instantly with a 5xx. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * An error with a machine-readable `kind`, so the UI and the debug log can tell
 * failures apart: `timeout` | `stall` | `rate_limit` | `http` | `network` | `empty` | `parse` | `config`.
 */
export class ProofreadError extends Error {
  /**
   * `settingsHint`: the error is likely fixed in Settings (e.g. a lower thinking level).
   * `phase`: on a timeout, what the model was doing (`thinking` | `writing` | `waiting`).
   */
  constructor(message, { kind = "unknown", status = null, settingsHint = false, phase = null } = {}) {
    super(message);
    this.name = "ProofreadError";
    this.kind = kind;
    this.status = status;
    this.settingsHint = settingsHint;
    this.phase = phase;
  }
}

/**
 * Normalize an OpenAI-compatible API base URL.
 * Strips trailing slashes and accidental /chat/completions or /models suffixes.
 */
export function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  let url = rawUrl.trim();
  if (!url) return "";
  url = url.replace(/\/+$/, "");
  url = url.replace(/\/chat\/completions$/i, "");
  url = url.replace(/\/models$/i, "");
  url = url.replace(/\/+$/, "");
  return url;
}

/**
 * Build HTTP request headers for OpenAI-compatible calls.
 */
export function buildRequestHeaders(settings) {
  const headers = {
    "Content-Type": "application/json",
  };
  if (settings?.apiKey && settings.apiKey.trim()) {
    headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
  }
  const extra = parseExtraHeaders(settings?.extraHeadersJson);
  if (!extra.ok) {
    throw new Error(extra.error);
  }
  return { ...headers, ...extra.headers };
}

/**
 * Unified request body builder used by both `proofreadWithLlm` and `testConnection`
 * so Test Connection always validates the real request shape.
 */
export function buildChatCompletionBody({
  model,
  messages,
  temperature = null,
  reasoningEffort = null,
  stream = false,
  useStreamOptions = false,
  useJsonResponseFormat = false,
}) {
  const payload = {
    model: typeof model === "string" ? model.trim() : "",
    messages,
  };

  if (typeof temperature === "number" && Number.isFinite(temperature)) {
    payload.temperature = temperature;
  }

  // Raw JSON to OpenAI-compatible servers: snake_case.
  if (typeof reasoningEffort === "string" && reasoningEffort) {
    payload.reasoning_effort = reasoningEffort;
  }

  if (stream) {
    payload.stream = true;
    if (useStreamOptions) {
      payload.stream_options = { include_usage: true };
    }
  }

  if (useJsonResponseFormat) {
    payload.response_format = { type: "json_object" };
  }

  return payload;
}

/**
 * Determine which currently-enabled optional parameter an HTTP 400/422 error rejected.
 * Returns `"response_format"`, `"stream_options"`, `"stream"`, `"reasoning_effort"`,
 * `"temperature"`, or `null`.
 * Unrelated errors (e.g. context length, unknown model, auth) return `null` so we fail immediately.
 */
export function detectRetryableParameterCause(
  errorText,
  {
    useJsonResponseFormat = false,
    useStreamOptions = false,
    stream = false,
    includeTemperature = false,
    includeReasoningEffort = false,
  } = {},
) {
  if (typeof errorText !== "string" || !errorText) return null;

  if (useJsonResponseFormat && /\b(?:response_format|json_object)\b/i.test(errorText)) {
    return "response_format";
  }
  if (useStreamOptions && /\b(?:stream_options|include_usage)\b/i.test(errorText)) {
    return "stream_options";
  }
  if (
    stream
    && /\bstream(?:ing)?\b/i.test(errorText)
    && !/\b(?:stream_options|include_usage)\b/i.test(errorText)
  ) {
    return "stream";
  }
  // vLLM: "Unexpected reasoning effort ..."; others name the parameter.
  if (includeReasoningEffort && /\breasoning|\beffort\b/i.test(errorText)) {
    return "reasoning_effort";
  }
  if (includeTemperature && /\btemperature\b/i.test(errorText)) {
    return "temperature";
  }

  return null;
}

/**
 * Extract assistant text from an OpenAI-compatible chat completion response.
 * Supports:
 * - Standard string `choices[0].message.content`
 * - Content-part arrays `[{ type: "text", text: "..." }]`
 * - Legacy `choices[0].text`
 * - Reasoning models (e.g. DeepSeek-R1, Qwen3, QwQ, gpt-oss on vLLM/SAIA) where
 *   `content` can be `null` while `reasoning_content` or `reasoning` is populated.
 */
export function extractMessageContent(data, { allowReasoningFallback = false } = {}) {
  const choice = data?.choices?.[0];
  if (!choice || typeof choice !== "object") {
    const keys = data && typeof data === "object" ? Object.keys(data).join(", ") : typeof data;
    return {
      ok: false,
      text: "",
      usedReasoningFallback: false,
      finishReason: null,
      diagnostic: `missing choices[0] (top-level keys: ${keys || "none"})`,
    };
  }

  const msg = choice.message;
  const finishReason = choice.finish_reason || null;

  if (typeof msg?.content === "string" && msg.content.length > 0) {
    return { ok: true, text: msg.content, usedReasoningFallback: false, finishReason };
  }

  if (Array.isArray(msg?.content)) {
    const joined = msg.content
      .map((part) => (typeof part === "string" ? part : part?.text || part?.content || ""))
      .join("");
    if (joined.length > 0) {
      return { ok: true, text: joined, usedReasoningFallback: false, finishReason };
    }
  }

  if (typeof choice.text === "string" && choice.text.length > 0) {
    return { ok: true, text: choice.text, usedReasoningFallback: false, finishReason };
  }

  const reasoning = typeof msg?.reasoning_content === "string"
    ? msg.reasoning_content
    : (typeof msg?.reasoning === "string" ? msg.reasoning : "");

  if (allowReasoningFallback && (typeof msg?.content === "string" || reasoning.length > 0)) {
    return {
      ok: true,
      text: reasoning || msg?.content || "",
      usedReasoningFallback: reasoning.length > 0 && !msg?.content,
      finishReason,
    };
  }

  const msgKeys = msg && typeof msg === "object" ? Object.keys(msg).join(", ") : typeof msg;
  const reasonHint = reasoning.length > 0
    ? "model returned reasoning_content with empty content (try a non-reasoning model or increase timeout/token budget)"
    : `choices[0].message keys: ${msgKeys || "none"}, finish_reason: ${finishReason || "unknown"}`;

  return {
    ok: false,
    text: "",
    usedReasoningFallback: false,
    finishReason,
    diagnostic: reasonHint,
  };
}

/**
 * Extract and parse a JSON object from an LLM text response,
 * tolerating <think>...</think> blocks, markdown code fences, and surrounding commentary.
 */
export function extractJsonFromContent(rawContent) {
  if (typeof rawContent !== "string" || !rawContent.trim()) {
    throw new Error("The AI model returned an empty response.");
  }

  // Strip reasoning <think>...</think> blocks before parsing JSON
  const cleaned = rawContent
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const trimmed = cleaned || rawContent.trim();

  // 1. Direct parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Markdown code fence ```json ... ``` or ``` ... ```
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }

  // 3. First outermost { ... } block
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(candidate);
    } catch {
      // continue
    }
  }

  throw new Error("Could not parse valid JSON from the AI model response.");
}

/**
 * Normalize and validate an issue list returned by the LLM.
 */
export function normalizeIssues(
  rawIssues,
  { includeStyle = false, ignoreList = [], idPrefix = "issue", onDrop } = {},
) {
  if (!Array.isArray(rawIssues)) return [];

  // Reports why an issue was dropped (for the debug log). Never throws into the caller.
  const drop = (code, item) => {
    if (typeof onDrop !== "function") return;
    try {
      onDrop(code, item);
    } catch {
      // ignore
    }
  };

  const ignoredSet = new Set(
    (Array.isArray(ignoreList) ? ignoreList : [])
      .filter((t) => typeof t === "string" && t.trim())
      .map((t) => t.trim().toLowerCase()),
  );

  const allowedCategories = new Set(includeStyle ? ["spelling", "grammar", "style"] : ["spelling", "grammar"]);
  const result = [];

  for (let i = 0; i < rawIssues.length; i++) {
    const item = rawIssues[i];
    if (!item || typeof item !== "object") {
      drop("not_an_object", item);
      continue;
    }

    const original = typeof item.original === "string" ? item.original : "";
    const replacement = typeof item.replacement === "string" ? item.replacement : "";
    if (!original || !original.trim()) {
      drop("empty_original", item);
      continue;
    }
    if (original === replacement) {
      drop("no_change", item);
      continue;
    }

    if (ignoredSet.has(original.trim().toLowerCase())) {
      drop("ignored_term", item);
      continue;
    }

    let category = typeof item.category === "string" ? item.category.trim().toLowerCase() : "grammar";
    if (category === "punctuation" || category === "syntax") category = "grammar";
    if (category === "typo" || category === "orthography") category = "spelling";
    if (category === "clarity" || category === "tone" || category === "conciseness") category = "style";
    if (!allowedCategories.has(category)) {
      if (category === "style" && !includeStyle) {
        drop("style_disabled", item);
        continue;
      }
      category = "grammar";
    }

    const reason = typeof item.reason === "string" && item.reason.trim()
      ? item.reason.trim()
      : "Suggested correction.";

    result.push({
      id: `${idPrefix}-${result.length + 1}`,
      original,
      replacement,
      category,
      reason,
      contextBefore: typeof item.contextBefore === "string" ? item.contextBefore : "",
      contextAfter: typeof item.contextAfter === "string" ? item.contextAfter : "",
    });
  }

  return result;
}

/**
 * Combine an external AbortSignal with a timeout AbortController.
 */
function createTimeoutController(timeoutSeconds, externalSignal) {
  const controller = new AbortController();
  const timeoutMs = Math.max(1000, (Number(timeoutSeconds) || FALLBACK_TIMEOUT_SECONDS) * 1000);
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || new Error("Request cancelled."));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason || new Error("Request cancelled."));
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

/**
 * Format a clean user-facing HTTP error message.
 */
async function readHttpError(response) {
  let detail = "";
  try {
    const text = await response.text();
    if (text) {
      try {
        const json = JSON.parse(text);
        detail = json?.error?.message || json?.message || json?.detail || text.slice(0, 240);
      } catch {
        detail = text.slice(0, 240);
      }
    }
  } catch {
    // ignore body read error
  }
  const suffix = detail ? `: ${detail}` : "";
  return `HTTP ${response.status} ${response.statusText || ""}${suffix}`.trim();
}

/**
 * `fetch` that sends the request again when the server stalls.
 *
 * An attempt that gets no response headers within `stallTimeoutMs`, or that gets a
 * 5xx within that time, is abandoned and sent again, up to `maxAttempts` in total.
 * Once headers have arrived the response is returned as is, so a model that is
 * streaming is never cut by this (the caller's overall timeout still applies).
 * The outer `signal` (overall timeout / user cancel) aborts every attempt, including
 * reading the body of the returned response.
 *
 * Each attempt is recorded in `trace.attempts` for the debug log.
 */
export async function fetchWithStallRetry(url, init, {
  fetchImpl = globalThis.fetch,
  signal,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  onRetry,
  trace,
} = {}) {
  const attempts = Array.isArray(trace?.attempts) ? trace.attempts : null;
  const seriesStartedAt = Number.isFinite(trace?.startedAt) ? trace.startedAt : Date.now();
  const totalAttempts = Math.max(1, Math.floor(Number(maxAttempts) || 1));

  const notifyRetry = (nextAttempt, reason) => {
    if (typeof onRetry !== "function") return;
    try {
      onRetry({ attempt: nextAttempt, maxAttempts: totalAttempts, reason });
    } catch {
      // ignore callback errors
    }
  };

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    const attemptController = new AbortController();
    const onOuterAbort = () => attemptController.abort(signal.reason);
    if (signal) {
      if (signal.aborted) {
        attemptController.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onOuterAbort, { once: true });
      }
    }

    let stalled = false;
    const stallTimer = setTimeout(() => {
      stalled = true;
      attemptController.abort(new Error("No response headers in time."));
    }, Math.max(1, Number(stallTimeoutMs) || DEFAULT_STALL_TIMEOUT_MS));

    const attemptStartedAt = Date.now();
    const record = { attempt, startMs: attemptStartedAt - seriesStartedAt };
    if (attempts) attempts.push(record);

    let response;
    try {
      response = await fetchImpl(url, { ...init, signal: attemptController.signal });
    } catch (err) {
      clearTimeout(stallTimer);
      if (signal) signal.removeEventListener("abort", onOuterAbort);
      record.ms = Date.now() - attemptStartedAt;
      if (stalled && !signal?.aborted) {
        record.outcome = "stall";
        if (attempt < totalAttempts) {
          notifyRetry(attempt + 1, "stall");
          continue;
        }
        const secs = Math.round((Number(stallTimeoutMs) || DEFAULT_STALL_TIMEOUT_MS) / 1000);
        throw new ProofreadError(
          `No response from the server after ${totalAttempts} attempt${totalAttempts === 1 ? "" : "s"} (${secs} s each).`,
          { kind: "stall" },
        );
      }
      record.outcome = signal?.aborted ? "aborted" : "network_error";
      record.error = err?.message || String(err);
      throw err;
    }

    clearTimeout(stallTimer);
    record.headersMs = Date.now() - attemptStartedAt;
    record.status = response?.status ?? null;

    // A 5xx that arrives quickly is a server hiccup: send again. A slow 5xx
    // (e.g. a gateway timeout after a long wait) is reported instead.
    if (
      response
      && response.status >= 500
      && attempt < totalAttempts
      && record.headersMs < (Number(stallTimeoutMs) || DEFAULT_STALL_TIMEOUT_MS)
    ) {
      record.outcome = "http_5xx";
      try {
        record.error = await readHttpError(response);
      } catch {
        // ignore
      }
      if (signal) signal.removeEventListener("abort", onOuterAbort);
      notifyRetry(attempt + 1, "http_5xx");
      continue;
    }

    record.outcome = response?.ok ? "ok" : "http_error";
    // The outer-abort link stays, so cancelling still stops reading the body.
    return response;
  }

  // Not reachable: the loop either returns or throws.
  throw new ProofreadError("No response from the server.", { kind: "stall" });
}

/**
 * Execute a POST /chat/completions call with cause-specific retries on HTTP 400/422.
 * Each optional parameter cause (`response_format`, `stream_options`, `stream`,
 * `reasoning_effort`, `temperature`) triggers at most one retry; unrelated errors fail
 * immediately without extra calls. Every individual request goes through `fetchWithStallRetry`.
 *
 * Returns `{ response, reasoningEffortSent, reasoningEffortRejected }`: the level that
 * went out with the successful request, and the requested level the server does not
 * accept (rejected now or remembered from before), if any.
 */
async function postChatCompletionWithRetries({
  baseUrl,
  headers,
  model,
  messages,
  temperature,
  reasoningEffort = null,
  stream,
  useStreamOptions,
  useJsonResponseFormat,
  fetchImpl,
  signal,
  storageArea,
  stallTimeoutMs,
  maxAttempts,
  onRetry,
  trace,
}) {
  const normalizedTemp = typeof temperature === "number" && Number.isFinite(temperature)
    ? temperature
    : null;
  const knownNoTemp = normalizedTemp !== null
    ? await isModelNoTemperature(baseUrl, model, storageArea)
    : false;
  const effort = typeof reasoningEffort === "string" && reasoningEffort ? reasoningEffort : null;
  const knownEffortRejected = effort
    ? await isReasoningEffortRejected(baseUrl, model, effort, storageArea)
    : false;

  const flags = {
    stream: Boolean(stream),
    useStreamOptions: Boolean(stream && useStreamOptions),
    useJsonResponseFormat: Boolean(useJsonResponseFormat),
    includeTemperature: normalizedTemp !== null && !knownNoTemp,
    includeReasoningEffort: effort !== null && !knownEffortRejected,
  };

  const attemptedCauses = new Set();

  while (true) {
    const body = buildChatCompletionBody({
      model,
      messages,
      temperature: flags.includeTemperature ? normalizedTemp : null,
      reasoningEffort: flags.includeReasoningEffort ? effort : null,
      stream: flags.stream,
      useStreamOptions: flags.useStreamOptions,
      useJsonResponseFormat: flags.useJsonResponseFormat,
    });

    const response = await fetchWithStallRetry(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }, {
      fetchImpl,
      signal,
      stallTimeoutMs,
      maxAttempts,
      onRetry,
      trace,
    });

    if (response.ok) {
      return {
        response,
        reasoningEffortSent: flags.includeReasoningEffort ? effort : null,
        reasoningEffortRejected: effort !== null && !flags.includeReasoningEffort ? effort : null,
      };
    }

    const errText = await readHttpError(response);
    if (response.status === 429) {
      throw new ProofreadError(`Rate limited by the server (${errText}).`, {
        kind: "rate_limit",
        status: 429,
      });
    }
    if (response.status !== 400 && response.status !== 422) {
      throw new ProofreadError(errText, { kind: "http", status: response.status });
    }

    const cause = detectRetryableParameterCause(errText, flags);
    if (!cause || attemptedCauses.has(cause)) {
      throw new ProofreadError(errText, { kind: "http", status: response.status });
    }

    attemptedCauses.add(cause);
    if (Array.isArray(trace?.paramFallbacks)) trace.paramFallbacks.push(cause);
    if (cause === "response_format") {
      flags.useJsonResponseFormat = false;
    } else if (cause === "stream_options") {
      flags.useStreamOptions = false;
    } else if (cause === "stream") {
      flags.stream = false;
      flags.useStreamOptions = false;
    } else if (cause === "reasoning_effort") {
      flags.includeReasoningEffort = false;
      await markReasoningEffortRejected(baseUrl, model, effort, storageArea);
    } else if (cause === "temperature") {
      flags.includeTemperature = false;
      await markModelNoTemperature(baseUrl, model, storageArea);
    }
  }
}

/**
 * Fetch available model IDs from GET <baseUrl>/models.
 */
export async function fetchModels(settings, { fetchImpl = globalThis.fetch, signal } = {}) {
  const baseUrl = normalizeBaseUrl(settings?.apiBaseUrl);
  if (!baseUrl) {
    throw new Error("API Base URL is required before fetching models.");
  }

  const headers = buildRequestHeaders(settings);
  const timeout = createTimeoutController(Math.min(settings?.timeoutSeconds || 20, 20), signal);

  try {
    const response = await fetchImpl(`${baseUrl}/models`, {
      method: "GET",
      headers,
      signal: timeout.signal,
    });

    if (!response.ok) {
      throw new Error(await readHttpError(response));
    }

    const payload = await response.json();
    let rawModels = [];
    if (Array.isArray(payload?.data)) {
      rawModels = payload.data;
    } else if (Array.isArray(payload?.models)) {
      rawModels = payload.models;
    } else if (Array.isArray(payload)) {
      rawModels = payload;
    }

    const ids = rawModels
      .map((item) => (typeof item === "string" ? item : item?.id || item?.name || ""))
      .filter(Boolean);

    return Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
  } catch (err) {
    if (timeout.didTimeout()) {
      throw new Error("Fetching models timed out. Check your API Base URL and server status.");
    }
    throw err;
  } finally {
    timeout.cleanup();
  }
}

/**
 * Test connectivity & authentication with a minimal chat completion request
 * using the same request builder as proofreading (no hardcoded `temperature` or `max_tokens`).
 */
export async function testConnection(
  settings,
  { fetchImpl = globalThis.fetch, signal, storageArea = globalThis.browser?.storage?.local } = {},
) {
  const baseUrl = normalizeBaseUrl(settings?.apiBaseUrl);
  if (!baseUrl) {
    throw new Error("Please enter an API Base URL.");
  }
  if (!settings?.model || !settings.model.trim()) {
    throw new Error("Please enter or select a Model Name.");
  }

  const headers = buildRequestHeaders(settings);
  const timeout = createTimeoutController(Math.min(settings?.timeoutSeconds || 25, 25), signal);
  const started = Date.now();
  const thinking = resolveThinking(settings.model, settings.thinkingLevel);

  try {
    const { response, reasoningEffortRejected } = await postChatCompletionWithRetries({
      baseUrl,
      headers,
      model: settings.model.trim(),
      messages: [
        { role: "system", content: "Reply with the single word OK." },
        { role: "user", content: "Ping" },
      ],
      temperature: settings.temperature,
      reasoningEffort: thinking.send,
      stream: false,
      useStreamOptions: false,
      useJsonResponseFormat: false,
      fetchImpl,
      signal: timeout.signal,
      storageArea,
    });

    const data = await response.json();
    const extracted = extractMessageContent(data, { allowReasoningFallback: true });
    if (!extracted.ok) {
      throw new Error(`Endpoint responded, but format was unexpected (${extracted.diagnostic}).`);
    }

    return {
      ok: true,
      latencyMs: Date.now() - started,
      model: data?.model || settings.model.trim(),
      reply: extracted.text.trim(),
      usedReasoningFallback: extracted.usedReasoningFallback,
      thinkingRejected: reasoningEffortRejected
        ? THINKING_LEVEL_LABELS[thinking.level] || reasoningEffortRejected
        : null,
    };
  } catch (err) {
    if (timeout.didTimeout()) {
      throw new Error("Connection test timed out.");
    }
    throw err;
  } finally {
    timeout.cleanup();
  }
}

/**
 * Estimate token increment for a streamed delta text chunk.
 * Most OpenAI-compatible servers (vLLM, OpenAI, Ollama, llama.cpp) emit ~1 token per delta,
 * while proxies that batch text emit larger chunks.
 */
function estimateDeltaTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  if (text.length <= 8) return 1;
  return Math.max(1, Math.round(text.length / 4));
}

/**
 * Consume an SSE (`text/event-stream`) chat completion stream, invoking `onProgress`
 * with live token counts and tokens/second.
 */
export async function readSseCompletion(response, { onProgress, startedAt = Date.now() } = {}) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    throw new Error("Streaming response body is unavailable.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");

  let buffer = "";
  let content = "";
  let reasoning = "";
  let modelUsed = "";
  let usage = null;
  let finishReason = null;

  let estimatedTokens = 0;
  let firstTokenAt = null;
  let lastEmitAt = 0;
  let phase = "waiting";

  function computeStats(now = Date.now()) {
    const exactTokens = typeof usage?.completion_tokens === "number" && usage.completion_tokens > 0
      ? usage.completion_tokens
      : null;
    const tokens = exactTokens ?? estimatedTokens;
    const baseTime = firstTokenAt ?? startedAt;
    const elapsedSec = Math.max(0.05, (now - baseTime) / 1000);
    const tokensPerSec = tokens > 0 ? tokens / elapsedSec : 0;
    return {
      tokens,
      tokensPerSec,
      elapsedMs: now - startedAt,
      firstTokenMs: firstTokenAt === null ? null : firstTokenAt - startedAt,
      phase,
      exactUsage: exactTokens !== null,
    };
  }

  function emitProgress(force = false) {
    if (typeof onProgress !== "function") return;
    const now = Date.now();
    if (!force && now - lastEmitAt < 90) return;
    lastEmitAt = now;
    try {
      onProgress(computeStats(now));
    } catch {
      // Ignore callback errors
    }
  }

  function processSseLine(rawLine) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("data:")) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === "[DONE]") return;

    let chunk;
    try {
      chunk = JSON.parse(dataStr);
    } catch {
      return;
    }

    if (chunk?.model && !modelUsed) {
      modelUsed = chunk.model;
    }
    if (chunk?.usage && typeof chunk.usage === "object") {
      usage = chunk.usage;
    }

    const choice = chunk?.choices?.[0];
    if (choice?.finish_reason) {
      finishReason = choice.finish_reason;
    }

    const delta = choice?.delta;
    if (delta && typeof delta === "object") {
      const deltaReasoning = typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : (typeof delta.reasoning === "string" ? delta.reasoning : "");

      let deltaContent = "";
      if (typeof delta.content === "string") {
        deltaContent = delta.content;
      } else if (Array.isArray(delta.content)) {
        deltaContent = delta.content
          .map((part) => (typeof part === "string" ? part : part?.text || part?.content || ""))
          .join("");
      }

      if (deltaReasoning) {
        if (firstTokenAt === null) firstTokenAt = Date.now();
        reasoning += deltaReasoning;
        estimatedTokens += estimateDeltaTokens(deltaReasoning);
        if (!content) phase = "thinking";
        emitProgress(estimatedTokens === 1);
      }

      if (deltaContent) {
        if (firstTokenAt === null) firstTokenAt = Date.now();
        content += deltaContent;
        estimatedTokens += estimateDeltaTokens(deltaContent);
        phase = "writing";
        emitProgress(estimatedTokens === 1);
      }
    } else if (typeof choice?.text === "string" && choice.text) {
      if (firstTokenAt === null) firstTokenAt = Date.now();
      content += choice.text;
      estimatedTokens += estimateDeltaTokens(choice.text);
      phase = "writing";
      emitProgress(estimatedTokens === 1);
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processSseLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split("\n")) {
        processSseLine(line);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const finalStats = computeStats(Date.now());
  emitProgress(true);

  return {
    data: {
      model: modelUsed,
      usage,
      choices: [
        {
          finish_reason: finishReason,
          message: {
            role: "assistant",
            content: content || null,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
          },
        },
      ],
    },
    stats: finalStats,
  };
}

/** Longest model output kept in the debug log's opt-in content section. */
const MAX_CAPTURED_OUTPUT_CHARS = 20_000;

function describeMessageShape(data) {
  const choice = data?.choices?.[0];
  const msg = choice?.message;
  const content = typeof msg?.content === "string" ? msg.content : "";
  const reasoning = typeof msg?.reasoning_content === "string"
    ? msg.reasoning_content
    : (typeof msg?.reasoning === "string" ? msg.reasoning : "");
  return {
    topLevelKeys: data && typeof data === "object" ? Object.keys(data) : [],
    messageKeys: msg && typeof msg === "object" ? Object.keys(msg) : [],
    contentChars: content.length,
    reasoningChars: reasoning.length,
  };
}

/** The timeout message says what the model was doing when time ran out. */
function timeoutError(timeoutSeconds, progress) {
  const base = `Proofreading timed out after ${timeoutSeconds} s.`;
  const tokens = progress?.tokens > 0 ? ` (about ${progress.tokens.toLocaleString("en")} tokens)` : "";
  if (progress?.phase === "thinking") {
    return new ProofreadError(
      `${base} The model was still thinking${tokens} and had not started the answer. A lower thinking level in Settings makes it faster.`,
      { kind: "timeout", phase: "thinking", settingsHint: true },
    );
  }
  if (progress?.phase === "writing") {
    return new ProofreadError(`${base} The model was still writing the answer${tokens}.`, {
      kind: "timeout",
      phase: "writing",
    });
  }
  return new ProofreadError(base, { kind: "timeout", phase: "waiting" });
}

/**
 * Execute an OpenAI-compatible proofreading request with live SSE streaming
 * and cause-specific fallback retries.
 *
 * Optional diagnostics:
 * - `trace`: an object this function fills with attempts, timings, response shape,
 *   parse outcome and issue counts (also when it throws), for the debug log.
 *   It never holds email text unless `captureContent` is true.
 * - `onRetry({ attempt, maxAttempts, reason })`: called before a stalled request is resent.
 */
export async function proofreadWithLlm({
  settings,
  subject = "",
  body = "",
  isSelectionOnly = false,
  uiLanguage = "en",
  fetchImpl = globalThis.fetch,
  signal,
  onProgress,
  onRetry,
  trace,
  captureContent = false,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  storageArea = globalThis.browser?.storage?.local,
}) {
  const startedAt = Date.now();
  const t = trace && typeof trace === "object" ? trace : {};
  t.startedAt = startedAt;
  t.attempts = [];
  t.paramFallbacks = [];

  const baseUrl = normalizeBaseUrl(settings?.apiBaseUrl);
  if (!baseUrl) {
    throw new ProofreadError(
      "AI Proofreader is not configured yet. Open Settings to set your API Base URL and model.",
      { kind: "config" },
    );
  }
  if (!settings?.model || !settings.model.trim()) {
    throw new ProofreadError("No AI model is configured. Open Settings to choose a model.", { kind: "config" });
  }

  const headers = buildRequestHeaders(settings);
  const messages = buildProofreadMessages({
    subject,
    body,
    isSelectionOnly,
    settings,
    uiLanguage,
  });
  t.promptChars = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
  if (captureContent) {
    t.content = { messages };
  }

  const thinking = resolveThinking(settings.model, settings.thinkingLevel);
  t.thinking = {
    setting: thinking.setting,
    level: thinking.level,
    requested: thinking.send,
    sent: null,
    known: thinking.known,
    ...(thinking.fellBack ? { fellBack: true } : {}),
  };

  // The last progress seen, so a timeout can tell "still thinking" from "never answered".
  let lastProgress = null;
  const trackProgress = (stats) => {
    lastProgress = stats;
    if (typeof onProgress === "function") onProgress(stats);
  };

  const timeoutSeconds = Number(settings?.timeoutSeconds) || FALLBACK_TIMEOUT_SECONDS;
  const timeout = createTimeoutController(timeoutSeconds, signal);

  try {
    const posted = await postChatCompletionWithRetries({
      baseUrl,
      headers,
      model: settings.model.trim(),
      messages,
      temperature: settings.temperature,
      reasoningEffort: thinking.send,
      stream: true,
      useStreamOptions: true,
      useJsonResponseFormat: true,
      fetchImpl,
      signal: timeout.signal,
      storageArea,
      stallTimeoutMs,
      maxAttempts,
      onRetry,
      trace: t,
    });
    const { response } = posted;
    t.thinking.sent = posted.reasoningEffortSent;
    if (posted.reasoningEffortRejected) t.thinking.rejected = posted.reasoningEffortRejected;
    t.status = response.status ?? null;

    const contentType = (response.headers?.get?.("content-type") || "").toLowerCase();
    const isSse = contentType.includes("text/event-stream")
      || (!contentType.includes("application/json") && Boolean(response.body?.getReader));
    t.streamed = isSse;

    let data;
    let stats;

    if (isSse) {
      const streamed = await readSseCompletion(response, { onProgress: trackProgress, startedAt });
      data = streamed.data;
      stats = streamed.stats;
    } else {
      data = await response.json();
      const elapsedMs = Math.max(50, Date.now() - startedAt);
      const extractedForCount = extractMessageContent(data, { allowReasoningFallback: true });
      const exactTokens = typeof data?.usage?.completion_tokens === "number" && data.usage.completion_tokens > 0
        ? data.usage.completion_tokens
        : null;
      const tokens = exactTokens ?? estimateDeltaTokens(extractedForCount.text || "");
      stats = {
        tokens,
        tokensPerSec: tokens > 0 ? tokens / (elapsedMs / 1000) : 0,
        elapsedMs,
        firstTokenMs: null,
        phase: "done",
        exactUsage: exactTokens !== null,
      };
      trackProgress(stats);
    }

    t.firstTokenMs = stats?.firstTokenMs ?? null;
    t.responseMs = Date.now() - startedAt;
    t.modelReported = data?.model || null;
    t.usage = data?.usage || null;
    t.finishReason = data?.choices?.[0]?.finish_reason || null;
    t.response = describeMessageShape(data);
    if (captureContent) {
      const msg = data?.choices?.[0]?.message;
      const rawContent = typeof msg?.content === "string" ? msg.content : "";
      const rawReasoning = typeof msg?.reasoning_content === "string"
        ? msg.reasoning_content
        : (typeof msg?.reasoning === "string" ? msg.reasoning : "");
      t.content.rawOutput = rawContent.slice(0, MAX_CAPTURED_OUTPUT_CHARS);
      t.content.rawReasoning = rawReasoning.slice(0, MAX_CAPTURED_OUTPUT_CHARS);
    }

    const ranOutOfTokens = t.finishReason === "length";
    const extracted = extractMessageContent(data, { allowReasoningFallback: false });
    if (!extracted.ok) {
      t.parse = "no_content";
      if (ranOutOfTokens) {
        throw new ProofreadError(
          "The model ran out of tokens while thinking and wrote no answer. A lower thinking level in Settings helps.",
          { kind: "empty", settingsHint: true },
        );
      }
      throw new ProofreadError(`The AI model did not return text content (${extracted.diagnostic}).`, {
        kind: "empty",
      });
    }

    let parsed;
    try {
      parsed = extractJsonFromContent(extracted.text);
    } catch (err) {
      t.parse = "invalid_json";
      if (ranOutOfTokens) {
        throw new ProofreadError(
          "The model ran out of tokens and its answer was cut off. A lower thinking level in Settings helps.",
          { kind: "parse", settingsHint: true },
        );
      }
      throw new ProofreadError(err?.message || "Could not parse the AI model response.", { kind: "parse" });
    }
    t.parse = "ok";

    const includeStyle = Boolean(settings.includeStyleSuggestions);
    const ignoreList = settings.personalIgnoreList || [];
    const dropped = [];
    const onDrop = (scope) => (code, item) => {
      const entry = { scope, code, category: typeof item?.category === "string" ? item.category : null };
      if (captureContent) {
        entry.original = typeof item?.original === "string" ? item.original : null;
        entry.replacement = typeof item?.replacement === "string" ? item.replacement : null;
      }
      dropped.push(entry);
    };

    const checkSubject = !isSelectionOnly && Boolean(subject && subject.trim());
    const subjectIssues = checkSubject
      ? normalizeIssues(parsed?.subjectIssues, {
          includeStyle,
          ignoreList,
          idPrefix: "subj",
          onDrop: onDrop("subject"),
        })
      : [];

    const bodyIssues = normalizeIssues(parsed?.bodyIssues, {
      includeStyle,
      ignoreList,
      idPrefix: "body",
      onDrop: onDrop("body"),
    });

    t.issues = {
      returnedSubject: Array.isArray(parsed?.subjectIssues) ? parsed.subjectIssues.length : 0,
      returnedBody: Array.isArray(parsed?.bodyIssues) ? parsed.bodyIssues.length : 0,
      keptSubject: subjectIssues.length,
      keptBody: bodyIssues.length,
      dropped,
    };

    return {
      subjectIssues,
      bodyIssues,
      modelUsed: data?.model || settings.model.trim(),
      usage: data?.usage || null,
      stats,
      thinking: {
        level: thinking.level,
        sent: posted.reasoningEffortSent,
        rejected: posted.reasoningEffortRejected,
      },
    };
  } catch (err) {
    t.failedAtMs = Date.now() - startedAt;
    if (lastProgress && t.firstTokenMs === undefined) {
      t.partial = {
        phase: lastProgress.phase,
        tokens: lastProgress.tokens,
        firstTokenMs: lastProgress.firstTokenMs,
      };
    }
    if (timeout.didTimeout()) {
      throw timeoutError(timeoutSeconds, lastProgress);
    }
    if (signal?.aborted) {
      const abortErr = new Error("Proofreading cancelled.");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (err instanceof ProofreadError) {
      throw err;
    }
    // fetch() rejects with a TypeError when the host cannot be reached at all.
    if (err instanceof TypeError) {
      let host = baseUrl;
      try {
        host = new URL(baseUrl).host;
      } catch {
        // keep the full base URL
      }
      throw new ProofreadError(`Could not connect to ${host} (${err.message}).`, { kind: "network" });
    }
    throw err;
  } finally {
    timeout.cleanup();
  }
}
