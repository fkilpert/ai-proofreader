import test from "node:test";
import assert from "node:assert/strict";

import {
  lookupModel,
  resolveThinking,
  describeThinking,
  thinkingOptions,
  sanitizeThinkingLevel,
  timingModelKey,
} from "../extension/lib/models.js";
import { sanitizeSettings } from "../extension/lib/storage.js";

const sent = (model, level) => resolveThinking(model, level).send;

test("Recommended sends the lowest level each model allows", () => {
  assert.equal(sent("glm-5.3", "recommended"), "low");
  assert.equal(sent("glm-5.3-flash", "recommended"), "low");
  assert.equal(sent("deepseek-v4.1-flash-1017", "recommended"), "low");
  assert.equal(sent("mistral-large-4-1t-a52b", "recommended"), "low");
  assert.equal(sent("openai-gpt-oss-120b", "recommended"), "low");
  // Off by sending "none"
  assert.equal(sent("qwen3.8-27b", "recommended"), "none");
  assert.equal(sent("qwen3.5-397b-a17b", "recommended"), "none");
  assert.equal(sent("deepseek-v4-flash-0731", "recommended"), "none"); // thinks without a level
  // Off by sending nothing: these models do not think without a level
  assert.equal(sent("mistral-medium-3.5-128b", "recommended"), null);
  assert.equal(sent("gemma-4-31b-it", "recommended"), null);
  assert.equal(resolveThinking("glm-5.3", "recommended").level, "low");
});

test("Model default sends nothing; a level the model accepts is sent as is", () => {
  assert.equal(sent("glm-5.3", "model_default"), null);
  assert.equal(sent("glm-5.3", "high"), "high");
  assert.equal(sent("qwen3.8-27b", "xhigh"), "xhigh");
  // Binary Qwen: "on" is the model's default, so nothing is sent
  assert.equal(sent("qwen3.5-122b-a10b", "on"), null);
  // Gemma: any level other than none switches thinking on
  assert.equal(sent("gemma-4-31b-it", "on"), "low");
});

test("a level the model does not have falls back to Recommended", () => {
  const r = resolveThinking("qwen3.8-27b", "high"); // high → HTTP 400 on this model
  assert.equal(r.send, "none");
  assert.equal(r.fellBack, true);
});

test("models without a thinking mode never get a level", () => {
  for (const level of ["recommended", "model_default", "high", "off"]) {
    const r = resolveThinking("devstral-2-123b-instruct-2512", level);
    assert.equal(r.send, null);
    assert.equal(r.reasoning, false);
  }
  assert.deepEqual(thinkingOptions("meta-llama-3.1-8b-instruct").map((o) => o.value), ["recommended"]);
  assert.equal(describeThinking(resolveThinking("qwen3-coder-next", "recommended")), "");
});

test("unknown models keep their default unless the user picks a level", () => {
  assert.equal(sent("eurollm-22b-instruct-2512", "recommended"), null);
  assert.equal(sent("gpt-4o-mini", "model_default"), null);
  assert.equal(sent("gpt-4o-mini", "off"), "none");
  assert.equal(sent("gpt-4o-mini", "medium"), "medium");
  assert.deepEqual(
    thinkingOptions("gpt-4o-mini").map((o) => o.value),
    ["recommended", "model_default", "off", "low", "medium", "high"],
  );
});

test("lookup ignores case and a provider prefix", () => {
  assert.ok(lookupModel("GLM-5.3"));
  assert.ok(lookupModel("saia/glm-5.3"));
  assert.equal(lookupModel("glm-5"), null);
  assert.equal(lookupModel(""), null);
});

test("the dropdown lists levels in order with the model's default named", () => {
  const options = thinkingOptions("glm-5.3");
  assert.deepEqual(options.map((o) => o.value), ["recommended", "model_default", "low", "high", "max"]);
  // The level first, what kind of choice it is second
  assert.equal(options[0].label, "Low (recommended)");
  assert.equal(options[1].label, "Max (model default)");

  // A model not in the table: no known levels behind either choice
  const unknown = thinkingOptions("some-new-model");
  assert.equal(unknown[0].label, "Model default (recommended)");
  assert.equal(unknown[1].label, "Model default");
});

test("labels for the bar", () => {
  assert.equal(describeThinking(resolveThinking("glm-5.3", "recommended")), "Low");
  assert.equal(describeThinking(resolveThinking("glm-5.3", "model_default")), "Max (model default)");
  assert.equal(describeThinking(resolveThinking("qwen3.8-27b", "recommended")), "Off");
  assert.equal(describeThinking(resolveThinking("gpt-4o-mini", "recommended")), "");
});

test("the setting defaults to Recommended and rejects unknown values", () => {
  assert.equal(sanitizeSettings({}).thinkingLevel, "recommended");
  assert.equal(sanitizeSettings({ thinkingLevel: "max" }).thinkingLevel, "max");
  assert.equal(sanitizeThinkingLevel("turbo"), "recommended");
});

test("time estimates are kept per thinking level", () => {
  assert.equal(timingModelKey("glm-5.3", "low"), "glm-5.3#low");
  assert.equal(timingModelKey("glm-5.3", null), "glm-5.3");
});
