import test from "node:test";
import assert from "node:assert/strict";

import "../extension/compose/compose-utils.js";

const {
  extractEditableContent,
  formatSkippedNotice,
  matchIssuesToText,
  resolveDomEndpoints,
  applyIssuesToString,
  countWords,
} = globalThis.__aiProofreaderComposeUtils;

function createText(value) {
  return { nodeType: 3, nodeValue: value };
}

function createEl(tagName, { className = "", attrs = {}, children = [] } = {}) {
  return {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    className,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    childNodes: children,
  };
}

test("extractEditableContent skips blockquotes, cite prefixes, signatures, and reports skipped regions", () => {
  const t1 = createText("Hi Alice,");
  const t2 = createText("I will recieve the files tommorow.");
  const tQuote = createText("This is quoted old text with typpo.");
  const tSig = createText("Best, Bob");

  const body = createEl("body", {
    children: [
      createEl("p", { children: [t1] }),
      createEl("p", { children: [t2] }),
      createEl("div", { className: "moz-cite-prefix", children: [createText("On Mon, Alice wrote:")] }),
      createEl("blockquote", { children: [tQuote] }),
      createEl("div", { className: "moz-signature", children: [tSig] }),
    ],
  });

  const extracted = extractEditableContent(body, { isPlainText: false });
  assert.equal(extracted.text, "Hi Alice,\nI will recieve the files tommorow.\n");
  assert.equal(extracted.segments.length, 2);
  assert.equal(extracted.segments[0].node, t1);
  assert.equal(extracted.segments[1].node, t2);
  assert.deepEqual(extracted.skipped, { quotes: true, signature: true, forwarded: false });
  assert.equal(formatSkippedNotice(extracted.skipped), "Skipped quoted text and signature");
});

test("HTML mode keeps '--' separator lines and lines starting with '>' instead of truncating", () => {
  const p1 = createText("Agenda for Monday");
  const p2 = createText("--");
  const p3 = createText("Teh budget numbers are attached.");
  const p4 = createText("> 50% growth expected");

  const body = createEl("body", {
    children: [
      createEl("p", { children: [p1] }),
      createEl("p", { children: [p2] }),
      createEl("p", { children: [p3] }),
      createEl("p", { children: [p4] }),
    ],
  });

  const extracted = extractEditableContent(body, { isPlainText: false });
  assert.equal(
    extracted.text,
    "Agenda for Monday\n--\nTeh budget numbers are attached.\n> 50% growth expected\n",
  );
  assert.deepEqual(extracted.skipped, { quotes: false, signature: false, forwarded: false });
  assert.equal(formatSkippedNotice(extracted.skipped), "");
});

test("plain-text mode strips '>' quoted lines and '-- ' signature delimiter, while keeping bare '--'", () => {
  const plainNode = createText(
    "Helo team,\n--\nSee my reply below.\n> Old quoted typpo\n-- \nSent from Thunderbird\n",
  );
  const body = createEl("body", { children: [plainNode] });

  const extracted = extractEditableContent(body, { isPlainText: true });
  assert.equal(extracted.text, "Helo team,\n--\nSee my reply below.\n");
  assert.doesNotMatch(extracted.text, /Old quoted/);
  assert.doesNotMatch(extracted.text, /Sent from Thunderbird/);
  assert.deepEqual(extracted.skipped, { quotes: true, signature: true, forwarded: false });

  const matches = matchIssuesToText(extracted.text, [
    { id: "1", original: "Helo", replacement: "Hello", category: "spelling", reason: "Typo" },
  ]);
  assert.equal(matches.length, 1);
  const endpoints = resolveDomEndpoints(extracted.segments, matches[0].start, matches[0].end);
  assert.equal(endpoints.startNode, plainNode);
  assert.equal(endpoints.startOffset, 0);
  assert.equal(endpoints.endOffset, 4);
});

test("matchIssuesToText disambiguates duplicate occurrences using context and handles NBSP", () => {
  const text = "Their car is fast.\u00A0Their going to the park.";
  const matched = matchIssuesToText(text, [
    {
      id: "body-1",
      original: "Their",
      replacement: "They're",
      category: "grammar",
      reason: "Use contraction They're.",
      contextBefore: "is fast. ",
      contextAfter: " going to",
    },
  ]);

  assert.equal(matched.length, 1);
  assert.equal(matched[0].start, 19);
  assert.equal(matched[0].end, 24);
  assert.equal(text.slice(matched[0].start, matched[0].end), "Their");
});

