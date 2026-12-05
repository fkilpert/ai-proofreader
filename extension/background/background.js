import {
  getSettings,
  saveSettings,
  addIgnoredTerm,
  getCachedModels,
  saveCachedModels,
  buildSelectableModelList,
  rememberedThinkingLevel,
} from "../lib/storage.js";
import { proofreadWithLlm, fetchModels, normalizeBaseUrl } from "../lib/llm.js";
import {
  evaluatePreflightGuards,
  canReuseConsent,
  consentFromGuards,
} from "../lib/privacy.js";
import {
  getEstimatedDurationMs,
  recordRequest,
  recordFeedback,
  readStats,
  statsKeyFor,
  migrateTimingStore,
} from "../lib/stats.js";
import {
  resolveThinking,
  describeThinking,
  thinkingOptions,
  sanitizeThinkingLevel,
  THINKING_LEVEL_LABELS,
} from "../lib/models.js";
import {
  BYPASS_SEND_TTL_MS,
  getTabState,
  updateTabState,
  deleteTabState,
  listTabStates,
} from "../lib/tab-state.js";
import {
  computeDraftHash,
  decideBeforeSend,
  decideAfterSendCheck,
} from "../lib/send-flow.js";
import {
  appendDebugEntry,
  readDebugLog,
  buildDebugLogText,
  clearDebugLog,
  createLogId,
  describeError,
} from "../lib/debug-log.js";

const COMPOSE_SCRIPT_ID = "ai-proofreader-compose";
const COMPOSE_JS_FILES = ["compose/compose-utils.js", "compose/compose.js"];
const COMPOSE_CSS_FILES = ["compose/compose.css"];

const MENU_PROOFREAD_EMAIL = "ai-proofreader-email";
const MENU_PROOFREAD_SELECTION = "ai-proofreader-selection";

/** Identifies this run of the background script in the debug log. */
const BACKGROUND_INSTANCE = createLogId();

/**
 * Only non-serializable AbortControllers remain in memory.
 * All durable per-tab state (pending confirmation, consent, bypass TTL, hash, seq)
 * lives in `browser.storage.session` so it survives MV3 event-page unloads.
 *
 * Map<tabId, { seq: number, controller: AbortController }>
 */
const activeRequests = new Map();

function abortActiveRequest(tabId) {
  const entry = activeRequests.get(tabId);
  if (entry) {
    activeRequests.delete(tabId);
    try {
      entry.controller.abort();
    } catch {
      // Ignore abort errors
    }
  }
}

function isRequestCurrent(tabId, seq, controller) {
  const entry = activeRequests.get(tabId);
  return Boolean(
    entry
      && entry.seq === seq
      && entry.controller === controller
      && !controller.signal.aborted,
  );
}

function logDebug(entry, options) {
  return appendDebugEntry({ instance: BACKGROUND_INSTANCE, ...entry }, options).catch((err) => {
    console.warn("[AI Proofreader] Could not write the debug log:", err);
  });
}

/**
 * Run work that must not hold a message channel open. A message reply only says the
 * work was accepted; results and errors reach the compose window as their own
 * messages (SHOW_RESULTS / SHOW_ERROR). Waiting on one long reply was what produced
 * "Could not reach AI Proofreader background script" when a request ran long.
 */
function runDetached(label, task) {
  Promise.resolve()
    .then(task)
    .catch((err) => {
      console.error(`[AI Proofreader] ${label} failed:`, err);
      logDebug({ type: "event", event: "background_task_failed", label, error: describeError(err) });
    });
}

/**
 * Register compose scripts for all future compose windows.
 */
async function registerComposeScripts() {
  try {
    const existing = await browser.scripting.compose.getRegisteredScripts({ ids: [COMPOSE_SCRIPT_ID] });
    if (existing && existing.length > 0) {
      await browser.scripting.compose.unregisterScripts({ ids: [COMPOSE_SCRIPT_ID] });
    }
    await browser.scripting.compose.registerScripts([
      {
        id: COMPOSE_SCRIPT_ID,
        js: COMPOSE_JS_FILES,
        css: COMPOSE_CSS_FILES,
      },
    ]);
  } catch (err) {
    console.error("[AI Proofreader] Failed to register compose scripts:", err);
  }
}

/**
 * Ensure our compose script and CSS are injected in a specific compose tab
 * (important for compose windows that were already open before add-on load).
 */
async function ensureComposeInjected(tabId) {
  try {
    const pong = await browser.tabs.sendMessage(tabId, { type: "PING" });
    if (pong?.ok) return;
  } catch {
    // Not injected yet
  }

  await browser.scripting.insertCSS({
    target: { tabId },
    files: COMPOSE_CSS_FILES,
  });
  await browser.scripting.executeScript({
    target: { tabId },
    files: COMPOSE_JS_FILES,
  });
}

/**
 * Register context menu items scoped strictly to the compose editor body.
 */
async function registerContextMenus() {
  try {
    await browser.menus.removeAll();
    browser.menus.create({
      id: MENU_PROOFREAD_EMAIL,
      title: "Proofread email with AI",
      contexts: ["compose_body"],
    });
    browser.menus.create({
      id: MENU_PROOFREAD_SELECTION,
      title: "Proofread selection with AI",
      contexts: ["compose_body"],
      visible: false,
    });
  } catch (err) {
    console.error("[AI Proofreader] Failed to register context menus:", err);
  }
}

/**
 * Safely send a message to a compose tab.
 */
