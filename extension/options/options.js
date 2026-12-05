import { DEFAULT_SETTINGS, PROVIDER_PRESETS, STORAGE_KEY } from "../lib/defaults.js";
import {
  getSettings,
  saveSettings,
  saveCachedModels,
  parseExtraHeaders,
  parseNumericField,
  normalizeIgnoreList,
  mergeIgnoreList,
} from "../lib/storage.js";
import { fetchModels, testConnection } from "../lib/llm.js";
import { isLocalhostUrl, getDisplayHost } from "../lib/privacy.js";
import { readDebugLog } from "../lib/debug-log.js";
import {
  thinkingOptions,
  describeModelThinking,
  sanitizeThinkingLevel,
  THINKING_LEVEL_LABELS,
} from "../lib/models.js";
import { readStats, resetStats, summarizeStats, exportStatsJson, FAILURE_CLASSES } from "../lib/stats.js";
import { STATS_KEY } from "../lib/defaults.js";

const els = {
  form: document.getElementById("settings-form"),
  presetButtons: document.getElementById("preset-buttons"),
  presetHint: document.getElementById("preset-hint"),
  endpointBadge: document.getElementById("endpoint-badge"),

  apiBaseUrl: document.getElementById("apiBaseUrl"),
  apiKey: document.getElementById("apiKey"),
  toggleApiKey: document.getElementById("toggle-api-key"),
  model: document.getElementById("model"),
  fetchedModelsList: document.getElementById("fetched-models-list"),
  fetchedModelsPickerWrap: document.getElementById("fetched-models-picker-wrap"),
  fetchedModelsSelect: document.getElementById("fetched-models-select"),
  fetchModelsBtn: document.getElementById("fetch-models-btn"),
  modelsStatus: document.getElementById("models-status"),
  thinkingLevel: document.getElementById("thinkingLevel"),
  thinkingHelp: document.getElementById("thinking-help"),
  testConnectionBtn: document.getElementById("test-connection-btn"),
  testConnectionStatus: document.getElementById("test-connection-status"),

  includeStyleSuggestions: document.getElementById("includeStyleSuggestions"),
  highlightStyle: document.getElementById("highlightStyle"),
  emailLanguageSelect: document.getElementById("emailLanguageSelect"),
  emailLanguageCustom: document.getElementById("emailLanguageCustom"),
  explanationLanguageSelect: document.getElementById("explanationLanguageSelect"),
  explanationLanguageCustom: document.getElementById("explanationLanguageCustom"),
  customInstructions: document.getElementById("customInstructions"),

  newIgnoreTerm: document.getElementById("new-ignore-term"),
  addIgnoreTermBtn: document.getElementById("add-ignore-term-btn"),
  clearIgnoreListBtn: document.getElementById("clear-ignore-list-btn"),
  ignoreListChips: document.getElementById("ignore-list-chips"),

  confirmExternalApi: document.getElementById("confirmExternalApi"),
  warnEncryptedExternal: document.getElementById("warnEncryptedExternal"),
  warnUnresolvedOnSend: document.getElementById("warnUnresolvedOnSend"),
  autoProofreadBeforeSend: document.getElementById("autoProofreadBeforeSend"),

  advancedCard: document.getElementById("advanced-card"),
  timeoutSeconds: document.getElementById("timeoutSeconds"),
  timeoutSecondsError: document.getElementById("timeoutSeconds-error"),
  temperature: document.getElementById("temperature"),
  temperatureError: document.getElementById("temperature-error"),
  maxCharWarningThreshold: document.getElementById("maxCharWarningThreshold"),
  maxCharWarningThresholdError: document.getElementById("maxCharWarningThreshold-error"),
  extraHeadersJson: document.getElementById("extraHeadersJson"),
  extraHeadersError: document.getElementById("extra-headers-error"),

  debugLogIncludeContent: document.getElementById("debugLogIncludeContent"),
  copyDebugLogBtn: document.getElementById("copy-debug-log-btn"),
  statsBody: document.getElementById("stats-body"),
  statsTable: document.getElementById("stats-table"),
  statsEmpty: document.getElementById("stats-empty"),
  statsStatus: document.getElementById("stats-status"),
  exportStatsBtn: document.getElementById("export-stats-btn"),
  resetStatsBtn: document.getElementById("reset-stats-btn"),
  clearDebugLogBtn: document.getElementById("clear-debug-log-btn"),
  debugLogStatus: document.getElementById("debug-log-status"),

  saveBtn: document.getElementById("save-btn"),
  resetBtn: document.getElementById("reset-btn"),
  resetCancelBtn: document.getElementById("reset-cancel-btn"),
  saveStatus: document.getElementById("save-status"),
};

