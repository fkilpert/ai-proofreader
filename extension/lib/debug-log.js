/**
 * Debug log for post-mortem diagnosis.
 *
 * - Metadata entries (requests, background starts, compose-window events) are kept
 *   in `storage.local` as a ring buffer, so they survive a Thunderbird restart.
 * - Email text and raw model output are kept only when the user opts in, and only in
 *   `storage.session`, so they are gone after a restart.
 * - Credentials never enter the log: the API key and extra header values are reduced
 *   to "set / empty", and the final text is scrubbed for them once more.
 */
import { DEBUG_LOG_KEY, DEBUG_CONTENT_KEY } from "./defaults.js";
import { parseExtraHeaders } from "./storage.js";

export const MAX_REQUEST_ENTRIES = 20;
export const MAX_OTHER_ENTRIES = 40;
const MAX_STACK_CHARS = 2000;
const MAX_MESSAGE_CHARS = 1000;

export function createLogId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Keep the newest `MAX_REQUEST_ENTRIES` request entries and the newest
 * `MAX_OTHER_ENTRIES` other entries, in their original order.
 */
export function pruneEntries(entries) {
  if (!Array.isArray(entries)) return [];
  let requestsLeft = MAX_REQUEST_ENTRIES;
  let othersLeft = MAX_OTHER_ENTRIES;
  const kept = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "request") {
      if (requestsLeft <= 0) continue;
      requestsLeft--;
    } else {
      if (othersLeft <= 0) continue;
      othersLeft--;
    }
    kept.push(entry);
  }
  return kept.reverse();
}