async function sendToCompose(tabId, message) {
  await ensureComposeInjected(tabId);
  return browser.tabs.sendMessage(tabId, message);
}

/** Suggestions by category, for the statistics. */
function countByCategory(issues) {
  const counts = { spelling: 0, grammar: 0, style: 0 };
  for (const issue of issues || []) {
    if (issue?.category in counts) counts[issue.category] += 1;
  }
  return counts;
}

/** The thinking level a request with these settings sends, and its label for the bar. */
function thinkingFor(settings) {
  const resolved = resolveThinking(settings.model, settings.thinkingLevel);
  return { resolved, label: describeThinking(resolved) };
}

const MODEL_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * Collect selectable model IDs for the current endpoint from cached `/models`
 * responses, previously used models in stats, and the active setting.
 */
async function getModelsForEndpoint(settings) {
  const baseUrl = normalizeBaseUrl(settings?.apiBaseUrl);
  if (!baseUrl) {
    return { models: buildSelectableModelList({ currentModel: settings?.model }), fetchedAt: 0 };
  }
  const [cached, statsMap] = await Promise.all([
    getCachedModels(baseUrl),
    readStats(),
  ]);
  // Statistics are keyed by the URL as entered (see statsKeyFor), which may still end
  // in /chat/completions; match both spellings.
  const prefixes = [
    `${baseUrl.toLowerCase()}::`,
    `${String(settings.apiBaseUrl).trim().replace(/\/+$/, "").toLowerCase()}::`,
  ];
  const statsModels = Object.entries(statsMap || {})
    .filter(([key, entry]) => prefixes.some((p) => key.startsWith(p))
      && typeof entry?.model === "string" && entry.model.trim())
    .map(([, entry]) => entry.model.trim());
  return {
    models: buildSelectableModelList({
      currentModel: settings?.model,
      cachedModels: cached.models,
      statsModels,
    }),
    fetchedAt: cached.fetchedAt,
  };
}

/**
 * Model and reasoning-effort selector data sent to interactive compose bars
 * (confirm, results, error) so the user can switch both without opening Settings.
 */
async function buildBarConfig(settings) {
  if (!settings?.apiBaseUrl) return null;
  const { models, fetchedAt } = await getModelsForEndpoint(settings);
  const opts = thinkingOptions(settings.model);
  const level = opts.some((o) => o.value === settings.thinkingLevel)
    ? settings.thinkingLevel
    : "recommended";
  let host = "";
  try {
    host = new URL(normalizeBaseUrl(settings.apiBaseUrl)).host;
  } catch {
    // A malformed URL fails the request itself with a clear error.
  }
  return {
    host,
    model: settings.model,
    thinkingLevel: level,
    thinkingLabel: thinkingFor(settings).label,
    thinkingOptions: opts,
    availableModels: models,
    modelsStale: !fetchedAt || (Date.now() - fetchedAt > MODEL_CACHE_TTL_MS),
  };
}

/**
 * What a compose bar needs after its model or effort changed (here or elsewhere):
 * the saved choice, its options and, for the confirm bar, a fresh time estimate.
 */
async function barConfigReply(tabId, settings, charCountHint) {
  const tabState = tabId != null ? await getTabState(tabId) : null;
  const pending = tabState?.pendingRequest;
  const charCount = Number.isFinite(charCountHint) && charCountHint > 0
    ? charCountHint
    : ((pending?.body?.length || 0) + (pending?.subject?.length || 0));
  const effectiveTimeout = pending?.timeoutSeconds || settings.timeoutSeconds;
  const estimatedMs = charCount > 0
    ? await estimateRequestMs({ ...settings, timeoutSeconds: effectiveTimeout }, charCount)
    : null;
  const barConfig = await buildBarConfig(settings);
  return {
    ok: true,
    model: settings.model,
    thinkingLevel: barConfig?.thinkingLevel || settings.thinkingLevel,
    thinking: thinkingFor(settings).label,
    thinkingOptions: barConfig?.thinkingOptions || thinkingOptions(settings.model),
    availableModels: barConfig?.availableModels || buildSelectableModelList({ currentModel: settings.model }),
    estimatedMs,
  };
}

/**
 * Expected request duration from past requests to the same model and thinking level,
 * capped at the timeout so it never promises more time than a request may take.
 * `null` without history.
 */
async function estimateRequestMs(settings, chars) {
  const { resolved } = thinkingFor(settings);
  const estimatedMs = await getEstimatedDurationMs(
    settings.apiBaseUrl,
    settings.model,
    resolved.send,
    chars,
  );
  return estimatedMs == null ? null : Math.min(estimatedMs, settings.timeoutSeconds * 1000);
}

/**
 * A note for the results bar when the chosen thinking level was not used: the server
 * rejected it, or it does not exist for the selected model.
 */
function thinkingNotice(settings, thinking) {
  const { resolved } = thinkingFor(settings);
  const chosen = THINKING_LEVEL_LABELS[resolved.setting] || resolved.setting;
  if (thinking?.rejected) {
    return `This model does not accept the thinking level "${THINKING_LEVEL_LABELS[resolved.level] || thinking.rejected}", so it was checked without one. Choose another level in Settings.`;
  }
  if (resolved.fellBack) {
    const used = resolved.level === "model_default" ? "the model's default" : `"${THINKING_LEVEL_LABELS[resolved.level]}"`;
    return `The thinking level "${chosen}" does not exist for this model; ${used} was used. Choose another level in Settings.`;
  }
  return "";
}

