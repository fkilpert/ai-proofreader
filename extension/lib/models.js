/**
 * Thinking (reasoning) control per model.
 *
 * The table comes from probes and model cards for the GWDG SAIA models, as recorded
 * in the user's opencode configuration (2026-12-04). Each entry maps a level name to
 * the value sent as `reasoning_effort`; `null` means "send nothing". `defaultLevel`
 * is what the model does when nothing is sent.
 *
 * "Recommended" is the lowest level each model allows; the benchmark (Phase 3, round 0)
 * found that enough for spelling and grammar.
 */

/** Every level name, from least to most thinking. */
export const THINKING_LEVEL_ORDER = Object.freeze(["off", "on", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Values of the `thinkingLevel` setting besides a concrete level. */
export const THINKING_RECOMMENDED = "recommended";
export const THINKING_MODEL_DEFAULT = "model_default";

export const THINKING_LEVEL_LABELS = Object.freeze({
  off: "Off",
  on: "On",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
});

const LOW_HIGH_MAX = Object.freeze({ low: "low", high: "high", max: "max" });
const LOW_MEDIUM_HIGH = Object.freeze({ low: "low", medium: "medium", high: "high" });
// Qwen 3.5 / 3.6 switch thinking on or off only; "none" renders the same prompt as
// chat_template_kwargs.enable_thinking: false.
const QWEN_BINARY = Object.freeze({
  levels: Object.freeze({ off: "none", on: null }),
  defaultLevel: "on",
  recommended: "off",
  source: "probed 2026-08-15",
});
const NO_THINKING = Object.freeze({ reasoning: false, source: "opencode config" });

export const MODEL_TABLE = Object.freeze({
  // Thinks even when no level is sent (benchmark 2026-12-05: 14,241 thinking tokens on a
  // 400-word text), so "off" has to be sent as "none".
  "deepseek-v4-flash-0731": {
    levels: { off: "none", low: "low", high: "high", max: "max" },
    defaultLevel: null,
    recommended: "off",
    source: "probed 2026-08-13, benchmark 2026-12-05",
  },
  "deepseek-v4.1-flash-1017": {
    levels: LOW_HIGH_MAX,
    defaultLevel: "high",
    recommended: "low",
    source: "model card",
  },
  "glm-5.3": {
    levels: LOW_HIGH_MAX,
    defaultLevel: "max",
    recommended: "low",
    source: "model card",
  },
  "glm-5.3-flash": {
    levels: LOW_HIGH_MAX,
    defaultLevel: "max",
    recommended: "low",
    source: "probed 2026-09-10",
  },
  "mistral-large-4-1t-a52b": {
    levels: LOW_MEDIUM_HIGH,
    defaultLevel: "high",
    recommended: "low",
    source: "model card",
  },
  "mistral-medium-3.5-128b": {
    levels: { off: null, high: "high" },
    defaultLevel: "off",
    recommended: "off",
    source: "probed 2026-08-15",
  },
  // high, max and minimal fail with HTTP 400.
  "qwen3.8-27b": {
    levels: { off: "none", low: "low", medium: "medium", xhigh: "xhigh" },
    defaultLevel: "xhigh",
    recommended: "off",
    source: "probed 2026-08-28",
  },
  "qwen3.5-397b-a17b": QWEN_BINARY,
  "qwen3.5-122b-a10b": QWEN_BINARY,
  "qwen3.6-35b-a3b": QWEN_BINARY,
  // "none" is off; every other level switches thinking on.
  "gemma-4-31b-it": {
    levels: { off: null, on: "low" },
    defaultLevel: "off",
    recommended: "off",
    source: "probed 2026-08-29",
  },
  "openai-gpt-oss-120b": {
    levels: LOW_MEDIUM_HIGH,
    defaultLevel: null,
    recommended: "low",
    source: "opencode variants",
  },
  "devstral-2-123b-instruct-2512": NO_THINKING,
  "qwen3-coder-next": NO_THINKING,
  "meta-llama-3.1-8b-instruct": NO_THINKING,
  "qwen3-30b-a3b-instruct-2507": NO_THINKING,
  "qwen3-omni-30b-a3b-instruct": NO_THINKING,
});

/** Levels offered for a model that is not in the table. "Off" sends "none". */
const GENERIC_LEVELS = Object.freeze({ off: "none", low: "low", medium: "medium", high: "high" });

/**
 * The table entry for a model id, or `null`. Matching ignores case and a
 * provider prefix such as `saia/glm-5.3`.
 */
export function lookupModel(model) {
  if (typeof model !== "string") return null;
  const id = model.trim().toLowerCase();
  if (!id) return null;
  if (Object.hasOwn(MODEL_TABLE, id)) return MODEL_TABLE[id];
  const tail = id.slice(id.lastIndexOf("/") + 1);
  return Object.hasOwn(MODEL_TABLE, tail) ? MODEL_TABLE[tail] : null;
}

export function sanitizeThinkingLevel(value) {
  if (value === THINKING_RECOMMENDED || value === THINKING_MODEL_DEFAULT) return value;
  return THINKING_LEVEL_ORDER.includes(value) ? value : THINKING_RECOMMENDED;
}

function orderedLevels(levels) {
  return THINKING_LEVEL_ORDER.filter((level) => Object.hasOwn(levels, level));
}

/**
 * Decide what to send for `model` with the user's `thinkingLevel` setting.
 *
 * Returns:
 * - `setting`: the setting as given (sanitized)
 * - `level`: the effective level name, `"model_default"` when nothing is chosen,
 *   or `"none"` for a model without a thinking mode
 * - `send`: the `reasoning_effort` value, or `null` to send nothing
 * - `known`: whether the model is in the table
 * - `reasoning`: `true`, `false` (no thinking mode) or `null` (unknown)
 * - `defaultLevel`: what the model does when nothing is sent (`null` if unknown)
 * - `fellBack`: the chosen level does not exist for this model; Recommended was used
 */
export function resolveThinking(model, thinkingLevel) {
  const setting = sanitizeThinkingLevel(thinkingLevel);
  const entry = lookupModel(model);

  if (entry && entry.reasoning === false) {
    return { setting, level: "none", send: null, known: true, reasoning: false, defaultLevel: null, fellBack: false };
  }

  const known = Boolean(entry);
  const levels = known ? entry.levels : GENERIC_LEVELS;
  const defaultLevel = known ? entry.defaultLevel ?? null : null;
  const base = { setting, known, reasoning: known ? true : null, defaultLevel, fellBack: false };
  const modelDefault = { ...base, level: THINKING_MODEL_DEFAULT, send: null };

  if (setting === THINKING_MODEL_DEFAULT) return modelDefault;

  const pick = (level, fellBack = false) => ({ ...base, level, send: levels[level] ?? null, fellBack });

  if (setting === THINKING_RECOMMENDED) {
    // An unknown model keeps its own default: sending a level it might reject is
    // worse than thinking a bit longer.
    return known ? pick(entry.recommended) : modelDefault;
  }
  if (Object.hasOwn(levels, setting)) return pick(setting);
  return known ? pick(entry.recommended, true) : { ...modelDefault, fellBack: true };
}

/** "Low", "Max (model default)", "" when there is nothing worth showing. */
export function describeThinking(resolved) {
  if (!resolved || resolved.reasoning === false) return "";
  if (resolved.level === THINKING_MODEL_DEFAULT) {
    return resolved.defaultLevel
      ? `${THINKING_LEVEL_LABELS[resolved.defaultLevel]} (model default)`
      : "";
  }
  return THINKING_LEVEL_LABELS[resolved.level] || resolved.level;
}

/**
 * The choices for the Settings dropdown: `[{ value, label }]`.
 * A model without a thinking mode gets a single "not applicable" entry.
 */
export function thinkingOptions(model) {
  const entry = lookupModel(model);
  if (entry && entry.reasoning === false) {
    return [{ value: THINKING_RECOMMENDED, label: "No thinking mode" }];
  }
  const levels = entry ? entry.levels : GENERIC_LEVELS;
  // The level comes first ("Low (recommended)"): it is what the choice means.
  const recommended = entry ? THINKING_LEVEL_LABELS[entry.recommended] : "Model default";
  const modelDefault = entry?.defaultLevel
    ? `${THINKING_LEVEL_LABELS[entry.defaultLevel]} (model default)`
    : "Model default";
  return [
    { value: THINKING_RECOMMENDED, label: `${recommended} (recommended)` },
    { value: THINKING_MODEL_DEFAULT, label: modelDefault },
    ...orderedLevels(levels).map((level) => ({ value: level, label: THINKING_LEVEL_LABELS[level] })),
  ];
}

/** One sentence about the model's thinking, for the Settings help text. */
export function describeModelThinking(model) {
  const entry = lookupModel(model);
  if (!entry) {
    return "This model is not in the built-in list. Recommended sends no thinking level, so the model uses its own default. If a chosen level is rejected, the request is sent again without it.";
  }
  if (entry.reasoning === false) return "This model has no thinking mode.";
  const parts = [];
  if (entry.defaultLevel === "off") parts.push("Without a level this model does not think.");
  else if (entry.defaultLevel) parts.push(`Without a level this model thinks at "${THINKING_LEVEL_LABELS[entry.defaultLevel]}".`);
  else parts.push("Its default thinking level is not known.");
  parts.push(entry.recommended === "off"
    ? "Spelling and grammar need no thinking, and it is fastest off."
    : `Less thinking is faster; spelling and grammar rarely need more than "${THINKING_LEVEL_LABELS[entry.recommended]}".`);
  return parts.join(" ");
}

/**
 * The key under which request durations are remembered: the model, plus the level
 * sent, because thinking changes how long a request takes.
 */
export function timingModelKey(model, sent) {
  const id = typeof model === "string" ? model.trim() : "";
  return sent ? `${id}#${sent}` : id;
}
