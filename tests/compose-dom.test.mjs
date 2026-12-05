import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = dirname(fileURLToPath(import.meta.url));
const utilsSource = readFileSync(resolve(__dirname, "../extension/compose/compose-utils.js"), "utf8");
const composeSource = readFileSync(resolve(__dirname, "../extension/compose/compose.js"), "utf8");

/**
 * Lightweight, spec-faithful DOM + Range + Selection + ShadowDOM harness
 * used when jsdom is not installed, while using real jsdom automatically if present.
 */
function createMiniDom() {
  class MiniNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentNode || cur.host || null;
      }
      return false;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        this.appendChild(typeof n === "string" ? doc.createTextNode(n) : n);
      }
    }
    insertBefore(child, refNode) {
      if (!refNode) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(refNode);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      if (this.nodeType === 3) {
        this.nodeValue = String(val);
        return;
      }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (val !== "" && val !== null && val !== undefined) {
        this.appendChild(doc.createTextNode(String(val)));
      }
    }
  }

  class MiniText extends MiniNode {
    constructor(val) {
      super(3);
      this.nodeValue = String(val);
    }
    splitText(offset) {
      const rest = this.nodeValue.slice(offset);
      this.nodeValue = this.nodeValue.slice(0, offset);
      const next = new MiniText(rest);
      if (this.parentNode) {
        const idx = this.parentNode.childNodes.indexOf(this);
        this.parentNode.insertBefore(next, this.parentNode.childNodes[idx + 1] || null);
      }
      return next;
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName) {
      super(1);
      this.tagName = tagName.toUpperCase();
      this.attributes = new Map();
      this.dataset = {};
      this.style = { cssText: "" };
      this._listeners = new Map();
      this.shadowRoot = null;
      this.disabled = false;
      this.title = "";
    }
    get className() {
      return this.attributes.get("class") || "";
    }
    set className(val) {
      this.attributes.set("class", String(val));
    }
    get classList() {
      const self = this;
      return {
        add(...cls) {
          const set = new Set(self.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          self.className = Array.from(set).join(" ");
        },
        remove(...cls) {
          const set = new Set(self.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          self.className = Array.from(set).join(" ");
        },
        contains(c) {
          return self.className.split(/\s+/).includes(c);
        },
        toggle(c, force) {
          const has = this.contains(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.add(c);
          else this.remove(c);
          return next;
        },
      };
    }
    setAttribute(name, val) {
      this.attributes.set(name, String(val));
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(val);
      }
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    attachShadow() {
      const sr = new MiniElement("#shadow-root");
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(evt) {
      const list = this._listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
    }
    click() {
      this.dispatchEvent({ type: "click", stopPropagation() {}, preventDefault() {} });
    }
    focus() {
      doc.activeElement = this;
    }
    scrollIntoView() {}
    getBoundingClientRect() {
      return { left: 20, top: 80, right: 120, bottom: 100, width: 100, height: 20 };
    }
    querySelectorAll(selector) {
      // Simple selectors, joined by the descendant combinator (a space)
      const [first, ...rest] = selector.trim().split(/\s+/);
      const out = [];
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.nodeType === 1) {
            if (matchesSimpleSelector(c, first)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      if (rest.length === 0) return out;
      const found = new Set(out.flatMap((el) => el.querySelectorAll(rest.join(" "))));
      return [...found];
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function matchesSimpleSelector(el, selector) {
    if (selector === "[data-ai-proofreader-ui]") {
      return el.getAttribute("data-ai-proofreader-ui") !== null;
    }
    const attrMatch = selector.match(/^\.([\w-]+)\[([\w-]+)="([^"]+)"\]$/);
    if (attrMatch) {
      const [, cls, attr, val] = attrMatch;
      const camel = attr.startsWith("data-")
        ? attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        : null;
      const actual = el.getAttribute(attr) ?? (camel ? el.dataset[camel] : null);
      return el.classList.contains(cls) && actual === val;
    }
    if (selector.startsWith(".")) {
      return el.classList.contains(selector.slice(1));
    }
    return el.tagName === selector.toUpperCase();
  }

  function collectTextNodes(root) {
    const list = [];
    const walk = (n) => {
      if (n.nodeType === 3) list.push(n);
      else for (const c of n.childNodes) walk(c);
    };
    walk(root);
    return list;
  }

  class MiniRange {
    constructor() {
      this.startContainer = null;
      this.startOffset = 0;
      this.endContainer = null;
      this.endOffset = 0;
    }
    setStart(node, offset) {
      this.startContainer = node;
      this.startOffset = offset;
    }
    setEnd(node, offset) {
      this.endContainer = node;
      this.endOffset = offset;
    }
    collapse(toStart) {
      if (toStart) {
        this.endContainer = this.startContainer;
        this.endOffset = this.startOffset;
      } else {
        this.startContainer = this.endContainer;
        this.startOffset = this.endOffset;
      }
    }
    get collapsed() {
      return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
    }
    get commonAncestorContainer() {
      if (this.startContainer === this.endContainer) return this.startContainer;
      let cur = this.startContainer;
      while (cur) {
        if (cur.contains(this.endContainer)) return cur;
        cur = cur.parentNode;
      }
      return doc.body;
    }
    intersectsNode(node) {
      const all = collectTextNodes(doc.body);
      const startIdx = all.indexOf(this.startContainer);
      const endIdx = all.indexOf(this.endContainer);
      const idx = all.indexOf(node);
      if (startIdx === -1 || endIdx === -1 || idx === -1) return false;
      return idx >= startIdx && idx <= endIdx;
    }
    toString() {
      if (!this.startContainer || !this.endContainer) return "";
      if (this.startContainer === this.endContainer && this.startContainer.nodeType === 3) {
        return this.startContainer.nodeValue.slice(this.startOffset, this.endOffset);
      }
      const all = collectTextNodes(doc.body);
      const sIdx = all.indexOf(this.startContainer);
      const eIdx = all.indexOf(this.endContainer);
      if (sIdx === -1 || eIdx === -1 || eIdx < sIdx) return "";
      let out = "";
      for (let i = sIdx; i <= eIdx; i++) {
        const n = all[i];
        const from = i === sIdx ? this.startOffset : 0;
        const to = i === eIdx ? this.endOffset : n.nodeValue.length;
        out += n.nodeValue.slice(from, to);
      }
      return out;
    }
    deleteContents() {
      if (this.startContainer === this.endContainer && this.startContainer.nodeType === 3) {
        const t = this.startContainer;
        t.nodeValue = t.nodeValue.slice(0, this.startOffset) + t.nodeValue.slice(this.endOffset);
        this.endOffset = this.startOffset;
        return;
      }
      const all = collectTextNodes(doc.body);
      const sIdx = all.indexOf(this.startContainer);
      const eIdx = all.indexOf(this.endContainer);
      for (let i = sIdx; i <= eIdx; i++) {
        const n = all[i];
        if (i === sIdx) n.nodeValue = n.nodeValue.slice(0, this.startOffset);
        else if (i === eIdx) n.nodeValue = n.nodeValue.slice(this.endOffset);
        else n.nodeValue = "";
      }
      this.endContainer = this.startContainer;
      this.endOffset = this.startOffset;
    }
    insertNode(node) {
      if (this.startContainer.nodeType === 3) {
        const after = this.startContainer.splitText(this.startOffset);
        this.startContainer.parentNode.insertBefore(node, after);
      }
    }
    compareBoundaryPoints(_how, other) {
      const all = collectTextNodes(doc.body);
      const aIdx = all.indexOf(this.startContainer);
      const bIdx = all.indexOf(other.startContainer);
      if (aIdx !== bIdx) return aIdx - bIdx;
      return this.startOffset - other.startOffset;
    }
    getClientRects() {
      return [{ left: 30, top: 100, right: 90, bottom: 118, width: 60, height: 18 }];
    }
    getBoundingClientRect() {
      return this.getClientRects()[0];
    }
  }

  let currentRange = null;
  const selection = {
    get rangeCount() {
      return currentRange ? 1 : 0;
    },
    get isCollapsed() {
      return !currentRange || currentRange.collapsed;
    },
    getRangeAt(i) {
      if (i !== 0 || !currentRange) throw new Error("No range");
      return currentRange;
    },
    removeAllRanges() {
      currentRange = null;
    },
    addRange(r) {
      currentRange = r;
    },
    collapseToEnd() {
      if (currentRange) currentRange.collapse(false);
    },
  };

  const docListeners = new Map();
  const doc = {
    documentElement: null,
    body: null,
    activeElement: null,
    createElement: (tag) => new MiniElement(tag),
    createTextNode: (val) => new MiniText(val),
    createRange: () => new MiniRange(),
    querySelectorAll: (sel) => doc.documentElement.querySelectorAll(sel),
    querySelector: (sel) => doc.documentElement.querySelector(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of docListeners.get(evt.type) || []) fn(evt);
    },
    execCommand(cmd, _showUI, value) {
      if (cmd !== "insertText" || !currentRange) return false;
      currentRange.deleteContents();
      if (value) {
        currentRange.insertNode(doc.createTextNode(value));
      }
      return true;
    },
  };

  doc.documentElement = new MiniElement("html");
  doc.body = new MiniElement("body");
  doc.documentElement.appendChild(doc.body);

  const winListeners = new Map();
  const win = {
    document: doc,
    innerWidth: 1024,
    innerHeight: 768,
    Range: MiniRange,
    getSelection: () => selection,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    setTimeout,
    clearTimeout,
  };

  return { window: win, document: doc, Range: MiniRange };
}

/**
 * Timers for the compose script that never keep the test process alive (a
 * keep-alive interval or watchdog left running would otherwise hang the run), and
 * that report how many are still active so tests can assert they were stopped.
 */
function createTrackedTimers() {
  // id -> { fn, ms }
  const activeIntervals = new Map();
  const activeTimeouts = new Map();
  return {
    activeIntervalCount: () => activeIntervals.size,
    activeTimeoutCount: () => activeTimeouts.size,
    /** Run every active interval callback with exactly this period once, now. */
    runIntervals(ms) {
      for (const { fn, ms: period } of [...activeIntervals.values()]) {
        if (ms === undefined || period === ms) fn();
      }
    },
    /** Fire, now, every pending timeout scheduled at least `minMs` ahead. */
    runTimeouts(minMs = 0) {
      for (const [id, { fn, ms }] of [...activeTimeouts.entries()]) {
        if (ms < minMs) continue;
        activeTimeouts.delete(id);
        clearTimeout(id);
        fn();
      }
    },
    setInterval(fn, ms, ...args) {
      const id = setInterval(fn, ms, ...args);
      id.unref?.();
      activeIntervals.set(id, { fn: () => fn(...args), ms });
      return id;
    },
    clearInterval(id) {
      activeIntervals.delete(id);
      clearInterval(id);
    },
    setTimeout(fn, ms, ...args) {
      const id = setTimeout(() => {
        activeTimeouts.delete(id);
        fn(...args);
      }, ms);
      id.unref?.();
      activeTimeouts.set(id, { fn: () => fn(...args), ms: Number(ms) || 0 });
      return id;
    },
    clearTimeout(id) {
      activeTimeouts.delete(id);
      clearTimeout(id);
    },
  };
}

async function createComposeTestHarness(onRuntimeMessage = async () => ({ ok: true })) {
  const dom = createMiniDom();
  const timers = createTrackedTimers();
  let messageListener = null;
  let storageListener = null;
  const highlightsMap = new Map();
  const clipboardWrites = [];

  class FakeHighlight {
    constructor(...ranges) {
      this.ranges = ranges;
    }
  }

  const sandbox = {
    window: dom.window,
    document: dom.document,
    Range: dom.Range,
    CSS: {
      highlights: highlightsMap,
      escape: (s) => String(s),
    },
    Highlight: FakeHighlight,
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    navigator: {
      clipboard: {
        writeText: async (text) => {
          clipboardWrites.push(text);
        },
      },
    },
    browser: {
      runtime: {
        onMessage: {
          addListener(fn) {
            messageListener = fn;
          },
        },
        sendMessage: (msg) => Promise.resolve(onRuntimeMessage(msg)),
      },
      storage: {
        onChanged: {
          addListener(fn) {
            storageListener = fn;
          },
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  dom.window.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(utilsSource, ctx);

  return {
    dom,
    highlightsMap,
    timers,
    clipboardWrites,
    bootCompose() {
      vm.runInContext(composeSource, ctx);
    },
    async send(message) {
      return messageListener(message);
    },
    changeSettings(newValue, oldValue) {
      storageListener({ aiProofreaderSettings: { newValue, oldValue } }, "local");
    },
  };
}

test("compose script scrubs stale draft placeholder on boot and keeps DOM clean after CLEAR_ALL", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;

  // Simulate a reopened draft where Thunderbird previously saved the overlay div inside <body>
  const stale = document.createElement("div");
  stale.setAttribute("data-ai-proofreader-ui", "true");
  document.body.appendChild(stale);
  assert.equal(document.querySelectorAll("[data-ai-proofreader-ui]").length, 1);

  harness.bootCompose();
  assert.equal(document.querySelectorAll("[data-ai-proofreader-ui]").length, 0);

  // Showing an info bar mounts the host; CLEAR_ALL unmounts it completely
  await harness.send({ type: "SHOW_INFO", message: "Nothing to proofread." });
  assert.equal(document.querySelectorAll("[data-ai-proofreader-ui]").length, 1);

  await harness.send({ type: "CLEAR_ALL" });
  assert.equal(document.querySelectorAll("[data-ai-proofreader-ui]").length, 0);
});

test("compose extraction handles <br>, inline formatting (<b>), NBSP, and scope:'full' ignoring selection", async () => {
  const harness = await createComposeTestHarness();
  const { document, window } = harness.dom;

  const p1 = document.createElement("p");
  const t1 = document.createTextNode("Helo\u00A0");
  const bold = document.createElement("b");
  const tBold = document.createTextNode("wrld");
  bold.appendChild(tBold);
  p1.append(t1, bold, document.createElement("br"), document.createTextNode("Second teh line."));
  document.body.appendChild(p1);

  // Select only "Second"
  const selRange = document.createRange();
  const lastText = p1.childNodes[3];
  selRange.setStart(lastText, 0);
  selRange.setEnd(lastText, 6);
  window.getSelection().addRange(selRange);

  harness.bootCompose();

  // scope: "auto" uses selection
  const autoRes = await harness.send({ type: "EXTRACT_CONTENT", scope: "auto", isPlainText: false });
  assert.equal(autoRes.isSelectionOnly, true);
  assert.equal(autoRes.text, "Second");

  // scope: "full" ignores selection and extracts entire formatted body
  const fullRes = await harness.send({ type: "EXTRACT_CONTENT", scope: "full", isPlainText: false });
  assert.equal(fullRes.isSelectionOnly, false);
  assert.equal(fullRes.text, "Helo\u00A0wrld\nSecond teh line.\n");

  // Map issues spanning formatted nodes and <br>, then apply via NEXT_SUGGESTION keyboard nav
  const showRes = await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "Helo wrld", replacement: "Hello world", category: "spelling", reason: "Typos." },
      { id: "b2", original: "teh", replacement: "the", category: "spelling", reason: "Typo." },
    ],
    modelUsed: "test-model",
    isSelectionOnly: false,
    isPlainText: false,
  });
  assert.equal(showRes.matchedBodyCount, 2);
  assert.equal(harness.highlightsMap.get("ai-proofread-spelling-bg").ranges.length, 2);

  // Trigger keyboard shortcut NEXT_SUGGESTION -> focuses replacement button in popover
  const nav1 = await harness.send({ type: "NEXT_SUGGESTION" });
  assert.equal(nav1.ok, true);
  assert.equal(nav1.issueId, "b1");
  assert.equal(document.activeElement.className, "replacement-btn");

  // Click the focused replacement button -> replaces formatted range cleanly
  document.activeElement.click();
  assert.match(document.body.textContent, /Hello world/);
  assert.match(document.body.textContent, /Second teh line\./);
});

test("Subject fix re-checks live subject and refuses to overwrite user edits", async () => {
  let liveSubject = "Urgnet: Meetng";
  let appliedSubjects = [];

  const harness = await createComposeTestHarness(async (msg) => {
    if (msg.type === "GET_SUBJECT") {
      return { ok: true, subject: liveSubject };
    }
    if (msg.type === "APPLY_SUBJECT") {
      if (msg.expectedSubject !== liveSubject) {
        return { ok: false, reason: "subject_changed", currentSubject: liveSubject };
      }
      liveSubject = msg.subject;
      appliedSubjects.push(msg.subject);
      return { ok: true, subject: liveSubject };
    }
    return { ok: true };
  });

  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("Clean body."));
  harness.bootCompose();

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "Urgnet: Meetng",
    subjectIssues: [
      { id: "s1", original: "Urgnet", replacement: "Urgent", category: "spelling", reason: "Typo." },
    ],
    bodyIssues: [],
    modelUsed: "test-model",
    isSelectionOnly: false,
    isPlainText: false,
  });

  // User manually edits subject before clicking Fix Subject
  liveSubject = "Completely rewritten subject by user";

  const host = document.querySelector("[data-ai-proofreader-ui]");
  const fixBtn = Array.from(host.shadowRoot.querySelectorAll("button")).find(
    (b) => b.textContent === "Fix Subject",
  );
  assert.ok(fixBtn);
  fixBtn.click();

  // Wait a microtask tick for async GET_SUBJECT flow
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(appliedSubjects.length, 0);
  assert.equal(liveSubject, "Completely rewritten subject by user");
});

/** The bar's own buttons (actions, – and ×), without dropdowns, list options and pills. */
function overlayButtons(document) {
  const host = document.querySelector("[data-ai-proofreader-ui]");
  if (!host) return [];
  return Array.from(host.shadowRoot.querySelectorAll("button"))
    .filter((b) => b.classList.contains("btn") || b.classList.contains("btn-icon"))
    .map((b) => b.textContent);
}

function overlayText(document) {
  const host = document.querySelector("[data-ai-proofreader-ui]");
  return host ? host.shadowRoot.textContent : "";
}

test("selection extraction adds no blank lines for <br> lines outside the selection", async () => {
  const harness = await createComposeTestHarness();
  const { document, window } = harness.dom;

  // Plain-text compose bodies are text nodes separated by <br>
  for (let i = 1; i <= 40; i++) {
    document.body.appendChild(document.createTextNode(`Line ${i} of the reply.`));
    document.body.appendChild(document.createElement("br"));
  }
  const line21 = document.body.childNodes[40];
  const range = document.createRange();
  range.setStart(line21, 0);
  range.setEnd(line21, 7);
  window.getSelection().addRange(range);

  harness.bootCompose();
  const res = await harness.send({ type: "EXTRACT_CONTENT", scope: "selection", isPlainText: true });
  assert.equal(res.isSelectionOnly, true);
  assert.equal(res.text, "Line 21");
  assert.equal(res.charCount, 7);
});

test("selection across paragraphs keeps the line break between them and maps issues after it", async () => {
  const harness = await createComposeTestHarness();
  const { document, window } = harness.dom;

  const paragraphs = ["First paragraph here.", "Second paragrph text.", "Third paragraph."].map((txt) => {
    const p = document.createElement("p");
    p.appendChild(document.createTextNode(txt));
    document.body.appendChild(p);
    return p.childNodes[0];
  });
  const range = document.createRange();
  range.setStart(paragraphs[0], 6); // "paragraph here."
  range.setEnd(paragraphs[1], 15); // "Second paragrph"
  window.getSelection().addRange(range);

  harness.bootCompose();
  const res = await harness.send({ type: "EXTRACT_CONTENT", scope: "selection", isPlainText: false });
  assert.equal(res.text, "paragraph here.\nSecond paragrph");

  const showRes = await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "paragrph", replacement: "paragraph", category: "spelling", reason: "Typo." },
    ],
    modelUsed: "test-model",
    isSelectionOnly: true,
    isPlainText: false,
  });
  assert.equal(showRes.matchedBodyCount, 1);
  const [hlRange] = harness.highlightsMap.get("ai-proofread-spelling-bg").ranges;
  assert.equal(hlRange.startContainer, paragraphs[1]);
  assert.equal(hlRange.toString(), "paragrph");
});