/** Whether an error message should offer "Open Settings". */
function errorNeedsSettings(err) {
  if (err?.kind === "config" || err?.settingsHint) return true;
  if (err?.status === 401 || err?.status === 403 || err?.status === 404) return true;
  if (/extra headers/i.test(err?.message || "")) return true;
  return err?.kind === "http" && /\bmodel\b|api key|unauthori[sz]ed/i.test(err?.message || "");
}

/**
 * Execute the actual LLM proofreading request for a tab and render results.
 * Returns { ok, totalMatched, cancelled, error }.
 */
async function executeProofreadCall(tabId, payload) {
  abortActiveRequest(tabId);

  const updated = await updateTabState(tabId, (current) => ({
    pendingRequest: null,
    activeRequestSeq: current.activeRequestSeq + 1,
  }));
  const seq = updated.activeRequestSeq;

  const controller = new AbortController();
  activeRequests.set(tabId, { seq, controller });

  const logId = createLogId();
  const requestStartedAt = Date.now();
  const trace = {};
  let settings = null;
  let effectiveSettings = null;

  const requestChars = (payload.subject || "").length + (payload.body || "").length;
  // The trace without its opt-in content (that goes to session storage separately).
  const traceForLog = () => {
    const { content: _content, startedAt: _startedAt, ...rest } = trace;
    return rest;
  };
  const logBase = () => ({
    id: logId,
    type: "request",
    trigger: payload.trigger || "unknown",
    scope: payload.scope || "auto",
    isSelectionOnly: Boolean(payload.isSelectionOnly),
    isPlainText: Boolean(payload.isPlainText),
    triggeredBySend: Boolean(payload.triggeredBySend),
    host: payload.guards?.host || null,
    model: effectiveSettings?.model || null,
    timeoutSeconds: effectiveSettings?.timeoutSeconds ?? null,
    ...(payload.timeoutSeconds ? { timeoutOverride: true } : {}),
    extraction: {
      bodyChars: (payload.body || "").length,
      subjectChars: (payload.subject || "").length,
      words: payload.wordCount ?? null,
      skipped: payload.skipped || null,
      skippedWords: payload.skippedWords || null,
      includedQuoted: Boolean(payload.includedQuoted),
    },
    confirmation: {
      shown: Boolean(payload.confirmShown),
      consentReused: Boolean(payload.consentReused),
    },
    durationMs: Date.now() - requestStartedAt,
    trace: traceForLog(),
  });
  const logContent = () => (effectiveSettings?.debugLogIncludeContent && trace.content ? trace.content : null);

  try {
    settings = await getSettings();
    effectiveSettings = payload.timeoutSeconds
      ? { ...settings, timeoutSeconds: payload.timeoutSeconds }
      : settings;
    if (!isRequestCurrent(tabId, seq, controller)) {
      return { ok: false, totalMatched: 0, cancelled: true };
    }

    const estimatedMs = await estimateRequestMs(effectiveSettings, requestChars);

    const uiLanguage = typeof browser.i18n?.getUILanguage === "function"
      ? browser.i18n.getUILanguage()
      : "en";

    await updateTabState(tabId, {
      inFlight: {
        seq,
        logId,
        model: effectiveSettings.model,
        startedAt: requestStartedAt,
        // So a request lost with an unloaded background still counts in the statistics.
        baseUrl: effectiveSettings.apiBaseUrl,
        thinking: thinkingFor(effectiveSettings).resolved.send,
      },
    });

    await sendToCompose(tabId, {
      type: "SHOW_LOADING",
      requestSeq: seq,
      model: effectiveSettings.model,
      thinking: thinkingFor(effectiveSettings).label,
      // The same model and effort element as the other bars, locked while it runs
      barConfig: await buildBarConfig(effectiveSettings),
      host: payload.guards.host,
      isSelectionOnly: payload.isSelectionOnly,
      skippedWords: payload.skippedWords || null,
      includedQuoted: Boolean(payload.includedQuoted),
      scope: payload.scope || "auto",
      triggeredBySend: Boolean(payload.triggeredBySend),
      estimatedMs,
      timeoutMs: effectiveSettings.timeoutSeconds * 1000,
      // Lets the compose window tell a restarted background from a finished request.
      instance: BACKGROUND_INSTANCE,
    });

    if (!isRequestCurrent(tabId, seq, controller)) {
      return { ok: false, totalMatched: 0, cancelled: true };
    }

    const result = await proofreadWithLlm({
      settings: effectiveSettings,
      subject: payload.subject,
      body: payload.body,
      isSelectionOnly: payload.isSelectionOnly,
      uiLanguage,
      signal: controller.signal,
      trace,
      captureContent: Boolean(effectiveSettings.debugLogIncludeContent),
      onProgress: (stats) => {
        if (!isRequestCurrent(tabId, seq, controller)) return;
        browser.tabs
          .sendMessage(tabId, {
            type: "PROOFREAD_PROGRESS",
            requestSeq: seq,
            tokens: stats.tokens,
            tokensPerSec: stats.tokensPerSec,
            phase: stats.phase,
            exactUsage: stats.exactUsage,
          })
          .catch(() => {});
      },
      onRetry: ({ attempt, maxAttempts, reason }) => {
        if (!isRequestCurrent(tabId, seq, controller)) return;
        browser.tabs
          .sendMessage(tabId, {
            type: "PROOFREAD_STATUS",
            requestSeq: seq,
            status: "retrying",
            attempt,
            maxAttempts,
            reason,
          })
          .catch(() => {});
      },
    });

    // Statistics; the durations of successful requests also feed the next time estimate.
    const statsKey = statsKeyFor(effectiveSettings.apiBaseUrl, effectiveSettings.model, result.thinking?.sent ?? null);
    // From sending until the answer was read, automatic retries included.
    const durationMs = Date.now() - requestStartedAt;
    await recordRequest({
      baseUrl: effectiveSettings.apiBaseUrl,
      model: effectiveSettings.model,
      thinking: result.thinking?.sent ?? null,
      ok: true,
      ms: durationMs,
      chars: requestChars,
      suggestions: countByCategory([...result.subjectIssues, ...result.bodyIssues]),
    });

    if (!isRequestCurrent(tabId, seq, controller)) {
      logDebug({ ...logBase(), outcome: "cancelled" }, { content: logContent() });
      return { ok: false, totalMatched: 0, cancelled: true };
    }

    const barConfig = await buildBarConfig(effectiveSettings);
    const renderResp = await sendToCompose(tabId, {
      type: "SHOW_RESULTS",
      requestSeq: seq,
      subject: payload.subject,
      subjectIssues: result.subjectIssues,
      bodyIssues: result.bodyIssues,
      model: effectiveSettings.model,
      modelUsed: result.modelUsed,
      thinking: result.thinking?.rejected ? "" : thinkingFor(effectiveSettings).label,
      thinkingNotice: thinkingNotice(effectiveSettings, result.thinking),
      barConfig,
      highlightStyle: effectiveSettings.highlightStyle,
      stats: result.stats || null,
      durationMs,
      isSelectionOnly: payload.isSelectionOnly,
      isPlainText: Boolean(payload.isPlainText),
      skipped: payload.skipped || null,
      skippedWords: payload.skippedWords || null,
      includedQuoted: Boolean(payload.includedQuoted),
      scope: payload.scope || "auto",
      triggeredBySend: Boolean(payload.triggeredBySend),
      // Lets the compose window report accepted and ignored suggestions.
      statsKey,
    });

    const matchedBody = renderResp?.matchedBodyCount || 0;
    const matchedSubject = renderResp?.matchedSubjectCount || 0;
    logDebug({
      ...logBase(),
      outcome: "ok",
      matched: { body: matchedBody, subject: matchedSubject },
    }, { content: logContent() });

    if (!isRequestCurrent(tabId, seq, controller)) {
      return { ok: false, totalMatched: 0, cancelled: true };
    }

    const totalMatched = matchedBody + matchedSubject;
    await updateTabState(tabId, (current) => ({
      unresolvedCount: totalMatched,
      lastCheckedHash: !payload.isSelectionOnly
        ? computeDraftHash(payload.subject, payload.body)
        : current.lastCheckedHash,
    }));

    return { ok: true, totalMatched, cancelled: false };
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted || !isRequestCurrent(tabId, seq, controller)) {
      // Do NOT send CLEAR_ALL here: the Cancel button clears the bar locally,
      // and a superseding request owns the current loading bar.
      logDebug({ ...logBase(), outcome: "cancelled" }, { content: logContent() });
      return { ok: false, totalMatched: 0, cancelled: true };
    }

    const elapsedMs = Date.now() - requestStartedAt;
    logDebug({ ...logBase(), outcome: "error", error: describeError(err) }, { content: logContent() });
    if (effectiveSettings && err?.kind !== "config") {
      await recordRequest({
        baseUrl: effectiveSettings.apiBaseUrl,
        model: effectiveSettings.model,
        thinking: trace.thinking?.sent ?? trace.thinking?.requested ?? null,
        ok: false,
        errorKind: err?.kind || "other",
      });
    }

    const barConfig = effectiveSettings ? await buildBarConfig(effectiveSettings) : null;
    await sendToCompose(tabId, {
      type: "SHOW_ERROR",
      requestSeq: seq,
      message: err?.message || "Unexpected proofreading error.",
      errorKind: err?.kind || "unknown",
      httpStatus: Number.isFinite(err?.status) ? err.status : null,
      model: effectiveSettings?.model || "",
      thinking: effectiveSettings ? thinkingFor(effectiveSettings).label : "",
      barConfig,
      elapsedMs,
      timeoutSeconds: effectiveSettings?.timeoutSeconds ?? null,
      showSettingsButton: errorNeedsSettings(err),
      triggeredBySend: Boolean(payload.triggeredBySend),
      scope: payload.scope || "auto",
    }).catch(() => {});

    return { ok: false, totalMatched: 0, cancelled: false, error: err };
  } finally {
    if (activeRequests.get(tabId)?.controller === controller) {
      activeRequests.delete(tabId);
    }
    updateTabState(tabId, (current) => (
      current.inFlight?.logId === logId ? { inFlight: null } : {}
    )).catch(() => {});
  }
}