let activePresetId = "openai";

// The model and thinking level as last loaded or saved, to tell unsaved edits apart
// from changes made in a compose bar while Settings is open.
const formBaseline = { model: "", thinkingLevel: "" };
// The last thinking level used per model (lowercased ID), see lib/storage.js.
let storedThinkingByModel = {};

function rememberFormBaseline() {
  formBaseline.model = els.model.value.trim();
  formBaseline.thinkingLevel = els.thinkingLevel.value;
}

function hasUnsavedModelEdits() {
  return els.model.value.trim() !== formBaseline.model
    || els.thinkingLevel.value !== formBaseline.thinkingLevel;
}

/** Show the thinking levels for the model in the field, preselecting its last level. */
function renderThinkingForModelField() {
  const remembered = storedThinkingByModel[els.model.value.trim().toLowerCase()];
  renderThinkingOptions(remembered || els.thinkingLevel.value);
}

// Track the latest stored ignore list plus local unsaved deltas so terms added
// from compose windows while Settings is open are never overwritten on Save.
let storedIgnoreList = [];
const ignoreDelta = {
  added: new Map(),   // lowercase key -> original casing
  removed: new Set(), // lowercase keys removed locally
};

// Two-step confirmation state for Reset and Clear Ignore List
let resetConfirmArmed = false;
let resetConfirmTimer = null;
let clearIgnoreArmed = false;
let clearIgnoreTimer = null;

function setStatus(el, text, type = "") {
  el.textContent = text;
  el.className = `status-line${type ? ` ${type}` : ""}`;
}

function getDisplayedIgnoreList() {
  return mergeIgnoreList(storedIgnoreList, {
    added: ignoreDelta.added.values(),
    removed: ignoreDelta.removed,
  });
}

function clearIgnoreDelta() {
  ignoreDelta.added.clear();
  ignoreDelta.removed.clear();
}

function disarmResetConfirm() {
  resetConfirmArmed = false;
  clearTimeout(resetConfirmTimer);
  resetConfirmTimer = null;
  els.resetBtn.textContent = "Reset to Defaults";
  els.resetBtn.classList.remove("btn-danger-outline");
  els.resetBtn.classList.add("btn-ghost");
  els.resetCancelBtn.classList.add("hidden");
}

function disarmClearIgnoreConfirm() {
  clearIgnoreArmed = false;
  clearTimeout(clearIgnoreTimer);
  clearIgnoreTimer = null;
  els.clearIgnoreListBtn.textContent = "Clear ignore list";
  els.clearIgnoreListBtn.classList.remove("btn-danger-outline");
  els.clearIgnoreListBtn.classList.add("btn-ghost");
}

function updateEndpointBadge() {
  const url = els.apiBaseUrl.value.trim();
  if (!url) {
    els.endpointBadge.textContent = "Unconfigured";
    els.endpointBadge.className = "badge badge-neutral";
    return;
  }
  if (isLocalhostUrl(url)) {
    els.endpointBadge.textContent = `Local (${getDisplayHost(url)})`;
    els.endpointBadge.className = "badge badge-local";
  } else {
    els.endpointBadge.textContent = `External (${getDisplayHost(url)})`;
    els.endpointBadge.className = "badge badge-external";
  }
}

/**
 * Fill the Thinking dropdown with the levels the selected model accepts. The current
 * choice is kept when the new model offers it, otherwise it returns to Recommended.
 */
function renderThinkingOptions(preferred = els.thinkingLevel.value) {
  const model = els.model.value.trim();
  const options = thinkingOptions(model);
  const wanted = sanitizeThinkingLevel(preferred);
  els.thinkingLevel.textContent = "";
  for (const { value, label } of options) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    els.thinkingLevel.appendChild(opt);
  }
  els.thinkingLevel.value = options.some((o) => o.value === wanted) ? wanted : "recommended";
  els.thinkingLevel.disabled = options.length === 1;
  els.thinkingHelp.textContent = model ? describeModelThinking(model) : "";
}