test("applyIssuesToString applies multiple subject corrections from end to start", () => {
  const subject = "Urgnet: Meetng notes";
  const matched = matchIssuesToText(subject, [
    { id: "s1", original: "Urgnet", replacement: "Urgent", category: "spelling", reason: "Typo" },
    { id: "s2", original: "Meetng", replacement: "Meeting", category: "spelling", reason: "Typo" },
  ]);
  assert.equal(applyIssuesToString(subject, matched), "Urgent: Meeting notes");
  assert.equal(countWords("Urgent: Meeting notes"), 3);
});

test("skipped words are counted per kind: reply quote, inline forward, signature", () => {
  const body = createEl("body", {
    children: [
      createEl("p", { children: [createText("Thanks, see below.")] }),
      createEl("div", { className: "moz-cite-prefix", children: [createText("On Mon, Alice wrote:")] }),
      createEl("blockquote", { children: [createEl("p", { children: [createText("Can you send teh report?")] })] }),
      createEl("div", {
        className: "moz-forward-container",
        children: [createText("-------- Forwarded Message --------"), createEl("p", { children: [createText("Budget is final now.")] })],
      }),
      createEl("div", { className: "moz-signature", children: [createText("-- "), createText("Bob Example")] }),
    ],
  });
  const extracted = extractEditableContent(body);
  assert.equal(extracted.text, "Thanks, see below.\n");
  // "On Mon, Alice wrote:" (4) + "Can you send teh report?" (5)
  // forward: "--------", "Forwarded", "Message", "--------" + 4 words
  assert.deepEqual(extracted.skippedWords, { quotes: 9, forwarded: 8, signature: 3 });
  assert.equal(extracted.includedQuoted, false);
});

test("Include keeps quoted and forwarded text but never the signature", () => {
  const quoteText = createText("Can you send teh report?");
  const body = createEl("body", {
    children: [
      createEl("p", { children: [createText("Thanks.")] }),
      createEl("blockquote", { children: [quoteText] }),
      createEl("div", { className: "moz-forward-container", children: [createText("Budget is final.")] }),
      createEl("div", { className: "moz-signature", children: [createText("Bob Example")] }),
    ],
  });
  const extracted = extractEditableContent(body, { includeQuoted: true });
  assert.equal(extracted.text, "Thanks.\nCan you send teh report?\nBudget is final.\n");
  assert.ok(extracted.segments.some((seg) => seg.node === quoteText), "quoted text can be highlighted");
  assert.deepEqual(extracted.skippedWords, { quotes: 0, forwarded: 0, signature: 2 });
  assert.equal(extracted.skipped.quotes, false);
  assert.equal(extracted.includedQuoted, true);
});

test("plain text: quoted lines and the signature are counted, and Include keeps the quoted lines", () => {
  const text = createText("My answer.\n> Old question with teh typo\n> second line\n-- \nBob Example\nPhone 123");
  const body = createEl("body", { children: [text] });

  const skipped = extractEditableContent(body, { isPlainText: true });
  assert.equal(skipped.text, "My answer.\n");
  assert.deepEqual(skipped.skippedWords, { quotes: 7, forwarded: 0, signature: 4 });

  const included = extractEditableContent(body, { isPlainText: true, includeQuoted: true });
  assert.equal(included.text, "My answer.\n> Old question with teh typo\n> second line\n");
  assert.equal(included.skippedWords.quotes, 0);
  assert.equal(included.skippedWords.signature, 4);
});

test("a selection ignores Include and skips nothing", () => {
  const t = createText("Selected words here.");
  const body = createEl("body", { children: [createEl("blockquote", { children: [t] })] });
  const range = { startContainer: t, startOffset: 0, endContainer: t, endOffset: 8, intersectsNode: (n) => n === t };
  const extracted = extractEditableContent(body, { selectionRange: range, includeQuoted: true });
  assert.equal(extracted.text, "Selected");
  assert.equal(extracted.includedQuoted, false);
  assert.deepEqual(extracted.skippedWords, { quotes: 0, signature: 0, forwarded: 0 });
});