/** Origin and path of a URL, without credentials or query string (Azure puts keys there). */
export function redactUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const url = new URL(rawUrl.trim());
    return `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    return "(invalid URL)";
  }
}

/** Replace the per-install extension UUID in stack traces and cap their length. */
export function sanitizeStack(stack) {
  if (typeof stack !== "string") return null;
  return stack
    .replace(/moz-extension:\/\/[^/\s]+\//g, "ext:/")
    .slice(0, MAX_STACK_CHARS);
}

export function describeError(err, kindOverride) {
  if (!err) return null;
  return {
    kind: kindOverride || err.kind || (err.name === "AbortError" ? "cancelled" : "unknown"),
    name: err.name || "Error",
    message: String(err.message || err).slice(0, MAX_MESSAGE_CHARS),
    status: Number.isFinite(err.status) ? err.status : null,
    stack: sanitizeStack(err.stack),
  };
}

/**
 * A settings snapshot without secrets or personal text: the API key, extra header
 * values, custom instructions and the ignore list are reduced to sizes and names.
 */
export function describeSettings(settings) {
  const s = settings && typeof settings === "object" ? settings : {};
  const extra = parseExtraHeaders(s.extraHeadersJson);
  const customInstructions = typeof s.customInstructions === "string" ? s.customInstructions.trim() : "";
  return {
    providerPreset: s.providerPreset ?? null,
    apiBaseUrl: redactUrl(s.apiBaseUrl),
    apiKey: typeof s.apiKey === "string" && s.apiKey.trim() ? "(set)" : "(empty)",
    model: s.model ?? null,
    timeoutSeconds: s.timeoutSeconds ?? null,
    temperature: s.temperature ?? null,
    thinkingLevel: s.thinkingLevel ?? null,
    includeStyleSuggestions: Boolean(s.includeStyleSuggestions),
    emailLanguage: s.emailLanguage ?? null,
    explanationLanguage: s.explanationLanguage ?? null,
    customInstructions: customInstructions ? `(${customInstructions.length} characters)` : "(none)",
    personalIgnoreList: `(${Array.isArray(s.personalIgnoreList) ? s.personalIgnoreList.length : 0} terms)`,
    highlightStyle: s.highlightStyle ?? null,
    confirmExternalApi: Boolean(s.confirmExternalApi),
    warnEncryptedExternal: Boolean(s.warnEncryptedExternal),
    warnUnresolvedOnSend: Boolean(s.warnUnresolvedOnSend),
    autoProofreadBeforeSend: Boolean(s.autoProofreadBeforeSend),
    maxCharWarningThreshold: s.maxCharWarningThreshold ?? null,
    extraHeaders: extra.ok ? Object.keys(extra.headers).map((name) => `${name}: (hidden)`) : "(invalid JSON)",
    debugLogIncludeContent: Boolean(s.debugLogIncludeContent),
    settingsVersion: s.settingsVersion ?? null,
  };
}

const SECRET_HEADER_NAME = /auth|key|token|secret|cookie|session|passw/i;

/** A value shaped like a credential: one long word mixing letters and digits. */
function looksLikeToken(value) {
  return value.length >= 16 && !/\s/.test(value) && /[a-z]/i.test(value) && /\d/.test(value);
}

/**
 * Every secret value that must never appear in the copied log: the API key, and the
 * extra header values that are credentials (by header name or by their shape).
 * Harmless values such as `X-Title: AI Proofreader` are left alone, because
 * removing them would also mangle ordinary text in the log.
 */
export function collectSecrets(settings) {
  const secrets = [];
  const key = typeof settings?.apiKey === "string" ? settings.apiKey.trim() : "";
  if (key) secrets.push(key);
  const extra = parseExtraHeaders(settings?.extraHeadersJson);
  if (extra.ok) {
    for (const [name, raw] of Object.entries(extra.headers)) {
      const value = typeof raw === "string" ? raw.trim().replace(/^Bearer\s+/i, "") : "";
      if (value.length < 4) continue;
      if (SECRET_HEADER_NAME.test(name) || looksLikeToken(value)) secrets.push(value);
    }
  }
  return secrets;
}

export function scrubSecrets(text, secrets) {
  let out = String(text);
  for (const secret of secrets || []) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    out = out.split(secret).join("(removed)");
  }
  return out;
}

// Serializes read-modify-write cycles so concurrent requests never drop entries.
let writeQueue = Promise.resolve();

function enqueue(task) {
  const next = writeQueue.catch(() => {}).then(task);
  writeQueue = next.catch(() => {});
  return next;
}

function resolveAreas({ local, session } = {}) {
  return {
    local: local !== undefined ? local : globalThis.browser?.storage?.local || null,
    session: session !== undefined ? session : globalThis.browser?.storage?.session || null,
  };
}

/**
 * Append one entry. `content` (prompt, raw output) is stored in session storage
 * under the entry's id, and only when given.
 */
export function appendDebugEntry(entry, { content = null, ...areas } = {}) {
  const { local, session } = resolveAreas(areas);
  return enqueue(async () => {
    if (!local || typeof local.get !== "function") return;
    const stamped = {
      id: entry?.id || createLogId(),
      at: entry?.at || new Date().toISOString(),
      ...entry,
    };
    const data = await local.get(DEBUG_LOG_KEY);
    const entries = pruneEntries([...(Array.isArray(data?.[DEBUG_LOG_KEY]) ? data[DEBUG_LOG_KEY] : []), stamped]);
    await local.set({ [DEBUG_LOG_KEY]: entries });

    if (session && typeof session.get === "function") {
      const sessionData = await session.get(DEBUG_CONTENT_KEY);
      const current = sessionData?.[DEBUG_CONTENT_KEY] && typeof sessionData[DEBUG_CONTENT_KEY] === "object"
        ? sessionData[DEBUG_CONTENT_KEY]
        : {};
      const liveIds = new Set(entries.map((e) => e.id));
      const next = {};
      for (const [id, value] of Object.entries(current)) {
        if (liveIds.has(id)) next[id] = value;
      }
      if (content) next[stamped.id] = content;
      if (content || Object.keys(next).length !== Object.keys(current).length) {
        await session.set({ [DEBUG_CONTENT_KEY]: next });
      }
    }
  });
}

export function readDebugLog(areas = {}) {
  const { local, session } = resolveAreas(areas);
  return enqueue(async () => {
    const data = local && typeof local.get === "function" ? await local.get(DEBUG_LOG_KEY) : null;
    const sessionData = session && typeof session.get === "function" ? await session.get(DEBUG_CONTENT_KEY) : null;
    return {
      entries: Array.isArray(data?.[DEBUG_LOG_KEY]) ? data[DEBUG_LOG_KEY] : [],
      content: sessionData?.[DEBUG_CONTENT_KEY] && typeof sessionData[DEBUG_CONTENT_KEY] === "object"
        ? sessionData[DEBUG_CONTENT_KEY]
        : {},
    };
  });
}

export function clearDebugLog(areas = {}) {
  const { local, session } = resolveAreas(areas);
  return enqueue(async () => {
    if (local && typeof local.remove === "function") await local.remove(DEBUG_LOG_KEY);
    if (session && typeof session.remove === "function") await session.remove(DEBUG_CONTENT_KEY);
  });
}

const LOG_HEADER = `# AI Proofreader debug log