function renderPresets() {
  els.presetButtons.textContent = "";
  for (const preset of Object.values(PROVIDER_PRESETS)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `preset-btn${preset.id === activePresetId ? " active" : ""}`;
    btn.textContent = preset.name;
    btn.dataset.presetId = preset.id;
    btn.addEventListener("click", () => applyPreset(preset.id));
    els.presetButtons.appendChild(btn);
  }
  const active = PROVIDER_PRESETS[activePresetId] || PROVIDER_PRESETS.custom;
  els.presetHint.textContent = active.hint || "";
}

function applyPreset(presetId) {
  const preset = PROVIDER_PRESETS[presetId] || PROVIDER_PRESETS.custom;
  const prevPreset = PROVIDER_PRESETS[activePresetId];
  activePresetId = preset.id;

  if (preset.apiBaseUrl) {
    els.apiBaseUrl.value = preset.apiBaseUrl;
  }
  // Replace model only if empty or currently matching another preset's default
  const currentModel = els.model.value.trim();
  const wasPresetDefault = !currentModel || (prevPreset && currentModel === prevPreset.defaultModel);
  if (wasPresetDefault && preset.defaultModel !== undefined) {
    els.model.value = preset.defaultModel;
    renderThinkingOptions();
  }

  renderPresets();
  updateEndpointBadge();
  setStatus(els.modelsStatus, "");
  setStatus(els.testConnectionStatus, "");
}

function setLanguageControl(selectEl, customEl, value) {
  const options = Array.from(selectEl.options).map((o) => o.value);
  if (options.includes(value) && value !== "__custom__") {
    selectEl.value = value;
    customEl.value = "";
    customEl.classList.add("hidden");
  } else {
    selectEl.value = "__custom__";
    customEl.value = value || "";
    customEl.classList.remove("hidden");
  }
}

function readLanguageControl(selectEl, customEl, fallback) {
  if (selectEl.value === "__custom__") {
    return customEl.value.trim() || fallback;
  }
  return selectEl.value;
}

function renderIgnoreList() {
  const list = getDisplayedIgnoreList();
  els.ignoreListChips.textContent = "";
  els.clearIgnoreListBtn.classList.toggle("hidden", list.length === 0);
  if (list.length === 0) {
    disarmClearIgnoreConfirm();
    const empty = document.createElement("span");
    empty.className = "help-text";
    empty.textContent = "No ignored terms yet.";
    els.ignoreListChips.appendChild(empty);
    return;
  }

  for (const term of list) {
    const chip = document.createElement("span");
    chip.className = "chip";

    const label = document.createElement("span");
    label.textContent = term;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.title = `Remove "${term}"`;
    removeBtn.setAttribute("aria-label", `Remove ${term}`);
    removeBtn.textContent = "×";
    removeBtn.addEventListener("click", () => {
      const key = term.toLowerCase();
      ignoreDelta.added.delete(key);
      ignoreDelta.removed.add(key);
      renderIgnoreList();
    });

    chip.append(label, removeBtn);
    els.ignoreListChips.appendChild(chip);
  }
}

function addIgnoreTermFromInput() {
  const term = els.newIgnoreTerm.value.trim();
  if (!term) return;
  const key = term.toLowerCase();
  ignoreDelta.removed.delete(key);
  ignoreDelta.added.set(key, term);
  els.newIgnoreTerm.value = "";
  renderIgnoreList();
}

function clearFieldError(inputEl, errorEl) {
  inputEl.classList.remove("input-invalid");
  errorEl.textContent = "";
  errorEl.classList.add("hidden");
}

function setFieldError(inputEl, errorEl, message) {
  inputEl.classList.add("input-invalid");
  errorEl.textContent = message;
  errorEl.classList.remove("hidden");
}

