export const PROVIDER_PRESETS = Object.freeze({
  openai: Object.freeze({
    id: "openai",
    name: "OpenAI",
    apiBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    requiresApiKey: true,
    hint: "Requires an OpenAI API key.",
  }),
  ollama: Object.freeze({
    id: "ollama",
    name: "Ollama (Local)",
    apiBaseUrl: "http://localhost:11434/v1",
    defaultModel: "llama3.2",
    requiresApiKey: false,
    hint: "Runs locally via Ollama. API key is optional.",
  }),
  lmstudio: Object.freeze({
    id: "lmstudio",
    name: "LM Studio (Local)",
    apiBaseUrl: "http://localhost:1234/v1",
    defaultModel: "",
    requiresApiKey: false,
    hint: "Runs locally via LM Studio server. API key is optional.",
  }),
  openrouter: Object.freeze({
    id: "openrouter",
    name: "OpenRouter",
    apiBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-4o-mini",
    requiresApiKey: true,
    hint: "Access multiple models via OpenRouter.",
  }),
  custom: Object.freeze({
    id: "custom",
    name: "Custom OpenAI-Compatible",
    apiBaseUrl: "",
    defaultModel: "",
    requiresApiKey: false,
    hint: "Any OpenAI-compatible /v1 endpoint (vLLM, llama.cpp, Groq, Mistral, Azure, etc.).",
  }),
});

export const DEFAULT_SETTINGS = Object.freeze({
  providerPreset: "openai",
  apiBaseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4o-mini",

  includeStyleSuggestions: false,
  emailLanguage: "auto",
  // Thunderbird's UI language by default: one fixed language. "match_email" let some
  // models pick a wrong one (French explanations for an English email).
  explanationLanguage: "ui",
  customInstructions: "",
  personalIgnoreList: [],
  // "underline" (wavy lines, like spell checkers) or "background" (tinted word backgrounds)
  highlightStyle: "background",

  confirmExternalApi: true,
  warnEncryptedExternal: true,
  warnUnresolvedOnSend: false,
  autoProofreadBeforeSend: false,

  // Covers big and reasoning models on shared servers (GWDG). Raised from 45 in settings version 2.
  timeoutSeconds: 120,
  // null = omit temperature and use the model's own default (required for reasoning / GPT-5 models)
  temperature: null,
  // "recommended" (per model, from lib/models.js) | "model_default" (send no level) | a level name
  thinkingLevel: "recommended",
  // The last thinking level chosen per model (lowercased model ID -> level), so switching
  // models in the compose bar and back restores each model's own level.
  thinkingLevelByModel: {},
  maxCharWarningThreshold: 12000,
  extraHeadersJson: "{}",

  // Debug log: also keep the prompt and raw model output (session storage only, gone after restart).
  debugLogIncludeContent: false,

  settingsVersion: 4,
});

/**
 * Current settings schema version. Version 2 raised the default timeout from 45 to 120 s;
 * version 3 made text marker colors the default highlight style; version 4 made
 * Thunderbird's UI language the default explanation language.
 */
export const SETTINGS_VERSION = 4;
/** The default timeout before settings version 2. Stored values equal to this are migrated. */
export const LEGACY_DEFAULT_TIMEOUT_SECONDS = 45;

export const STORAGE_KEY = "aiProofreaderSettings";
export const NO_TEMPERATURE_MODELS_KEY = "aiProofreaderNoTemperatureModels";
// (API URL, model, reasoning_effort value) combinations the server rejected with HTTP 400.
export const REJECTED_REASONING_EFFORT_KEY = "aiProofreaderRejectedReasoningEffort";
/** Cached /models list per normalized API base URL, shared by Settings and the compose bar. */
export const CACHED_MODELS_KEY = "aiProofreaderCachedModels";
/** Before 0.5: durations only. Moved into the statistics once, then removed. */
export const REQUEST_TIMINGS_KEY = "aiProofreaderRequestTimings";
/** Usage statistics per host + model + thinking level (see lib/stats.js). */
export const STATS_KEY = "aiProofreaderStats";
// Debug log: metadata ring buffer in storage.local, opt-in content in storage.session.
export const DEBUG_LOG_KEY = "aiProofreaderDebugLog";
export const DEBUG_CONTENT_KEY = "aiProofreaderDebugContent";

export const ISSUE_CATEGORIES = Object.freeze(["spelling", "grammar", "style"]);
