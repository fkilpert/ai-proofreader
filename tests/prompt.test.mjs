import test from "node:test";
import assert from "node:assert/strict";

import { buildProofreadMessages } from "../extension/lib/prompt.js";

test("buildProofreadMessages includes subject when full email checked", () => {
  const msgs = buildProofreadMessages({
    subject: "Meetng tommorow",
    body: "Helo world",
    isSelectionOnly: false,
    settings: {
      includeStyleSuggestions: false,
      emailLanguage: "auto",
      explanationLanguage: "match_email",
      personalIgnoreList: ["Okonkwo", "Thunderbird"],
      customInstructions: "Use formal German Sie.",
    },
    uiLanguage: "de",
  });

  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "system");
  assert.equal(msgs[1].role, "user");

  assert.match(msgs[0].content, /ONLY objective spelling, grammar/i);
  assert.match(msgs[0].content, /Automatically detect the language/i);
  assert.match(msgs[0].content, /"Okonkwo"/);
  assert.match(msgs[0].content, /Use formal German Sie\./);
  assert.match(msgs[1].content, /=== SUBJECT ===/);
  assert.match(msgs[1].content, /Meetng tommorow/);
  assert.match(msgs[1].content, /Helo world/);
});

test("buildProofreadMessages skips subject when selection-only and includes style when enabled", () => {
  const msgs = buildProofreadMessages({
    subject: "Ignored subject",
    body: "Selected excerpt",
    isSelectionOnly: true,
    settings: {
      includeStyleSuggestions: true,
      emailLanguage: "English (UK)",
      explanationLanguage: "ui",
    },
    uiLanguage: "en-GB",
  });

  assert.match(msgs[0].content, /style\/clarity improvements/i);
  assert.match(msgs[0].content, /English \(UK\)/);
  assert.match(msgs[0].content, /`reason` in English \(United Kingdom\) \(en-GB\), whatever the language of the email/);
  assert.doesNotMatch(msgs[1].content, /=== SUBJECT ===/);
  assert.match(msgs[1].content, /ONLY the selected email excerpt/i);
});

test("the UI language goes into the prompt as a name, with the code as a fallback", async () => {
  const { languageName } = await import("../extension/lib/prompt.js");
  assert.equal(languageName("de"), "German (de)");
  assert.equal(languageName("fr-CA"), "French (Canada) (fr-CA)");
  assert.equal(languageName(""), "English (en)");
  assert.equal(languageName("not a code!"), "not a code!");
});