test("editing a highlighted word never replaces the confirm or loading bar of a newer check", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  const text = document.createTextNode("I recieve teh mail.");
  document.body.appendChild(text);
  harness.bootCompose();

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
      { id: "b2", original: "teh", replacement: "the", category: "spelling", reason: "Typo." },
    ],
    modelUsed: "test-model",
    isSelectionOnly: false,
    isPlainText: false,
  });

  // A second check against an external host shows the confirm bar
  await harness.send({
    type: "SHOW_CONFIRM",
    requestSeq: 2,
    token: "tok",
    host: "api.openai.com",
    model: "test-model",
    wordCount: 4,
    charCount: 19,
    isSelectionOnly: false,
    scope: "full",
    triggeredBySend: true,
  });
  const confirmButtons = overlayButtons(document);
  assert.ok(confirmButtons.includes("Proofread"));
  assert.ok(confirmButtons.includes("Send anyway"));

  // User fixes "teh" by hand: the stale highlight goes, the confirm bar stays
  text.nodeValue = "I recieve the mail.";
  document.dispatchEvent({ type: "input" });
  assert.deepEqual(overlayButtons(document), confirmButtons);
  assert.equal(harness.highlightsMap.get("ai-proofread-spelling-bg").ranges.length, 1);

  // Same while the check is loading
  await harness.send({ type: "SHOW_LOADING", requestSeq: 3, model: "test-model", host: "api.openai.com" });
  assert.deepEqual(overlayButtons(document), ["×"]);
  text.nodeValue = "I receive the mail.";
  document.dispatchEvent({ type: "input" });
  assert.deepEqual(overlayButtons(document), ["×"]);
  assert.match(overlayText(document), /Proofreading\s*test-model/);
  assert.equal(harness.highlightsMap.has("ai-proofread-spelling-bg"), false);
});