function validateNumericFields({ expandAdvancedOnError = false } = {}) {
  const timeoutRes = parseNumericField(els.timeoutSeconds.value, {
    min: 5,
    max: 300,
    defaultValue: DEFAULT_SETTINGS.timeoutSeconds,
    allowEmptyNull: false,
    label: "Timeout",
  });
  const tempRes = parseNumericField(els.temperature.value, {
    min: 0,
    max: 1.5,
    defaultValue: null,
    allowEmptyNull: true,
    label: "Temperature",
  });
  const thresholdRes = parseNumericField(els.maxCharWarningThreshold.value, {
    min: 500,
    max: 200000,
    defaultValue: DEFAULT_SETTINGS.maxCharWarningThreshold,
    allowEmptyNull: false,
    label: "Length warning",
  });

  let ok = true;
  if (!timeoutRes.ok) {
    setFieldError(els.timeoutSeconds, els.timeoutSecondsError, timeoutRes.error);
    ok = false;
  } else {
    clearFieldError(els.timeoutSeconds, els.timeoutSecondsError);
  }

  if (!tempRes.ok) {
    setFieldError(els.temperature, els.temperatureError, tempRes.error);
    ok = false;
  } else {
    clearFieldError(els.temperature, els.temperatureError);
  }

  if (!thresholdRes.ok) {
    setFieldError(els.maxCharWarningThreshold, els.maxCharWarningThresholdError, thresholdRes.error);
    ok = false;
  } else {
    clearFieldError(els.maxCharWarningThreshold, els.maxCharWarningThresholdError);
  }

  if (!ok && expandAdvancedOnError && els.advancedCard) {
    els.advancedCard.open = true;
  }

  return {
    ok,
    timeoutSeconds: timeoutRes.ok ? timeoutRes.value : DEFAULT_SETTINGS.timeoutSeconds,
    temperature: tempRes.ok ? tempRes.value : DEFAULT_SETTINGS.temperature,
    maxCharWarningThreshold: thresholdRes.ok ? thresholdRes.value : DEFAULT_SETTINGS.maxCharWarningThreshold,
  };
}

function validateExtraHeadersField({ expandAdvancedOnError = false } = {}) {
  const parsed = parseExtraHeaders(els.extraHeadersJson.value);
  if (!parsed.ok) {
    els.extraHeadersError.textContent = parsed.error;
    els.extraHeadersError.classList.remove("hidden");
    if (expandAdvancedOnError && els.advancedCard) {
      els.advancedCard.open = true;
    }
    return false;
  }
  els.extraHeadersError.classList.add("hidden");
  return true;
}

function populateForm(settings) {
  activePresetId = PROVIDER_PRESETS[settings.providerPreset] ? settings.providerPreset : "custom";
  els.apiBaseUrl.value = settings.apiBaseUrl;
  els.apiKey.value = settings.apiKey;
  els.model.value = settings.model;
  storedThinkingByModel = settings.thinkingLevelByModel || {};
  renderThinkingOptions(settings.thinkingLevel);
  rememberFormBaseline();

  els.includeStyleSuggestions.checked = settings.includeStyleSuggestions;
  els.highlightStyle.value = settings.highlightStyle;
  setLanguageControl(els.emailLanguageSelect, els.emailLanguageCustom, settings.emailLanguage);
  setLanguageControl(els.explanationLanguageSelect, els.explanationLanguageCustom, settings.explanationLanguage);
  els.customInstructions.value = settings.customInstructions;

  storedIgnoreList = normalizeIgnoreList(settings.personalIgnoreList);
  clearIgnoreDelta();
  renderIgnoreList();

  els.confirmExternalApi.checked = settings.confirmExternalApi;
  els.warnEncryptedExternal.checked = settings.warnEncryptedExternal;
  els.warnUnresolvedOnSend.checked = settings.warnUnresolvedOnSend;
  els.autoProofreadBeforeSend.checked = settings.autoProofreadBeforeSend;

  els.timeoutSeconds.value = String(settings.timeoutSeconds);
  els.temperature.value = settings.temperature === null || settings.temperature === undefined
    ? ""
    : String(settings.temperature);
  els.maxCharWarningThreshold.value = String(settings.maxCharWarningThreshold);
  els.extraHeadersJson.value = settings.extraHeadersJson;
  els.debugLogIncludeContent.checked = settings.debugLogIncludeContent;

  clearFieldError(els.timeoutSeconds, els.timeoutSecondsError);
  clearFieldError(els.temperature, els.temperatureError);
  clearFieldError(els.maxCharWarningThreshold, els.maxCharWarningThresholdError);
  els.extraHeadersError.classList.add("hidden");

  renderPresets();
  updateEndpointBadge();
}