/**
 * Orchestrate proofreading for a compose tab (extraction, validation, privacy guards, LLM call).
 * `scope`:
 * - `"auto"` (toolbar button / keyboard shortcut): selection if present, else full email
 * - `"selection"` ("Proofread selection with AI"): selection only
 * - `"full"` ("Proofread email with AI" / auto-proofread before send): always full email + subject
 *
 * `isRetry`: a Retry button. It re-reads the email and skips the confirm bar when the
 * user already confirmed sending this draft to the same host (see `canReuseConsent`).
 * `timeoutSeconds`: a one-off timeout for this request ("Retry with 2× timeout").
 * `includeQuoted`: also send quoted and forwarded text ("Include"), for this request only.
 *
 * Returns { status: "completed" | "awaiting_confirm" | "empty" | "unconfigured" | "cancelled" | "error", totalMatched }.
 */
async function startProofread(tabId, {
  scope = "auto",
  triggeredBySend = false,
  trigger = "unknown",
  isRetry = false,
  timeoutSeconds = null,
  includeQuoted = false,
} = {}) {
  await ensureComposeInjected(tabId);
  const settings = await getSettings();

  if (!settings.apiBaseUrl || !settings.model) {
    await sendToCompose(tabId, {
      type: "SHOW_ERROR",
      message: "Configure your OpenAI-compatible API URL and model in Settings before proofreading.",
      errorKind: "config",
      showSettingsButton: true,
      triggeredBySend: Boolean(triggeredBySend),
      scope,
    });
    return { status: "unconfigured", totalMatched: 0 };
  }

  const composeDetails = await browser.compose.getComposeDetails(tabId);
  const isPlainText = Boolean(composeDetails?.isPlainText);
  const extracted = await sendToCompose(tabId, {
    type: "EXTRACT_CONTENT",
    scope,
    isPlainText,
    includeQuoted: Boolean(includeQuoted),
  });

  const body = extracted?.text || "";
  const isSelectionOnly = Boolean(extracted?.isSelectionOnly);
  const skipped = extracted?.skipped || null;
  const skippedWords = extracted?.skippedWords || null;
  const includedQuoted = Boolean(extracted?.includedQuoted);
  const subject = isSelectionOnly ? "" : (composeDetails?.subject || "");

  // Nothing of your own yet (a reply's subject does not count), but quoted or
  // forwarded text: offer to proofread that instead of "Nothing to proofread".
  const quotedWords = (skippedWords?.quotes || 0) + (skippedWords?.forwarded || 0);
  if (!body.trim() && quotedWords > 0 && !isSelectionOnly && !includedQuoted && !triggeredBySend) {
    await sendToCompose(tabId, { type: "SHOW_QUOTED_ONLY", skippedWords, scope });
    return { status: "empty", totalMatched: 0 };
  }

  if (!body.trim() && !subject.trim()) {
    if (!triggeredBySend) {
      await sendToCompose(tabId, {
        type: "SHOW_INFO",
        message: scope === "selection" ? "No text selected to proofread." : "Nothing to proofread yet.",
      });
    }
    return { status: "empty", totalMatched: 0 };
  }

  const totalCharCount = body.length + subject.length;
  const wordCount = (extracted?.wordCount || 0) + (subject.trim() ? subject.trim().split(/\s+/).length : 0);
  const guards = evaluatePreflightGuards({ settings, composeDetails, totalCharCount });
  const validTimeoutOverride = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
    ? Math.min(300, Math.round(timeoutSeconds))
    : null;

  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payload = {
    token,
    subject,
    body,
    isSelectionOnly,
    scope,
    isPlainText,
    skipped,
    skippedWords,
    includedQuoted,
    guards,
    wordCount,
    trigger,
    timeoutSeconds: validTimeoutOverride,
    triggeredBySend: Boolean(triggeredBySend),
  };

  if (guards.needsUserConfirmation) {
    const tabState = await getTabState(tabId);
    if (isRetry && canReuseConsent(tabState.consent, guards)) {
      payload.consentReused = true;
    } else {
      abortActiveRequest(tabId);
      const updated = await updateTabState(tabId, (current) => ({
        activeRequestSeq: current.activeRequestSeq + 1,
        pendingRequest: payload,
      }));
      const effectiveTimeout = validTimeoutOverride || settings.timeoutSeconds;
      const barConfig = await buildBarConfig(settings);
      await sendToCompose(tabId, {
        type: "SHOW_CONFIRM",
        requestSeq: updated.activeRequestSeq,
        token,
        host: guards.host,
        model: settings.model,
        thinking: thinkingFor(settings).label,
        barConfig,
        wordCount,
        charCount: totalCharCount,
        estimatedMs: await estimateRequestMs({ ...settings, timeoutSeconds: effectiveTimeout }, totalCharCount),
        encryptedWarning: guards.encryptedExternalWarning,
        encryptionTech: guards.encryption.technology,
        lengthWarning: guards.lengthWarningNeeded,
        maxCharWarningThreshold: settings.maxCharWarningThreshold,
        isSelectionOnly,
        skippedWords,
        includedQuoted,
        scope,
        triggeredBySend: Boolean(triggeredBySend),
      });
      return { status: "awaiting_confirm", totalMatched: 0 };
    }
  }

  const res = await executeProofreadCall(tabId, payload);
  return {
    status: res.ok ? "completed" : (res.cancelled ? "cancelled" : "error"),
    totalMatched: res.totalMatched || 0,
  };
}