test("editing a highlighted word still updates the results bar when it is showing", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  const text = document.createTextNode("I recieve teh mail.");
  document.body.appendChild(text);
  harness.bootCompose();

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
      { id: "b2", original: "teh", replacement: "the", category: "spelling", reason: "Typo." },
    ],
    modelUsed: "test-model",
    isSelectionOnly: false,
    isPlainText: false,
  });
  assert.match(overlayText(document), /2 suggestions/);

  text.nodeValue = "I recieve the mail.";
  document.dispatchEvent({ type: "input" });
  assert.match(overlayText(document), /1 suggestion(?!s)/);
  assert.ok(overlayButtons(document).includes("Correct all"));
});

test("loading bar runs a stopwatch, with the estimate when there is one, and stops when results arrive", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("Hello."));
  harness.bootCompose();
  const time = () => document.querySelector("[data-ai-proofreader-ui]").shadowRoot.querySelector(".pill-metrics");

  // No history yet: the time so far only
  await harness.send({ type: "SHOW_LOADING", requestSeq: 1, model: "test-model", host: "h" });
  assert.match(time().textContent, /^0\.\d s$/);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.match(time().textContent, /^0\.[2-9] s$/, "it counts up while the request runs");

  await harness.send({
    type: "SHOW_LOADING", requestSeq: 2, model: "test-model", host: "h", estimatedMs: 12000,
  });
  assert.match(time().textContent, /^0\.\d s \/ ≈ 12 s$/);
  assert.match(time().title, /estimated from your recent requests: about 12 s/);

  await harness.send({
    type: "SHOW_LOADING", requestSeq: 3, model: "test-model", host: "h", estimatedMs: 1,
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.match(time().title, /taking longer than the estimate/);

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 3,
    subject: "",
    subjectIssues: [],
    bodyIssues: [],
    modelUsed: "test-model",
    isSelectionOnly: false,
    isPlainText: false,
  });
  assert.doesNotMatch(overlayText(document), /≈/);
  // Results end the stopwatch and the keep-alive: no interval may keep running.
  assert.equal(harness.timers.activeIntervalCount(), 0);
  await harness.send({ type: "CLEAR_ALL" });
});

test("confirm bar shows the estimated duration when there is history", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("Hello."));
  harness.bootCompose();

  const confirm = {
    type: "SHOW_CONFIRM", token: "t", host: "h", model: "m", wordCount: 1, charCount: 6, scope: "full",
  };
  await harness.send({ ...confirm, requestSeq: 1 });
  assert.doesNotMatch(overlayText(document), /≈/);

  await harness.send({ ...confirm, requestSeq: 2, estimatedMs: 75000 });
  assert.match(overlayText(document), /≈ 1:15 min/);
});