function collectFormValues(numericValues, ignoreListValue) {
  return {
    providerPreset: activePresetId,
    apiBaseUrl: els.apiBaseUrl.value.trim(),
    apiKey: els.apiKey.value.trim(),
    model: els.model.value.trim(),
    thinkingLevel: els.thinkingLevel.value || "recommended",

    includeStyleSuggestions: els.includeStyleSuggestions.checked,
    highlightStyle: els.highlightStyle.value,
    emailLanguage: readLanguageControl(els.emailLanguageSelect, els.emailLanguageCustom, "auto"),
    explanationLanguage: readLanguageControl(
      els.explanationLanguageSelect,
      els.explanationLanguageCustom,
      "match_email",
    ),
    customInstructions: els.customInstructions.value,
    personalIgnoreList: ignoreListValue,

    confirmExternalApi: els.confirmExternalApi.checked,
    warnEncryptedExternal: els.warnEncryptedExternal.checked,
    warnUnresolvedOnSend: els.warnUnresolvedOnSend.checked,
    autoProofreadBeforeSend: els.autoProofreadBeforeSend.checked,

    timeoutSeconds: numericValues.timeoutSeconds,
    temperature: numericValues.temperature,
    maxCharWarningThreshold: numericValues.maxCharWarningThreshold,
    extraHeadersJson: els.extraHeadersJson.value.trim() || "{}",
    debugLogIncludeContent: els.debugLogIncludeContent.checked,
  };
}

async function refreshDebugLogStatus() {
  try {
    const { entries } = await readDebugLog();
    const requests = entries.filter((e) => e.type === "request").length;
    setStatus(
      els.debugLogStatus,
      requests === 0 ? "No requests logged yet." : `${requests} request${requests === 1 ? "" : "s"} logged.`,
    );
  } catch {
    setStatus(els.debugLogStatus, "");
  }
}

/* ------------------------------------------------------------------------
 * Statistics
 * --------------------------------------------------------------------- */

const FAILURE_LABELS = {
  timeout: "timeout",
  stall: "no response",
  rate_limit: "rate limit",
  http: "HTTP error",
  network: "unreachable",
  empty: "empty answer",
  parse: "unreadable answer",
  background: "background stopped",
  other: "other",
};

/** The thinking value that was sent, as a label: nothing sent = the model's default. */
function thinkingLabel(sent) {
  if (sent == null || sent === "") return "model default";
  if (sent === "none") return "thinking off";
  return `thinking ${THINKING_LEVEL_LABELS[sent] || sent}`;
}