Paste this whole text into an AI assistant to diagnose a problem with the AI Proofreader Thunderbird add-on.

About the add-on: AI Proofreader is a Thunderbird MailExtension (Manifest V3). When the user asks for a check, the background script (an event page that Thunderbird may unload when idle) reads the email being composed, sends it to an OpenAI-compatible /chat/completions endpoint with streaming (SSE), parses a JSON list of spelling and grammar issues from the answer, and the compose script highlights them in the editor. A request that gets no response headers within the stall timeout, or an immediate HTTP 5xx, is sent again automatically (up to 3 attempts). The overall timeout covers all attempts.

How to read the JSON below:
- environment: add-on and Thunderbird versions, platform, UI language.
- settings: current settings. The API key and extra header values are never included.
- entries (oldest first; the last 20 requests plus other events):
  - type "lifecycle": the background script started. A start while a request was running means Thunderbird unloaded the background script; "interruptedRequests" then lists the requests that were lost.
  - type "event": a notice from the compose window, e.g. "lost_contact" (the background stopped answering during a request).
  - type "request": one proofreading request.
    - trigger (toolbar, shortcut, menu, send, retry, confirm, include), scope, extraction (characters and words sent, whether quotes, signature or forwarded text were skipped and how many words, whether quoted text was included), confirmation (shown, or consent reused on Retry).
    - outcome: ok | error | cancelled. durationMs from the start of the request.
    - trace.attempts: each HTTP attempt with startMs (from request start), headersMs, status, outcome (ok; stall = no headers in time, resent; http_5xx = quick server error, resent; http_error; network_error; aborted).
    - trace.paramFallbacks: optional request parameters the server rejected; the request was resent without them.
    - trace.thinking: the thinking setting (recommended, model_default or a level), the effective level, the reasoning_effort value requested and the one actually sent (null = none), whether the model is in the add-on's model table, and a value the server rejected.
    - trace.partial: on a failure while the answer streamed, what the model was doing (thinking = reasoning tokens only, writing = answer tokens) and how many tokens had arrived.
    - trace.firstTokenMs, responseMs, finishReason, usage, response (keys of the returned message, characters of content and of reasoning).
    - trace.parse: ok | no_content | invalid_json. trace.issues: issues returned, kept, and dropped with a reason code. matched: issues that could be located in the email text.
    - error.kind: timeout | stall | rate_limit | http | network | empty | parse | config | lost_background | unknown. finishReason "length" means the model ran out of tokens.
- content: only when "Include email text and model output" is turned on; per request id, the prompt messages and the raw model output. It is cleared when Thunderbird restarts.

Privacy: credentials are always removed. Email text appears only in the "content" section.
`;

/**
 * Build the text the user copies: a header that explains the add-on and the log to
 * an LLM, followed by the log as JSON. Secrets are scrubbed from the whole text.
 */
export function buildDebugLogText({ entries = [], content = {}, settings = {}, environment = {} } = {}) {
  const includeContent = Boolean(settings?.debugLogIncludeContent) && content && Object.keys(content).length > 0;
  const body = {
    generatedAt: new Date().toISOString(),
    environment,
    settings: describeSettings(settings),
    entries,
    ...(includeContent ? { content } : {}),
  };
  const text = `${LOG_HEADER}\n\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\`\n`;
  return scrubSecrets(text, collectSecrets(settings));
}