test("text marker highlight style uses its own highlight names and follows Settings changes", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("I recieve teh mail."));
  harness.bootCompose();

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
      { id: "b2", original: "teh", replacement: "the", category: "grammar", reason: "Typo." },
    ],
    modelUsed: "m",
    highlightStyle: "background",
    isSelectionOnly: false,
    isPlainText: false,
  });
  assert.deepEqual(
    [...harness.highlightsMap.keys()].sort(),
    ["ai-proofread-grammar-bg", "ai-proofread-spelling-bg"],
  );
  const host = document.querySelector("[data-ai-proofreader-ui]");
  assert.equal(host.getAttribute("data-highlight-style"), "background");

  // Switching back in Settings restyles the highlights already showing
  harness.changeSettings({ highlightStyle: "underline" });
  assert.deepEqual(
    [...harness.highlightsMap.keys()].sort(),
    ["ai-proofread-grammar", "ai-proofread-spelling"],
  );
  assert.equal(host.getAttribute("data-highlight-style"), "underline");
});

test("hover popover stays open once the pointer reaches it until the user closes it", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("I recieve mail."));
  harness.bootCompose();

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
    ],
    modelUsed: "m",
    isSelectionOnly: false,
    isPlainText: false,
  });

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const host = document.querySelector("[data-ai-proofreader-ui]");
  const popover = host.shadowRoot.childNodes.find((n) => n.className?.includes("popover"));
  const isOpen = () => !popover.classList.contains("hidden");
  const move = (x, y, path = [document]) =>
    document.dispatchEvent({ type: "mousemove", clientX: x, clientY: y, composedPath: () => path });

  // Hovering the highlighted word opens the popover
  move(50, 110);
  await wait(150);
  assert.equal(isOpen(), true);

  // Leaving the word, then moving around inside the popover keeps it open
  move(50, 140);
  popover.dispatchEvent({ type: "mouseenter" });
  for (let i = 0; i < 6; i += 1) {
    move(60 + i, 150, [popover, host, document]);
    await wait(120);
  }
  assert.equal(isOpen(), true);

  // Having reached it, the user is working with it: leaving no longer closes it
  popover.dispatchEvent({ type: "mouseleave" });
  move(500, 500);
  await wait(600);
  assert.equal(isOpen(), true);

  // Only an explicit action closes it
  document.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  assert.equal(isOpen(), false);
});

test("hover popover pins on pointer movement over it even without a mouseenter event", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("I recieve mail."));
  harness.bootCompose();

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
    ],
    modelUsed: "m",
    isSelectionOnly: false,
    isPlainText: false,
  });

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const host = document.querySelector("[data-ai-proofreader-ui]");
  const popover = host.shadowRoot.childNodes.find((n) => n.className?.includes("popover"));
  const isOpen = () => !popover.classList.contains("hidden");
  const move = (x, y, path = [document]) =>
    document.dispatchEvent({ type: "mousemove", clientX: x, clientY: y, composedPath: () => path });

  move(50, 110);
  await wait(150);
  move(50, 123);
  move(55, 130, [popover, host, document]);
  // Resting on a button shows its tooltip; the pointer may be reported as gone
  popover.dispatchEvent({ type: "mouseleave" });
  move(500, 500);
  await wait(900);
  assert.equal(isOpen(), true);
});

test("hover popover still closes when the pointer leaves the word without reaching it", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("I recieve mail."));
  harness.bootCompose();

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
    ],
    modelUsed: "m",
    isSelectionOnly: false,
    isPlainText: false,
  });

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const host = document.querySelector("[data-ai-proofreader-ui]");
  const popover = host.shadowRoot.childNodes.find((n) => n.className?.includes("popover"));
  const isOpen = () => !popover.classList.contains("hidden");
  const move = (x, y) =>
    document.dispatchEvent({ type: "mousemove", clientX: x, clientY: y, composedPath: () => [document] });

  move(50, 110);
  await wait(150);
  assert.equal(isOpen(), true);
  move(500, 20);
  await wait(700);
  assert.equal(isOpen(), false);
});

test("hover popover stays open when the pointer moves onto it and then rests there", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("I recieve mail."));
  harness.bootCompose();

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [
      { id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
    ],
    modelUsed: "m",
    isSelectionOnly: false,
    isPlainText: false,
  });

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const host = document.querySelector("[data-ai-proofreader-ui]");
  const popover = host.shadowRoot.childNodes.find((n) => n.className?.includes("popover"));
  const isOpen = () => !popover.classList.contains("hidden");
  const move = (x, y, path = [document]) =>
    document.dispatchEvent({ type: "mousemove", clientX: x, clientY: y, composedPath: () => path });

  move(50, 110);
  await wait(150);
  assert.equal(isOpen(), true);

  // Pointer crosses the gap below the word and enters the popover within the
  // hover-check delay, then rests on a button without moving any further.
  move(50, 123);
  popover.dispatchEvent({ type: "mouseenter" });
  await wait(900);
  assert.equal(isOpen(), true);
});

/* --------------------------------------------------------------------------
 * Phase 1: keep-alive, lost contact, error bar, model tag
 * ----------------------------------------------------------------------- */

function overlayButtonElements(document) {
  const host = document.querySelector("[data-ai-proofreader-ui]");
  return host ? host.shadowRoot.querySelectorAll("button") : [];
}