function formatSecondsShort(ms) {
  if (!Number.isFinite(ms)) return "–";
  const s = ms / 1000;
  return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`;
}

function cell(text, { num = false, title = "", className = "" } = {}) {
  const td = document.createElement("td");
  td.textContent = text;
  if (num) td.classList.add("num");
  if (className) td.classList.add(className);
  if (title) td.title = title;
  return td;
}

async function renderStats() {
  const rows = summarizeStats(await readStats());
  els.statsBody.textContent = "";
  els.statsTable.classList.toggle("hidden", rows.length === 0);
  els.statsEmpty.classList.toggle("hidden", rows.length > 0);
  els.exportStatsBtn.disabled = rows.length === 0;
  els.resetStatsBtn.disabled = rows.length === 0;

  for (const row of rows) {
    const tr = document.createElement("tr");

    const modelTd = document.createElement("td");
    const name = document.createElement("span");
    name.className = "stats-model";
    name.textContent = row.model;
    const level = document.createElement("span");
    level.className = "stats-sub";
    level.textContent = thinkingLabel(row.thinking);
    const host = document.createElement("span");
    host.className = "stats-sub";
    host.textContent = row.host;
    modelTd.append(name, level, host);

    const failureParts = FAILURE_CLASSES
      .filter((c) => row.failures[c] > 0)
      .map((c) => `${FAILURE_LABELS[c]} ${row.failures[c]}`);
    const failedTd = cell(String(row.failed), { num: true, title: failureParts.join(", ") });
    if (row.failed > 0) {
      failedTd.classList.add("stats-failed");
      const detail = document.createElement("span");
      detail.className = "stats-sub";
      detail.textContent = failureParts.join(", ");
      failedTd.appendChild(detail);
    }

    const s = row.suggestions;
    tr.append(
      modelTd,
      cell(String(row.requests), { num: true }),
      failedTd,
      cell(formatSecondsShort(row.medianMs), { num: true }),
      cell(formatSecondsShort(row.slowestMs), { num: true }),
      cell(`${s.spelling} / ${s.grammar} / ${s.style}`, { num: true, title: "spelling / grammar / style" }),
      cell(`${row.accepted} / ${row.ignored}`, { num: true }),
      cell(row.acceptanceRate == null ? "–" : `${Math.round(row.acceptanceRate * 100)} %`, { num: true }),
    );
    els.statsBody.appendChild(tr);
  }
}

async function handleExportStats() {
  const json = exportStatsJson(await readStats());
  const day = new Date();
  const name = `ai-proofreader-stats-${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}.json`;
  try {
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setStatus(els.statsStatus, `Saved as ${name}.`, "ok");
  } catch {
    // Saving a file can be blocked; the clipboard is the fallback.
    try {
      await navigator.clipboard.writeText(json);
      setStatus(els.statsStatus, "Could not save a file, so the JSON was copied to the clipboard.", "ok");
    } catch (err) {
      setStatus(els.statsStatus, `Could not export: ${err?.message || err}`, "error");
    }
  }
}

// Reset asks for a second click, so one slip cannot wipe the numbers.
let resetStatsArmedUntil = 0;

async function handleResetStats() {
  if (Date.now() > resetStatsArmedUntil) {
    resetStatsArmedUntil = Date.now() + 5000;
    els.resetStatsBtn.textContent = "Click again to reset";
    setTimeout(() => {
      if (Date.now() >= resetStatsArmedUntil) els.resetStatsBtn.textContent = "Reset statistics";
    }, 5100);
    return;
  }
  resetStatsArmedUntil = 0;
  els.resetStatsBtn.textContent = "Reset statistics";
  try {
    await resetStats();
    await renderStats();
    setStatus(els.statsStatus, "Statistics reset.", "ok");
  } catch (err) {
    setStatus(els.statsStatus, `Could not reset: ${err?.message || err}`, "error");
  }
}

async function handleCopyDebugLog() {
  els.copyDebugLogBtn.disabled = true;
  try {
    const resp = await browser.runtime.sendMessage({ type: "GET_DEBUG_LOG" });
    if (!resp?.ok || typeof resp.text !== "string") {
      throw new Error(resp?.error || "The background script returned no log.");
    }
    await navigator.clipboard.writeText(resp.text);
    setStatus(els.debugLogStatus, "Debug log copied. Paste it into an AI assistant.", "ok");
  } catch (err) {
    setStatus(els.debugLogStatus, `Could not copy the debug log: ${err?.message || err}`, "error");
  } finally {
    els.copyDebugLogBtn.disabled = false;
  }
}

async function handleClearDebugLog() {
  try {
    await browser.runtime.sendMessage({ type: "CLEAR_DEBUG_LOG" });
    setStatus(els.debugLogStatus, "Debug log cleared.", "ok");
  } catch (err) {
    setStatus(els.debugLogStatus, `Could not clear the debug log: ${err?.message || err}`, "error");
  }
}

async function handleFetchModels() {
  const headersOk = validateExtraHeadersField({ expandAdvancedOnError: true });
  const numeric = validateNumericFields({ expandAdvancedOnError: true });
  if (!headersOk || !numeric.ok) return;

  const draft = collectFormValues(numeric, getDisplayedIgnoreList());
  els.fetchModelsBtn.disabled = true;
  setStatus(els.modelsStatus, "Fetching models...");

  try {
    const models = await fetchModels(draft);
    if (models.length > 0) {
      await saveCachedModels(draft.apiBaseUrl, models);
    }
    els.fetchedModelsList.textContent = "";
    els.fetchedModelsSelect.textContent = "";

    if (models.length === 0) {
      els.fetchedModelsPickerWrap.classList.add("hidden");
      setStatus(els.modelsStatus, "Endpoint responded, but returned no models. Enter a model name manually.");
      return;
    }

    const placeholderOpt = document.createElement("option");
    placeholderOpt.value = "";
    placeholderOpt.textContent = `Select from ${models.length} discovered models...`;
    els.fetchedModelsSelect.appendChild(placeholderOpt);

    for (const id of models) {
      const dlOpt = document.createElement("option");
      dlOpt.value = id;
      els.fetchedModelsList.appendChild(dlOpt);

      const selOpt = document.createElement("option");
      selOpt.value = id;
      selOpt.textContent = id;
      if (id === els.model.value.trim()) {
        selOpt.selected = true;
      }
      els.fetchedModelsSelect.appendChild(selOpt);
    }

    els.fetchedModelsPickerWrap.classList.remove("hidden");
    setStatus(els.modelsStatus, `Loaded ${models.length} model(s).`, "ok");
  } catch (err) {
    setStatus(els.modelsStatus, `Failed to fetch models: ${err.message}`, "error");
  } finally {
    els.fetchModelsBtn.disabled = false;
  }
}

async function handleTestConnection() {
  const headersOk = validateExtraHeadersField({ expandAdvancedOnError: true });
  const numeric = validateNumericFields({ expandAdvancedOnError: true });
  if (!headersOk || !numeric.ok) return;

  const draft = collectFormValues(numeric, getDisplayedIgnoreList());
  els.testConnectionBtn.disabled = true;
  setStatus(els.testConnectionStatus, "Testing connection...");

  try {
    const res = await testConnection(draft);
    const note = res.thinkingRejected
      ? ` The model does not accept the thinking level "${res.thinkingRejected}"; requests are sent without it.`
      : "";
    setStatus(
      els.testConnectionStatus,
      `Connected to ${res.model} in ${res.latencyMs} ms.${note}`,
      res.thinkingRejected ? "" : "ok",
    );
  } catch (err) {
    setStatus(els.testConnectionStatus, `Connection failed: ${err.message}`, "error");
  } finally {
    els.testConnectionBtn.disabled = false;
  }
}

async function handleSave(event) {
  event.preventDefault();
  disarmResetConfirm();

  const headersOk = validateExtraHeadersField({ expandAdvancedOnError: true });
  const numeric = validateNumericFields({ expandAdvancedOnError: true });
  if (!headersOk || !numeric.ok) {
    setStatus(els.saveStatus, "Fix validation errors before saving.", "error");
    return;
  }

  // Re-read storage on Save and merge local ignore-list deltas so terms added from
  // compose windows while Settings was open are never lost.
  const latest = await getSettings();
  const mergedIgnoreList = mergeIgnoreList(latest.personalIgnoreList, {
    added: ignoreDelta.added.values(),
    removed: ignoreDelta.removed,
  });

  const values = collectFormValues(numeric, mergedIgnoreList);
  const saved = await saveSettings(values);
  populateForm(saved);
  setStatus(els.saveStatus, "Settings saved.", "ok");
  setTimeout(() => {
    if (els.saveStatus.textContent === "Settings saved.") {
      setStatus(els.saveStatus, "");
    }
  }, 3000);
}

async function handleReset() {
  if (!resetConfirmArmed) {
    resetConfirmArmed = true;
    els.resetBtn.textContent = "Reset";
    els.resetBtn.classList.remove("btn-ghost");
    els.resetBtn.classList.add("btn-danger-outline");
    els.resetCancelBtn.classList.remove("hidden");
    setStatus(
      els.saveStatus,
      "Reset settings? Click Reset again to restore defaults (keeps API key and ignore list).",
    );
    clearTimeout(resetConfirmTimer);
    resetConfirmTimer = setTimeout(() => {
      disarmResetConfirm();
      if (els.saveStatus.textContent.startsWith("Reset settings?")) {
        setStatus(els.saveStatus, "");
      }
    }, 8000);
    return;
  }

  disarmResetConfirm();
  const latest = await getSettings();
  const preservedApiKey = els.apiKey.value.trim() || latest.apiKey;
  const preservedIgnoreList = mergeIgnoreList(latest.personalIgnoreList, {
    added: ignoreDelta.added.values(),
    removed: ignoreDelta.removed,
  });

  const saved = await saveSettings({
    ...DEFAULT_SETTINGS,
    apiKey: preservedApiKey,
    personalIgnoreList: preservedIgnoreList,
  });
  populateForm(saved);
  els.fetchedModelsPickerWrap.classList.add("hidden");
  setStatus(els.modelsStatus, "");
  setStatus(els.testConnectionStatus, "");
  setStatus(els.saveStatus, "Reset to defaults (kept API key and ignore list).", "ok");
}

async function handleClearIgnoreList() {
  if (!clearIgnoreArmed) {
    clearIgnoreArmed = true;
    els.clearIgnoreListBtn.textContent = "Confirm clear?";
    els.clearIgnoreListBtn.classList.remove("btn-ghost");
    els.clearIgnoreListBtn.classList.add("btn-danger-outline");
    clearTimeout(clearIgnoreTimer);
    clearIgnoreTimer = setTimeout(() => {
      disarmClearIgnoreConfirm();
    }, 6000);
    return;
  }

  disarmClearIgnoreConfirm();
  await saveSettings({ personalIgnoreList: [] });
  storedIgnoreList = [];
  clearIgnoreDelta();
  renderIgnoreList();
  setStatus(els.saveStatus, "Personal ignore list cleared.", "ok");
}

function bindEvents() {
  els.apiBaseUrl.addEventListener("input", () => {
    updateEndpointBadge();
    const matched = Object.values(PROVIDER_PRESETS).find(
      (p) => p.apiBaseUrl && p.apiBaseUrl === els.apiBaseUrl.value.trim(),
    );
    activePresetId = matched ? matched.id : "custom";
    renderPresets();
  });

  els.toggleApiKey.addEventListener("click", () => {
    const isHidden = els.apiKey.type === "password";
    els.apiKey.type = isHidden ? "text" : "password";
    els.toggleApiKey.textContent = isHidden ? "Hide" : "Show";
  });

  els.fetchedModelsSelect.addEventListener("change", () => {
    if (els.fetchedModelsSelect.value) {
      els.model.value = els.fetchedModelsSelect.value;
      renderThinkingForModelField();
    }
  });

  els.model.addEventListener("input", () => renderThinkingForModelField());
  els.fetchModelsBtn.addEventListener("click", handleFetchModels);
  els.testConnectionBtn.addEventListener("click", handleTestConnection);

  els.emailLanguageSelect.addEventListener("change", () => {
    els.emailLanguageCustom.classList.toggle("hidden", els.emailLanguageSelect.value !== "__custom__");
  });

  els.explanationLanguageSelect.addEventListener("change", () => {
    els.explanationLanguageCustom.classList.toggle("hidden", els.explanationLanguageSelect.value !== "__custom__");
  });

  els.addIgnoreTermBtn.addEventListener("click", addIgnoreTermFromInput);
  els.clearIgnoreListBtn.addEventListener("click", handleClearIgnoreList);
  els.newIgnoreTerm.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addIgnoreTermFromInput();
    }
  });

  els.timeoutSeconds.addEventListener("blur", () => validateNumericFields());
  els.temperature.addEventListener("blur", () => validateNumericFields());
  els.maxCharWarningThreshold.addEventListener("blur", () => validateNumericFields());
  els.extraHeadersJson.addEventListener("blur", () => validateExtraHeadersField());

  els.copyDebugLogBtn.addEventListener("click", handleCopyDebugLog);
  els.exportStatsBtn.addEventListener("click", handleExportStats);
  els.resetStatsBtn.addEventListener("click", handleResetStats);
  renderStats().catch(() => {});
  // Checks finishing while Settings is open update the table.
  browser.storage.onChanged?.addListener?.((changes, area) => {
    if (area === "local" && changes[STATS_KEY]) renderStats().catch(() => {});
  });
  els.clearDebugLogBtn.addEventListener("click", handleClearDebugLog);

  els.form.addEventListener("submit", handleSave);
  els.resetBtn.addEventListener("click", handleReset);
  els.resetCancelBtn.addEventListener("click", () => {
    disarmResetConfirm();
    setStatus(els.saveStatus, "");
  });

  // Live-refresh the personal ignore list, model, and thinking level if changed from a compose tab
  if (globalThis.browser?.storage?.onChanged) {
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes[STORAGE_KEY]?.newValue) return;
      const next = changes[STORAGE_KEY].newValue;
      const prev = changes[STORAGE_KEY].oldValue;
      const incoming = normalizeIgnoreList(next.personalIgnoreList);
      storedIgnoreList = incoming;
      renderIgnoreList();

      storedThinkingByModel = next.thinkingLevelByModel || {};

      // A model or level chosen in a compose bar shows here, unless you are editing them.
      const changed = next.model !== prev?.model || next.thinkingLevel !== prev?.thinkingLevel;
      if (changed && typeof next.model === "string" && !hasUnsavedModelEdits()) {
        els.model.value = next.model;
        if (els.fetchedModelsSelect) {
          const hasOpt = Array.from(els.fetchedModelsSelect.options).some((o) => o.value === next.model);
          if (hasOpt) els.fetchedModelsSelect.value = next.model;
        }
        renderThinkingOptions(next.thinkingLevel);
        rememberFormBaseline();
      }
    });
  }
}

async function init() {
  bindEvents();
  const settings = await getSettings();
  populateForm(settings);
  refreshDebugLogStatus();
}

init();