/**
 * Bypass our onBeforeSend hook briefly and trigger Thunderbird's default send.
 * Clears the bypass flag immediately if compose.sendMessage fails.
 */
async function triggerSendWithBypass(tabId) {
  abortActiveRequest(tabId);
  await updateTabState(tabId, {
    pendingRequest: null,
    bypassSendUntil: Date.now() + BYPASS_SEND_TTL_MS,
  });
  await sendToCompose(tabId, { type: "CLEAR_ALL" }).catch(() => {});

  try {
    await browser.compose.sendMessage(tabId, { mode: "default" });
    return { ok: true };
  } catch (err) {
    await updateTabState(tabId, { bypassSendUntil: 0 }).catch(() => {});
    return { ok: false, error: err?.message || "Failed to send message." };
  }
}

/**
 * Shared post-check handler for send-triggered Confirm and Retry paths.
 */
async function finishSendCheck(tabId, outcome) {
  const decision = decideAfterSendCheck(outcome);
  if (decision.action === "send") {
    return triggerSendWithBypass(tabId);
  }
  return {
    ok: outcome?.status === "completed" || outcome?.status === "awaiting_confirm",
  };
}

/**
 * Thunderbird and add-on versions for the debug log header.
 */
async function getEnvironment() {
  const env = {
    addonVersion: browser.runtime.getManifest?.()?.version || null,
    backgroundInstance: BACKGROUND_INSTANCE,
  };
  try {
    const info = await browser.runtime.getBrowserInfo?.();
    if (info) env.application = `${info.name} ${info.version}`;
  } catch {
    // ignore
  }
  try {
    const platform = await browser.runtime.getPlatformInfo?.();
    if (platform) env.platform = `${platform.os} ${platform.arch}`;
  } catch {
    // ignore
  }
  try {
    env.uiLanguage = browser.i18n?.getUILanguage?.() || null;
  } catch {
    // ignore
  }
  return env;
}