function findButton(document, text) {
  return overlayButtonElements(document).find((b) => b.textContent === text) || null;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Open a model or effort dropdown and click one of its options, like a user. */
function pickOption(trigger, value) {
  trigger.click();
  const option = trigger.parentNode.querySelector(`.dd-option[data-value="${value}"]`);
  assert.ok(option, `option ${value} is listed`);
  option.click();
}

/** The option values a dropdown lists when opened (closed again afterwards). */
function listedOptions(trigger) {
  trigger.click();
  const values = trigger.parentNode.querySelectorAll(".dd-option")
    .filter((o) => o.getAttribute("data-action") !== "footer")
    .map((o) => o.getAttribute("data-value"));
  trigger.click();
  return values;
}

async function bootWithMessages(respond = () => ({ ok: true })) {
  const sent = [];
  const harness = await createComposeTestHarness(async (msg) => {
    sent.push(msg);
    return respond(msg);
  });
  harness.dom.document.body.appendChild(harness.dom.document.createTextNode("Hello."));
  harness.bootCompose();
  return { harness, document: harness.dom.document, sent };
}

test("the loading bar shows the model in the same, locked element and pings the background while it runs", async () => {
  const { harness, document, sent } = await bootWithMessages((msg) => (
    msg.type === "KEEPALIVE" ? { ok: true, active: true, instance: "bg-1" } : { ok: true }
  ));
  await harness.send({
    type: "SHOW_LOADING", requestSeq: 4, model: "qwen3.5-397b-a17b", host: "h", timeoutMs: 120000, instance: "bg-1",
  });
  const host = document.querySelector("[data-ai-proofreader-ui]");
  const modelName = () => host.shadowRoot.querySelector(".bar-select-model .dd-text").textContent;
  assert.equal(modelName(), "qwen3.5-397b-a17b");
  assert.ok(host.shadowRoot.querySelector(".model-controls").classList.contains("locked"), "no lists while it runs");
  assert.equal(host.shadowRoot.querySelector(".bar-select-model").disabled, true);
  assert.equal(harness.timers.activeIntervalCount(), 2, "keep-alive and stopwatch run");

  harness.timers.runIntervals(10000);
  await flush();
  const pings = sent.filter((m) => m.type === "KEEPALIVE");
  assert.equal(pings.length, 1);
  assert.equal(pings[0].requestSeq, 4);
  assert.match(overlayText(document), /Proofreading/, "still loading after an 'active' answer");

  await harness.send({
    type: "SHOW_RESULTS", requestSeq: 4, subject: "", subjectIssues: [], bodyIssues: [],
    model: "qwen3.5-397b-a17b", modelUsed: "qwen3.5-397b-a17b", isSelectionOnly: false, isPlainText: false,
  });
  assert.equal(harness.timers.activeIntervalCount(), 0, "results stop the keep-alive");
  assert.equal(harness.timers.activeTimeoutCount(), 0, "results stop the watchdog");
  assert.equal(modelName(), "qwen3.5-397b-a17b", "results bar shows the same element");
  await harness.send({ type: "CLEAR_ALL" });
});

test("a background restart during the request turns the spinner into an error", async () => {
  const { harness, document, sent } = await bootWithMessages((msg) => (
    msg.type === "KEEPALIVE" ? { ok: true, active: false, instance: "bg-2" } : { ok: true }
  ));
  await harness.send({
    type: "SHOW_LOADING", requestSeq: 2, model: "glm-5.3", host: "h", timeoutMs: 120000, instance: "bg-1",
  });
  harness.timers.runIntervals(10000);
  await flush();

  const text = overlayText(document);
  assert.match(text, /Request lost/);
  assert.match(text, /restarted the add-on's background script/);
  assert.match(text, /glm-5\.3/);
  assert.ok(findButton(document, "Retry"));
  assert.ok(sent.some((m) => m.type === "CLIENT_EVENT" && m.event === "lost_contact" && m.reason === "restarted"));
  assert.ok(sent.some((m) => m.type === "CANCEL_REQUEST"));
  assert.equal(harness.timers.activeIntervalCount(), 0);
  await harness.send({ type: "CLEAR_ALL" });
});

test("two unanswered pings mean the background stopped answering", async () => {
  const { harness, document } = await bootWithMessages((msg) => {
    if (msg.type === "KEEPALIVE") throw new Error("Could not establish connection.");
    return { ok: true };
  });
  await harness.send({ type: "SHOW_LOADING", requestSeq: 1, model: "m", host: "h", timeoutMs: 120000 });
  harness.timers.runIntervals(10000);
  await flush();
  assert.doesNotMatch(overlayText(document), /Error/, "one failed ping is tolerated");
  harness.timers.runIntervals(10000);
  await flush();
  assert.match(overlayText(document), /stopped answering/);
  await harness.send({ type: "CLEAR_ALL" });
});

test("the watchdog ends a request that outlives its timeout", async () => {
  const { harness, document, sent } = await bootWithMessages();
  await harness.send({ type: "SHOW_LOADING", requestSeq: 1, model: "m", host: "h", timeoutMs: 120000 });
  harness.timers.runTimeouts(120000);
  await flush();
  assert.match(overlayText(document), /No result after .* should have ended after 2:00 min/);
  assert.ok(sent.some((m) => m.type === "CLIENT_EVENT" && m.reason === "no_answer"));
  await harness.send({ type: "CLEAR_ALL" });
});

test("a retry status replaces the label until progress arrives", async () => {
  const { harness, document } = await bootWithMessages();
  await harness.send({ type: "SHOW_LOADING", requestSeq: 1, model: "m", host: "h", timeoutMs: 120000 });
  await harness.send({ type: "PROOFREAD_STATUS", requestSeq: 1, status: "retrying", attempt: 2, maxAttempts: 3 });
  assert.match(overlayText(document), /Retrying 2\/3/);
  await harness.send({ type: "PROOFREAD_PROGRESS", requestSeq: 1, tokens: 5, tokensPerSec: 2, phase: "thinking" });
  assert.match(overlayText(document), /Thinking/);
  assert.doesNotMatch(overlayText(document), /Retrying/);
  assert.match(overlayText(document), /2 tok\/s · 5 tok/, "tokens and speed in the metrics pill");
  await harness.send({ type: "CLEAR_ALL" });
});

test("a timeout error names the model and offers one retry with twice the timeout", async () => {
  const { harness, document, sent } = await bootWithMessages();
  await harness.send({
    type: "SHOW_ERROR", requestSeq: 3, message: "Proofreading timed out after 120 s.", errorKind: "timeout",
    model: "deepseek-v4.1-flash-1017", elapsedMs: 120000, timeoutSeconds: 120, scope: "auto",
  });
  const text = overlayText(document);
  assert.match(text, /Timed out/, "a short status names what failed");
  assert.match(text, /deepseek-v4\.1-flash-1017/);
  assert.match(text, /timed out after 120 s/, "the message on the notice line");
  assert.match(text, /2:00 min/, "the time in the metrics pill, as in every bar");

  const longer = findButton(document, "2× timeout");
  assert.ok(longer);
  longer.click();
  await flush();
  const retry = sent.find((m) => m.type === "RETRY_PROOFREAD");
  assert.equal(retry.timeoutSeconds, 240);
  assert.equal(retry.scope, "auto");
  assert.equal(findButton(document, "Retry").disabled, true, "both retry buttons are disabled after a click");
  await harness.send({ type: "CLEAR_ALL" });
});

test("no 2× retry for other errors or at the timeout maximum; other errors show the elapsed time", async () => {
  const { harness, document } = await bootWithMessages();
  await harness.send({
    type: "SHOW_ERROR", requestSeq: 1, message: "HTTP 502 Bad Gateway", errorKind: "http", httpStatus: 502,
    model: "m", elapsedMs: 4200, timeoutSeconds: 120,
  });
  assert.equal(findButton(document, "2× timeout"), null);
  assert.match(overlayText(document), /HTTP 502/);
  assert.match(overlayText(document), /4\.2 s/);

  await harness.send({
    type: "SHOW_ERROR", requestSeq: 2, message: "Proofreading timed out after 300 s.", errorKind: "timeout",
    model: "m", elapsedMs: 300000, timeoutSeconds: 300,
  });
  assert.equal(findButton(document, "2× timeout"), null);
  await harness.send({ type: "CLEAR_ALL" });
});

test("Retry sends at once", async () => {
  const { harness, document, sent } = await bootWithMessages(() => ({ ok: true, accepted: true }));
  await harness.send({
    type: "SHOW_ERROR", requestSeq: 1, message: "x", errorKind: "http", model: "m", scope: "full",
  });
  findButton(document, "Retry").click();
  await flush();
  assert.deepEqual(
    sent.filter((m) => m.type === "RETRY_PROOFREAD").map((m) => ({ scope: m.scope, timeoutSeconds: m.timeoutSeconds })),
    [{ scope: "full", timeoutSeconds: undefined }],
  );
  await harness.send({ type: "CLEAR_ALL" });
});

test("Copy debug log puts the background's log text on the clipboard", async () => {
  const { harness, document } = await bootWithMessages((msg) => (
    msg.type === "GET_DEBUG_LOG" ? { ok: true, text: "# AI Proofreader debug log" } : { ok: true }
  ));
  await harness.send({ type: "SHOW_ERROR", requestSeq: 1, message: "x", errorKind: "parse", model: "m" });
  findButton(document, "Copy log").click();
  await flush();
  await flush();
  assert.deepEqual(harness.clipboardWrites, ["# AI Proofreader debug log"]);
  assert.ok(findButton(document, "Copied ✓"));
  await harness.send({ type: "CLEAR_ALL" });
});

test("confirming does not wait for the model: an accepted reply shows no error", async () => {
  const { harness, document, sent } = await bootWithMessages((msg) => (
    msg.type === "CONFIRM_PROOFREAD" ? { ok: true, accepted: true } : { ok: true }
  ));
  await harness.send({
    type: "SHOW_CONFIRM", requestSeq: 1, token: "tok", host: "h", model: "mistral-large-4-1t-a52b",
    wordCount: 3, charCount: 12, scope: "auto",
  });
  assert.match(overlayText(document), /mistral-large-4-1t-a52b/);
  assert.doesNotMatch(overlayText(document), /Model:/);
  findButton(document, "Proofread").click();
  await flush();
  assert.ok(sent.some((m) => m.type === "CONFIRM_PROOFREAD" && m.token === "tok"));
  assert.doesNotMatch(overlayText(document), /Error|Could not reach/);
  await harness.send({ type: "CLEAR_ALL" });
});

test("a confirm that cannot be delivered says so and names the model", async () => {
  const { harness, document } = await bootWithMessages((msg) => {
    if (msg.type === "CONFIRM_PROOFREAD") throw new Error("Receiving end does not exist.");
    return { ok: true };
  });
  await harness.send({
    type: "SHOW_CONFIRM", requestSeq: 1, token: "tok", host: "h", model: "glm-5.3", wordCount: 3, charCount: 12,
  });
  findButton(document, "Proofread").click();
  await flush();
  const text = overlayText(document);
  assert.match(text, /Could not reach the AI Proofreader background script/);
  assert.match(text, /glm-5\.3/);
  await harness.send({ type: "CLEAR_ALL" });
});

test("the model element names the thinking level, and a rejected level shows a notice", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("I recieve the mail."));
  harness.bootCompose();

  await harness.send({ type: "SHOW_LOADING", requestSeq: 1, model: "glm-5.3", thinking: "Low", host: "h" });
  const shadow = document.querySelector("[data-ai-proofreader-ui]").shadowRoot;
  const thinkingText = () => shadow.querySelector(".bar-select-thinking .dd-text").textContent;
  assert.equal(shadow.querySelector(".bar-select-model .dd-text").textContent, "glm-5.3");
  assert.equal(shadow.querySelector(".controls-label").textContent, "thinking");
  assert.equal(thinkingText(), "Low");

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [{ id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." }],
    model: "glm-5.3",
    modelUsed: "glm-5.3",
    thinking: "",
    thinkingNotice: "This model does not accept the thinking level \"High\".",
    isSelectionOnly: false,
    isPlainText: false,
  });
  assert.equal(thinkingText(), "—", "the rejected level was not used");
  assert.match(overlayText(document), /does not accept the thinking level "High"/);
});