async function buildDebugLogForCopy() {
  const [log, settings, environment] = await Promise.all([readDebugLog(), getSettings(), getEnvironment()]);
  return buildDebugLogText({ ...log, settings, environment });
}

/**
 * Toolbar button click handler.
 */
browser.composeAction.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  await startProofread(tab.id, { scope: "auto", triggeredBySend: false, trigger: "toolbar" });
});

/**
 * Keyboard shortcut handler (`Ctrl+Alt+P` for proofread, `Ctrl+Alt+N` for next suggestion).
 */
browser.commands.onCommand.addListener(async (command) => {
  if (command !== "proofread-email" && command !== "next-suggestion") return;
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    const activeTab = tabs?.[0];
    if (!activeTab?.id || activeTab.type !== "messageCompose") return;

    if (command === "proofread-email") {
      await startProofread(activeTab.id, { scope: "auto", triggeredBySend: false, trigger: "shortcut" });
    } else if (command === "next-suggestion") {
      await sendToCompose(activeTab.id, { type: "NEXT_SUGGESTION" });
    }
  } catch (err) {
    console.error("[AI Proofreader] Command trigger failed:", err);
  }
});

/**
 * Toggle "Proofread selection with AI" visibility based on whether text is selected.
 */
browser.menus.onShown.addListener(async (info) => {
  if (!info?.contexts?.includes("compose_body")) return;
  const hasSelection = Boolean(info.selectionText && info.selectionText.trim().length > 0);
  try {
    await browser.menus.update(MENU_PROOFREAD_SELECTION, { visible: hasSelection });
    await browser.menus.refresh();
  } catch {
    // Ignore if menu wasn't ready
  }
});

/**
 * Context menu click handler.
 */
browser.menus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === MENU_PROOFREAD_SELECTION) {
    await startProofread(tab.id, { scope: "selection", triggeredBySend: false, trigger: "menu" });
  } else if (info.menuItemId === MENU_PROOFREAD_EMAIL) {
    await startProofread(tab.id, { scope: "full", triggeredBySend: false, trigger: "menu" });
  }
});

/**
 * Send-time hook: handles automatic cleanup, optional unresolved-suggestion warning,
 * and opt-in "Proofread automatically before Send".
 */
browser.compose.onBeforeSend.addListener(async (tab, details) => {
  if (!tab?.id) return {};
  const tabId = tab.id;
  const tabState = await getTabState(tabId);
  const settings = await getSettings();
  const isPlainText = Boolean(details?.isPlainText);

  let status = { unresolvedCount: tabState.unresolvedCount || 0, text: "" };
  try {
    status = await sendToCompose(tabId, { type: "GET_STATUS", isPlainText });
  } catch {
    // Compose script wasn't active yet
  }

  const currentHash = computeDraftHash(details?.subject || "", status?.text || "");
  const decision = decideBeforeSend({
    settings,
    tabState,
    unresolvedCount: status?.unresolvedCount || 0,
    currentHash,
  });

  if (decision.action === "allow_bypass") {
    abortActiveRequest(tabId);
    await updateTabState(tabId, { bypassSendUntil: 0, pendingRequest: null });
    await sendToCompose(tabId, { type: "CLEAR_ALL" }).catch(() => {});
    return {};
  }

  if (decision.action === "warn_unresolved") {
    await sendToCompose(tabId, {
      type: "SHOW_SEND_WARNING",
      unresolvedCount: decision.unresolvedCount,
    });
    return { cancel: true };
  }

  if (decision.action === "auto_proofread") {
    const outcome = await startProofread(tabId, { scope: "full", triggeredBySend: true, trigger: "send" });
    const postDecision = decideAfterSendCheck(outcome);
    if (postDecision.action === "send") {
      await sendToCompose(tabId, { type: "CLEAR_ALL" }).catch(() => {});
      return {};
    }
    return { cancel: true };
  }

  // Default behavior: silently strip/clear highlights & overlay and send immediately
  abortActiveRequest(tabId);
  await updateTabState(tabId, { pendingRequest: null });
  await sendToCompose(tabId, { type: "CLEAR_ALL" }).catch(() => {});
  return {};
});

/** Fields a compose-window event may carry into the debug log (no email text). */
function pickClientEventDetails(message) {
  const details = {};
  for (const key of ["requestSeq", "model", "elapsedMs", "reason", "failures"]) {
    const value = message?.[key];
    if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
      details[key] = typeof value === "string" ? value.slice(0, 200) : value;
    }
  }
  return details;
}