/* Phase 4: skipped quoted text, Include, and the pale mint "being sent" highlight. */

function replyFixture(document) {
  const own = document.createElement("p");
  own.appendChild(document.createTextNode("Thanks, I will check teh numbers."));
  const quote = document.createElement("blockquote");
  const quoted = document.createElement("p");
  quoted.appendChild(document.createTextNode("Can you send the report by Friday?"));
  quote.appendChild(quoted);
  document.body.append(own, quote);
  return { own, quote };
}

async function bootReply(respond = () => ({ ok: true })) {
  const sent = [];
  const harness = await createComposeTestHarness(async (msg) => {
    sent.push(msg);
    return respond(msg);
  });
  const { document } = harness.dom;
  const parts = replyFixture(document);
  harness.bootCompose();
  return { harness, document, sent, ...parts };
}

const skippedPill = (document) => document.querySelector("[data-ai-proofreader-ui]")?.shadowRoot.querySelector(".pill-skipped") || null;

const sendingRanges = (harness) => harness.highlightsMap.get("ai-proofread-sending")?.ranges || [];

const confirmMsg = (extra = {}) => ({
  type: "SHOW_CONFIRM", requestSeq: 1, token: "t1", host: "saia.gwdg.de", model: "glm-5.3",
  wordCount: 6, scope: "auto", skippedWords: { quotes: 7, forwarded: 0, signature: 0 }, ...extra,
});

test("extraction reports skipped words, and Include extracts the quoted text too", async () => {
  const { harness } = await bootReply();
  const plain = await harness.send({ type: "EXTRACT_CONTENT", scope: "auto" });
  assert.equal(plain.text, "Thanks, I will check teh numbers.\n");
  assert.equal(plain.skippedWords.quotes, 7);
  assert.equal(plain.includedQuoted, false);

  const included = await harness.send({ type: "EXTRACT_CONTENT", scope: "auto", includeQuoted: true });
  assert.match(included.text, /Can you send the report by Friday\?/);
  assert.equal(included.includedQuoted, true);
});

test("the confirm bar names the skipped quoted text and Include asks the background to add it", async () => {
  const { harness, document, sent } = await bootReply();
  await harness.send({ type: "EXTRACT_CONTENT", scope: "auto" });
  await harness.send(confirmMsg());
  assert.match(overlayText(document), /Send 6 words to saia\.gwdg\.de\?/);
  const pill = skippedPill(document);
  assert.equal(pill.textContent, "7 quoted skipped");
  assert.match(pill.title, /7 words of quoted text were not sent/);

  pill.click();
  await flush();
  const include = sent.find((m) => m.type === "INCLUDE_QUOTED");
  assert.ok(include, "Include message sent");
  assert.equal(include.fromLoading, false);
  assert.equal(include.scope, "auto");
});

test("no Include once quoted text is included, for a selection, or before sending", async () => {
  const { harness, document } = await bootReply();
  await harness.send(confirmMsg({ includedQuoted: true }));
  assert.equal(skippedPill(document), null);
  await harness.send(confirmMsg({ requestSeq: 2, isSelectionOnly: true, wordCount: 2 }));
  assert.equal(skippedPill(document), null);
  assert.match(overlayText(document), /Send 2 words to saia\.gwdg\.de\?/);
  assert.match(overlayText(document), /Selection/, "the scope pill marks a selection");
  await harness.send(confirmMsg({ requestSeq: 3, triggeredBySend: true }));
  assert.equal(skippedPill(document).tagName, "SPAN", "named, but not clickable before sending");
});

test("the loading bar offers Include too when there was no confirm step", async () => {
  const { harness, document, sent } = await bootReply((msg) => (
    msg.type === "KEEPALIVE" ? { ok: true, active: true, instance: "bg" } : { ok: true }
  ));
  await harness.send({
    type: "SHOW_LOADING", requestSeq: 1, model: "m", host: "localhost", timeoutMs: 120000, instance: "bg",
    scope: "auto", skippedWords: { quotes: 7, forwarded: 0, signature: 0 },
  });
  assert.equal(skippedPill(document).textContent, "7 quoted skipped");
  skippedPill(document).click();
  await flush();
  assert.equal(sent.find((m) => m.type === "INCLUDE_QUOTED")?.fromLoading, true);
  await harness.send({ type: "CLEAR_ALL" });
});

test("only quoted text: the bar offers to proofread it", async () => {
  const { harness, document, sent } = await bootReply();
  await harness.send({ type: "SHOW_QUOTED_ONLY", scope: "auto", skippedWords: { quotes: 7, forwarded: 0, signature: 2 } });
  assert.match(overlayText(document), /Only quoted text found \(7 words\)\. Proofread it\?/);
  findButton(document, "Proofread it").click();
  await flush();
  assert.ok(sent.find((m) => m.type === "INCLUDE_QUOTED"));
});

test("the sending highlight covers what is sent, grows on Include and goes when results arrive", async () => {
  const { harness, own, quote } = await bootReply();
  await harness.send({ type: "EXTRACT_CONTENT", scope: "auto" });
  assert.equal(sendingRanges(harness).length, 0, "not before a bar shows");

  await harness.send(confirmMsg());
  const first = sendingRanges(harness);
  assert.equal(first.length, 1);
  assert.equal(first[0].startContainer, own.childNodes[0]);

  // Include from the confirm bar: the background extracts again with the quotes.
  await harness.send({ type: "EXTRACT_CONTENT", scope: "auto", includeQuoted: true });
  const grown = sendingRanges(harness);
  assert.equal(grown.length, 2, "grows right away");
  assert.equal(grown[1].startContainer, quote.childNodes[0].childNodes[0]);

  await harness.send({
    type: "SHOW_RESULTS", requestSeq: 1, subject: "", subjectIssues: [],
    bodyIssues: [{ id: "b1", original: "teh", replacement: "the", category: "spelling", reason: "Typo." }],
    modelUsed: "m", isSelectionOnly: false, isPlainText: false,
  });
  assert.equal(sendingRanges(harness).length, 0, "removed when results arrive");
  assert.ok(harness.highlightsMap.has("ai-proofread-spelling-bg"), "issue highlights take over");
});

test("the sending highlight stays on an error until Retry, and Cancel removes it", async () => {
  const { harness, document, sent } = await bootReply();
  await harness.send({ type: "EXTRACT_CONTENT", scope: "auto", includeQuoted: true });
  await harness.send(confirmMsg({ includedQuoted: true }));
  assert.equal(sendingRanges(harness).length, 2);

  await harness.send({ type: "SHOW_ERROR", requestSeq: 1, message: "HTTP 500", errorKind: "http", scope: "auto" });
  assert.equal(sendingRanges(harness).length, 2, "kept on error");

  findButton(document, "Retry").click();
  await flush();
  const retry = sent.find((m) => m.type === "RETRY_PROOFREAD");
  assert.equal(retry.includeQuoted, true, "Retry keeps the included quotes");

  await harness.send(confirmMsg({ requestSeq: 2 }));
  overlayButtonElements(document).find((b) => b.title === "Cancel: nothing is sent").click();
  await flush();
  assert.equal(sendingRanges(harness).length, 0, "Cancel removes it");
});