/**
 * Messages sent from compose scripts (and the options page) back to background.
 *
 * Handlers that start a model call reply at once with `{ accepted: true }` and run
 * the call detached: the reply never waits for the model.
 */
browser.runtime.onMessage.addListener((message, sender) => {
  const tabId = sender?.tab?.id;
  if (!message || typeof message.type !== "string") return undefined;

  switch (message.type) {
    case "OPEN_OPTIONS":
      return browser.runtime.openOptionsPage();

    case "UPDATE_BAR_CONFIG":
      // A model or effort chosen in a compose bar is saved as the setting, like in Settings.
      return (async () => {
        const current = await getSettings();
        const nextModel = typeof message.model === "string" && message.model.trim()
          ? message.model.trim()
          : current.model;
        const opts = thinkingOptions(nextModel);
        const supported = (level) => (level && opts.some((o) => o.value === level) ? level : null);
        let nextThinkingLevel;
        if (typeof message.thinkingLevel === "string") {
          nextThinkingLevel = supported(sanitizeThinkingLevel(message.thinkingLevel)) || "recommended";
        } else {
          // Model changed: the level last used with that model, else the current level
          // if the model has it, else Recommended. The old model keeps its own level.
          nextThinkingLevel = supported(rememberedThinkingLevel(current, nextModel))
            || supported(current.thinkingLevel)
            || "recommended";
        }
        const saved = await saveSettings({ model: nextModel, thinkingLevel: nextThinkingLevel });
        return barConfigReply(tabId, saved, message.charCount);
      })();

    case "GET_BAR_CONFIG":
      // The settings changed elsewhere (another compose window, Settings): refresh a bar.
      return getSettings().then((settings) => barConfigReply(tabId, settings, message.charCount));

    case "REFRESH_BAR_MODELS":
      return (async () => {
        const settings = await getSettings();
        const baseUrl = normalizeBaseUrl(settings.apiBaseUrl);
        if (!baseUrl) {
          return { ok: false, error: "API Base URL is not configured." };
        }
        try {
          const fetched = await fetchModels(settings);
          if (fetched.length > 0) {
            await saveCachedModels(baseUrl, fetched);
          }
          const { models } = await getModelsForEndpoint(settings);
          return { ok: true, availableModels: models, fetchedCount: fetched.length };
        } catch (err) {
          return { ok: false, error: err?.message || "Could not fetch models." };
        }
      })();

    case "KEEPALIVE": {
      // Sent by the compose window every few seconds while a request runs. Receiving
      // it resets Thunderbird's idle timer for this event page; the answer tells the
      // compose window whether its request is still alive here.
      const entry = tabId != null ? activeRequests.get(tabId) : null;
      const active = Boolean(entry && (message.requestSeq == null || entry.seq === message.requestSeq));
      return Promise.resolve({ ok: true, active, instance: BACKGROUND_INSTANCE });
    }

    case "CLIENT_EVENT":
      if (typeof message.event !== "string") return Promise.resolve({ ok: false });
      return logDebug({
        type: "event",
        event: message.event.slice(0, 60),
        ...pickClientEventDetails(message),
      }).then(() => ({ ok: true }));

    case "GET_DEBUG_LOG":
      return buildDebugLogForCopy().then(
        (text) => ({ ok: true, text }),
        (err) => ({ ok: false, error: err?.message || String(err) }),
      );

    case "CLEAR_DEBUG_LOG":
      return clearDebugLog().then(() => ({ ok: true }));

    case "CANCEL_REQUEST":
      if (tabId != null) {
        abortActiveRequest(tabId);
        return updateTabState(tabId, (current) => ({
          pendingRequest: null,
          activeRequestSeq: current.activeRequestSeq + 1,
        })).then(() => ({ ok: true }));
      }
      return Promise.resolve({ ok: true });

    case "CONFIRM_PROOFREAD":
      if (tabId == null) return Promise.resolve({ ok: false, reason: "expired" });
      return (async () => {
        const tabState = await getTabState(tabId);
        const pending = tabState.pendingRequest;
        if (!pending || pending.token !== message.token) {
          return { ok: false, reason: "expired" };
        }
        // The user confirmed sending this draft to this host: Retry may reuse that.
        await updateTabState(tabId, {
          pendingRequest: null,
          consent: consentFromGuards(pending.guards),
        });
        runDetached("Confirmed proofreading", async () => {
          const res = await executeProofreadCall(tabId, {
            ...pending,
            trigger: pending.triggeredBySend ? "send" : (pending.trigger || "confirm"),
            confirmShown: true,
          });
          if (pending.triggeredBySend) {
            await finishSendCheck(tabId, {
              status: res.ok ? "completed" : (res.cancelled ? "cancelled" : "error"),
              totalMatched: res.totalMatched || 0,
            });
          }
        });
        return { ok: true, accepted: true };
      })();

    case "RETRY_PROOFREAD":
      if (tabId == null) return Promise.resolve({ ok: false });
      {
        const triggeredBySend = Boolean(message.triggeredBySend);
        const scope = typeof message.scope === "string"
          ? message.scope
          : (triggeredBySend ? "full" : "auto");
        const timeoutSeconds = Number(message.timeoutSeconds) || null;
        runDetached("Retry", async () => {
          try {
            const outcome = await startProofread(tabId, {
              scope,
              triggeredBySend,
              trigger: "retry",
              isRetry: true,
              timeoutSeconds,
              includeQuoted: Boolean(message.includeQuoted),
            });
            if (triggeredBySend) {
              await finishSendCheck(tabId, outcome);
            }
          } catch (err) {
            await sendToCompose(tabId, {
              type: "SHOW_ERROR",
              message: `Retry failed: ${err?.message || err}`,
              errorKind: "unknown",
              triggeredBySend,
              scope,
            }).catch(() => {});
            throw err;
          }
        });
        return Promise.resolve({ ok: true, accepted: true });
      }

    // "Include" on the confirm or loading bar, or "Proofread it" when only quoted
    // text was found. From the loading bar the user already confirmed this host, so
    // the earlier consent is reused; from the confirm bar a new confirm bar shows the
    // larger word count.
    case "INCLUDE_QUOTED":
      if (tabId == null) return Promise.resolve({ ok: false });
      {
        const scope = typeof message.scope === "string" ? message.scope : "auto";
        runDetached("Include quoted text", async () => {
          try {
            await startProofread(tabId, {
              scope,
              trigger: "include",
              isRetry: Boolean(message.fromLoading),
              includeQuoted: true,
            });
          } catch (err) {
            await sendToCompose(tabId, {
              type: "SHOW_ERROR",
              message: `Could not include the quoted text: ${err?.message || err}`,
              errorKind: "unknown",
              scope,
            }).catch(() => {});
            throw err;
          }
        });
        return Promise.resolve({ ok: true, accepted: true });
      }

    case "GET_SUBJECT":
      if (tabId == null) return Promise.resolve({ ok: false, subject: "" });
      return browser.compose.getComposeDetails(tabId).then(
        (details) => ({ ok: true, subject: details?.subject || "" }),
        () => ({ ok: false, subject: "" }),
      );

    case "APPLY_SUBJECT":
      if (tabId == null || typeof message.subject !== "string") {
        return Promise.resolve({ ok: false });
      }
      return (async () => {
        const currentDetails = await browser.compose.getComposeDetails(tabId);
        const currentSubject = currentDetails?.subject || "";
        if (
          typeof message.expectedSubject === "string"
          && currentSubject !== message.expectedSubject
        ) {
          return {
            ok: false,
            reason: "subject_changed",
            currentSubject,
          };
        }
        await browser.compose.setComposeDetails(tabId, { subject: message.subject });
        return { ok: true, subject: message.subject };
      })();

    // Suggestions applied or dismissed in the compose window, for the statistics.
    case "STATS_FEEDBACK":
      return recordFeedback(message.statsKey, {
        accepted: message.accepted,
        ignored: message.ignored,
      }).then(() => ({ ok: true }));

    case "ALWAYS_IGNORE_TERM":
      if (typeof message.term !== "string" || !message.term.trim()) {
        return Promise.resolve({ ok: false });
      }
      return addIgnoredTerm(message.term).then(() => ({ ok: true }));

    case "UPDATE_UNRESOLVED_COUNT":
      if (tabId != null) {
        return updateTabState(tabId, {
          unresolvedCount: Math.max(0, Number(message.count) || 0),
        }).then(() => ({ ok: true }));
      }
      return Promise.resolve({ ok: true });

    case "SEND_ANYWAY":
      if (tabId == null) return Promise.resolve({ ok: false });
      return triggerSendWithBypass(tabId);

    default:
      return undefined;
  }
});

/**
 * Clean up per-tab memory and session state when a compose tab closes.
 */
browser.tabs.onRemoved.addListener((tabId) => {
  abortActiveRequest(tabId);
  deleteTabState(tabId).catch(() => {});
});

/**
 * Log this start of the background script. Requests still marked in flight were
 * running when Thunderbird unloaded the previous instance, so they are lost: log
 * them, which is the evidence for "the background was put to sleep mid-request".
 */
async function logBackgroundStart() {
  const interrupted = [];
  try {
    for (const [tabId, state] of await listTabStates()) {
      if (!state.inFlight) continue;
      interrupted.push({
        logId: state.inFlight.logId || null,
        model: state.inFlight.model || null,
        runningForMs: Number.isFinite(state.inFlight.startedAt) ? Date.now() - state.inFlight.startedAt : null,
      });
      if (state.inFlight.baseUrl && state.inFlight.model) {
        await recordRequest({
          baseUrl: state.inFlight.baseUrl,
          model: state.inFlight.model,
          thinking: state.inFlight.thinking ?? null,
          ok: false,
          errorKind: "background",
        });
      }
      await updateTabState(tabId, { inFlight: null });
    }
  } catch (err) {
    console.warn("[AI Proofreader] Could not inspect tab states at start:", err);
  }
  await logDebug({
    type: "lifecycle",
    event: "background_start",
    ...(interrupted.length > 0 ? { interruptedRequests: interrupted } : {}),
  });
}

/**
 * Boot registration serialized to prevent race conditions when
 * top-level wake, onInstalled, and onStartup overlap.
 */
let initQueue = Promise.resolve();

function initializeExtension() {
  initQueue = initQueue.then(async () => {
    await registerComposeScripts();
    await registerContextMenus();
  }).catch((err) => {
    console.error("[AI Proofreader] Initialization error:", err);
  });
  return initQueue;
}

browser.runtime.onInstalled.addListener(() => {
  initializeExtension();
});

browser.runtime.onStartup.addListener(() => {
  initializeExtension();
});

initializeExtension();
logBackgroundStart();
// Durations from before version 0.5 move into the statistics (once).
migrateTimingStore().catch(() => {});