test("the bar says 'No issues left' once every issue is resolved, 'No issues found' when there were none", async () => {
  const harness = await createComposeTestHarness();
  const { document } = harness.dom;
  const text = document.createTextNode("I recieve teh mail.");
  document.body.appendChild(text);
  harness.bootCompose();

  const results = (bodyIssues, requestSeq) => harness.send({
    type: "SHOW_RESULTS", requestSeq, subject: "", subjectIssues: [], bodyIssues,
    modelUsed: "m", isSelectionOnly: false, isPlainText: false,
  });

  await results([], 1);
  assert.match(overlayText(document), /No issues found/);

  await results([{ id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." }], 2);
  assert.match(overlayText(document), /1 suggestion/);
  text.nodeValue = "I receive teh mail.";
  document.dispatchEvent({ type: "input" });
  assert.match(overlayText(document), /No issues left/);
  assert.doesNotMatch(overlayText(document), /No issues found/);
});

test("applied and ignored suggestions are reported for the statistics", async () => {
  const sent = [];
  const harness = await createComposeTestHarness(async (msg) => {
    sent.push(msg);
    return { ok: true };
  });
  const { document } = harness.dom;
  document.body.appendChild(document.createTextNode("I recieve teh mail and teh post."));
  harness.bootCompose();
  await harness.send({
    type: "SHOW_RESULTS", requestSeq: 1, subject: "", subjectIssues: [], statsKey: "https://h/v1::m#low",
    bodyIssues: [
      { id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." },
      { id: "b2", original: "teh", replacement: "the", category: "spelling", reason: "Typo.", contextAfter: " mail" },
      { id: "b3", original: "teh", replacement: "the", category: "spelling", reason: "Typo.", contextAfter: " post" },
    ],
    modelUsed: "m", isSelectionOnly: false, isPlainText: false,
  });
  const feedback = () => sent.filter((m) => m.type === "STATS_FEEDBACK");

  await harness.send({ type: "NEXT_SUGGESTION" });
  findButton(document, "Ignore").click();
  await flush();
  assert.deepEqual(feedback().map(({ accepted, ignored, statsKey }) => ({ accepted, ignored, statsKey })), [
    { accepted: 0, ignored: 1, statsKey: "https://h/v1::m#low" },
  ]);

  findButton(document, "Correct all").click();
  await flush();
  assert.equal(feedback().at(-1).accepted, 2, "Correct all counts every fix it applies");
});

test("confirm bar lets the user change model, reasoning effort, and refresh models live", async () => {
  const { harness, document, sent } = await bootWithMessages((msg) => {
    if (msg.type === "UPDATE_BAR_CONFIG") {
      if (msg.model === "gemma-4-31b-it") {
        return {
          ok: true,
          model: "gemma-4-31b-it",
          thinkingLevel: msg.thinkingLevel || "recommended",
          thinking: msg.thinkingLevel === "on" ? "On" : "Off",
          thinkingOptions: [
            { value: "recommended", label: "Off (recommended)" },
            { value: "model_default", label: "Off (model default)" },
            { value: "off", label: "Off" },
            { value: "on", label: "On" },
          ],
          availableModels: ["gemma-4-31b-it", "glm-5.3"],
          estimatedMs: 3000,
        };
      }
      return {
        ok: true,
        model: msg.model || "glm-5.3",
        thinkingLevel: msg.thinkingLevel || "recommended",
        thinking: msg.thinkingLevel === "high" ? "High" : "Low",
        thinkingOptions: [
          { value: "recommended", label: "Low (recommended)" },
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
        availableModels: ["gemma-4-31b-it", "glm-5.3"],
        estimatedMs: 18000,
      };
    }
    if (msg.type === "REFRESH_BAR_MODELS") {
      return {
        ok: true,
        availableModels: ["deepseek-v4.1-flash-1017", "gemma-4-31b-it", "glm-5.3"],
        fetchedCount: 3,
      };
    }
    return { ok: true };
  });

  await harness.send({
    type: "SHOW_CONFIRM",
    requestSeq: 1,
    token: "tok-1",
    host: "saia.gwdg.de",
    model: "glm-5.3",
    thinking: "Low",
    wordCount: 12,
    charCount: 80,
    estimatedMs: 6000,
    barConfig: {
      model: "glm-5.3",
      thinkingLevel: "recommended",
      thinkingLabel: "Low",
      thinkingOptions: [
        { value: "recommended", label: "Low (recommended)" },
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
      availableModels: ["gemma-4-31b-it", "glm-5.3"],
      modelsStale: false,
    },
  });

  const host = document.querySelector("[data-ai-proofreader-ui]");
  const modelSelect = host.shadowRoot.querySelector(".bar-select-model");
  const thinkingSelect = host.shadowRoot.querySelector(".bar-select-thinking");
  const etaPill = host.shadowRoot.querySelector(".pill-metrics");
  assert.ok(modelSelect && thinkingSelect);
  assert.equal(host.shadowRoot.querySelector(".btn-refresh-models"), null, "no ↻ button in the row");
  assert.equal(thinkingSelect.querySelector(".dd-text").textContent, "Low", "closed: the level only");
  assert.equal(modelSelect.value, "glm-5.3");
  assert.equal(thinkingSelect.value, "recommended");
  assert.equal(etaPill.textContent, "≈ 6 s");

  // Switch model -> effort dropdown options and ETA update live
  pickOption(modelSelect, "gemma-4-31b-it");
  await flush();
  assert.equal(sent.at(-1).type, "UPDATE_BAR_CONFIG");
  assert.equal(sent.at(-1).model, "gemma-4-31b-it");
  assert.equal(sent.at(-1).charCount, 80);
  assert.equal(etaPill.textContent, "≈ 3 s");
  assert.deepEqual(
    listedOptions(thinkingSelect),
    ["recommended", "model_default", "off", "on"],
  );

  // Switch effort -> sends UPDATE_BAR_CONFIG with new thinkingLevel
  pickOption(thinkingSelect, "on");
  await flush();
  assert.equal(sent.at(-1).type, "UPDATE_BAR_CONFIG");
  assert.equal(sent.at(-1).thinkingLevel, "on");

  // "↻ Reload model list" at the end of the model list fetches new models and
  // keeps the current selection
  modelSelect.click();
  const reload = modelSelect.parentNode.querySelector('.dd-option[data-action="footer"]');
  assert.equal(reload.textContent, "↻ Reload model list");
  reload.click();
  await flush();
  assert.equal(sent.at(-1).type, "REFRESH_BAR_MODELS");
  assert.deepEqual(
    listedOptions(modelSelect),
    ["deepseek-v4.1-flash-1017", "gemma-4-31b-it", "glm-5.3"],
  );
  assert.equal(modelSelect.value, "gemma-4-31b-it");
});

test("results bar always offers Proofread, and error bar allows switching before Retry", async () => {
  const { harness, document, sent } = await bootWithMessages((msg) => {
    if (msg.type === "UPDATE_BAR_CONFIG") {
      return {
        ok: true,
        model: msg.model,
        thinkingLevel: msg.thinkingLevel || "recommended",
        thinking: msg.thinkingLevel === "high" ? "High" : "Low",
        thinkingOptions: msg.model === "qwen3-coder-next"
          ? [{ value: "recommended", label: "No thinking mode" }]
          : [
            { value: "recommended", label: "Low (recommended)" },
            { value: "low", label: "Low" },
            { value: "high", label: "High" },
          ],
        availableModels: ["glm-5.3", "qwen3-coder-next"],
        estimatedMs: null,
      };
    }
    return { ok: true };
  });

  await harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [],
    model: "glm-5.3",
    modelUsed: "glm-5.3",
    thinking: "Low",
    barConfig: {
      model: "glm-5.3",
      thinkingLevel: "recommended",
      thinkingLabel: "Low",
      thinkingOptions: [
        { value: "recommended", label: "Low (recommended)" },
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
      availableModels: ["glm-5.3", "qwen3-coder-next"],
      modelsStale: false,
    },
    isSelectionOnly: false,
    isPlainText: false,
  });

  const host = document.querySelector("[data-ai-proofreader-ui]");
  const recheckBtn = findButton(document, "Proofread");
  // Offered without any change: a second pass can find what the first one missed
  assert.equal(recheckBtn.classList.contains("hidden"), false);
  assert.ok(recheckBtn.classList.contains("btn-primary"));
  assert.match(recheckBtn.title, /second pass/);

  const thinkingSelect = host.shadowRoot.querySelector(".bar-select-thinking");
  pickOption(thinkingSelect, "high");
  await flush();
  assert.match(recheckBtn.title, /selected model and thinking level/);

  // Switching back to the setting the results came from
  pickOption(thinkingSelect, "recommended");
  await flush();
  assert.match(recheckBtn.title, /second pass/);
  assert.equal(recheckBtn.classList.contains("hidden"), false);

  // Switch to a non-reasoning model -> effort select becomes disabled
  const modelSelect = host.shadowRoot.querySelector(".bar-select-model");
  pickOption(modelSelect, "qwen3-coder-next");
  await flush();
  assert.equal(thinkingSelect.disabled, true);

  recheckBtn.click();
  await flush();
  assert.equal(sent.at(-1).type, "RETRY_PROOFREAD");

  // Error bar also exposes the model & effort dropdowns
  await harness.send({
    type: "SHOW_ERROR",
    requestSeq: 2,
    message: "Timed out after 120 s.",
    errorKind: "timeout",
    model: "glm-5.3",
    thinking: "High",
    barConfig: {
      model: "glm-5.3",
      thinkingLevel: "high",
      thinkingLabel: "High",
      thinkingOptions: [
        { value: "recommended", label: "Low (recommended)" },
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
      availableModels: ["glm-5.3", "qwen3-coder-next"],
      modelsStale: false,
    },
    scope: "auto",
  });

  const errHost = document.querySelector("[data-ai-proofreader-ui]");
  const errThinking = errHost.shadowRoot.querySelector(".bar-select-thinking");
  assert.equal(errThinking.value, "high");
  pickOption(errThinking, "low");
  await flush();
  assert.equal(sent.at(-1).type, "UPDATE_BAR_CONFIG");
  assert.equal(sent.at(-1).thinkingLevel, "low");
});

test("a model or effort saved elsewhere updates the controls of an open confirm bar", async () => {
  const { harness, document, sent } = await bootWithMessages((msg) => {
    if (msg.type === "GET_BAR_CONFIG") {
      return {
        ok: true,
        model: "gemma-4-31b-it",
        thinkingLevel: "on",
        thinking: "On",
        thinkingOptions: [
          { value: "recommended", label: "Off (recommended)" },
          { value: "off", label: "Off" },
          { value: "on", label: "On" },
        ],
        availableModels: ["gemma-4-31b-it", "glm-5.3"],
        estimatedMs: 4000,
      };
    }
    return { ok: true };
  });
  await harness.send({
    type: "SHOW_CONFIRM",
    requestSeq: 1,
    token: "tok-1",
    host: "saia.gwdg.de",
    model: "glm-5.3",
    wordCount: 12,
    charCount: 80,
    estimatedMs: 6000,
    barConfig: {
      model: "glm-5.3",
      thinkingLevel: "recommended",
      thinkingOptions: [
        { value: "recommended", label: "Low (recommended)" },
        { value: "high", label: "High" },
      ],
      availableModels: ["gemma-4-31b-it", "glm-5.3"],
      modelsStale: false,
    },
  });

  // Another setting changed: nothing to refresh
  harness.changeSettings({ model: "glm-5.3", highlightStyle: "underline" }, { model: "glm-5.3" });
  assert.equal(sent.filter((m) => m.type === "GET_BAR_CONFIG").length, 0);

  // The model was switched in another compose window
  harness.changeSettings({ model: "gemma-4-31b-it", thinkingLevel: "on" }, { model: "glm-5.3", thinkingLevel: "recommended" });
  await new Promise((r) => setImmediate(r));
  const request = sent.find((m) => m.type === "GET_BAR_CONFIG");
  assert.ok(request, "asks the background for the bar data");
  assert.equal(request.charCount, 80);

  const shadow = document.querySelector("[data-ai-proofreader-ui]").shadowRoot;
  assert.equal(shadow.querySelector(".bar-select-model").value, "gemma-4-31b-it");
  assert.equal(shadow.querySelector(".bar-select-thinking").value, "on");
  assert.equal(shadow.querySelector(".pill-metrics").textContent, "≈ 4 s");
});

test("model and effort dropdowns open as lists, close outside, and pick only once", async () => {
  const { harness, document, sent } = await bootWithMessages((msg) => (msg.type === "UPDATE_BAR_CONFIG"
    ? {
      ok: true,
      model: msg.model,
      thinkingLevel: msg.thinkingLevel || "recommended",
      thinking: "Low",
      thinkingOptions: [{ value: "recommended", label: "Low (recommended)" }, { value: "high", label: "High" }],
      availableModels: ["gemma-4-31b-it", "glm-5.3"],
    }
    : { ok: true }));
  await harness.send({
    type: "SHOW_CONFIRM",
    requestSeq: 1,
    token: "tok-1",
    host: "saia.gwdg.de",
    model: "glm-5.3",
    wordCount: 3,
    charCount: 20,
    barConfig: {
      model: "glm-5.3",
      thinkingLevel: "recommended",
      thinkingOptions: [{ value: "recommended", label: "Low (recommended)" }, { value: "high", label: "High" }],
      availableModels: ["gemma-4-31b-it", "glm-5.3"],
      modelsStale: false,
    },
  });
  const shadow = document.querySelector("[data-ai-proofreader-ui]").shadowRoot;
  const trigger = shadow.querySelector(".bar-select-model");
  const list = trigger.parentNode.querySelector(".dd-list");
  assert.equal(trigger.tagName, "BUTTON", "no native <select>: its list does not open in the compose editor");
  assert.equal(trigger.querySelector(".dd-text").textContent, "glm-5.3");

  trigger.click();
  assert.equal(list.classList.contains("hidden"), false);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  // Opening the effort list closes the model list
  shadow.querySelector(".bar-select-thinking").click();
  assert.equal(list.classList.contains("hidden"), true);

  // A press outside closes without choosing
  trigger.click();
  document.dispatchEvent({ type: "pointerdown", composedPath: () => [document.body, document] });
  assert.equal(list.classList.contains("hidden"), true);
  assert.equal(sent.filter((m) => m.type === "UPDATE_BAR_CONFIG").length, 0);

  // Enter and the click it causes choose once
  trigger.click();
  const option = list.querySelector('.dd-option[data-value="gemma-4-31b-it"]');
  option.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {}, stopPropagation() {} });
  option.click();
  assert.equal(sent.filter((m) => m.type === "UPDATE_BAR_CONFIG").length, 1);
  assert.equal(trigger.value, "gemma-4-31b-it");
});

test("the results bar shows how long the request took in the same metrics pill as the loading bar", async () => {
  const { harness, document } = await bootWithMessages();
  const showResults = (durationMs) => harness.send({
    type: "SHOW_RESULTS",
    requestSeq: 1,
    subject: "",
    subjectIssues: [],
    bodyIssues: [],
    modelUsed: "m",
    stats: { tokens: 1319, tokensPerSec: 157.6 },
    durationMs,
    isSelectionOnly: false,
    isPlainText: false,
  });
  const meta = () => document.querySelector("[data-ai-proofreader-ui]").shadowRoot.querySelector(".pill-metrics");

  await showResults(8437);
  assert.equal(meta().textContent, "158 tok/s · 1319 tok · 8.4 s");
  assert.match(meta().title, /157\.6 tokens per second/);
  assert.match(meta().title, /retries included/);

  await showResults(65000);
  assert.equal(meta().textContent, "158 tok/s · 1319 tok · 1:05 min");

  await showResults(undefined);
  assert.equal(meta().textContent, "158 tok/s · 1319 tok");
});

test("Proofread is always blue and last; Correct all is green and second last", async () => {
  const sent = [];
  const harness = await createComposeTestHarness(async (msg) => {
    sent.push(msg);
    return { ok: true };
  });
  const { document } = harness.dom;
  const text = document.createTextNode("I recieve teh mail.");
  document.body.appendChild(text);
  harness.bootCompose();
  const results = (bodyIssues, requestSeq, extra = {}) => harness.send({
    type: "SHOW_RESULTS", requestSeq, subject: "", subjectIssues: [], bodyIssues,
    modelUsed: "m", isSelectionOnly: false, isPlainText: false, ...extra,
  });

  // Open issues: blue like Proofread in the confirm bar; Correct all changes the
  // email and is green.
  await results([{ id: "b1", original: "recieve", replacement: "receive", category: "spelling", reason: "Typo." }], 1);
  assert.deepEqual(overlayButtons(document), ["Correct all", "Proofread", "–", "×"]);
  let again = findButton(document, "Proofread");
  assert.ok(again.classList.contains("btn-primary"));
  const correctAll = findButton(document, "Correct all");
  assert.ok(correctAll.classList.contains("btn-apply"));
  assert.ok(!correctAll.classList.contains("btn-primary"));

  // Every issue resolved: still offered, still blue
  text.nodeValue = "I receive teh mail.";
  document.dispatchEvent({ type: "input" });
  assert.match(overlayText(document), /No issues left/);
  assert.deepEqual(overlayButtons(document), ["Proofread", "–", "×"]);
  again = findButton(document, "Proofread");
  assert.ok(again.classList.contains("btn-primary"));
  again.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.at(-1).type, "RETRY_PROOFREAD");

  // The check before sending: Send anyway first and grey, as in the confirm bar
  await results([{ id: "b1", original: "teh", replacement: "the", category: "spelling", reason: "Typo." }], 2, { triggeredBySend: true });
  assert.deepEqual(overlayButtons(document), ["Send anyway", "Correct all", "Proofread", "–", "×"]);
  assert.ok(findButton(document, "Proofread").classList.contains("btn-primary"));
  assert.ok(!findButton(document, "Send anyway").classList.contains("btn-primary"));
});
