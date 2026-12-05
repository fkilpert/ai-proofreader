/**
 * Pure compose-side text extraction and issue-to-text offset matching utilities.
 *
 * Written as a classic script that attaches to `globalThis.__aiProofreaderComposeUtils`
 * so it can be loaded directly by Thunderbird's `browser.scripting.compose`
 * (zero build step) AND imported/evaluated inside Node ESM unit tests.
 */
(function initComposeUtils(globalScope) {
  const BLOCK_TAGS = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT",
    "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3",
    "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE",
    "SECTION", "TABLE", "TR", "UL",
  ]);

  const IGNORED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "HEAD", "TEMPLATE"]);

  function hasElementClass(el, className) {
    if (el.classList && typeof el.classList.contains === "function") {
      return el.classList.contains(className);
    }
    if (typeof el.className === "string" && el.className) {
      return el.className.split(/\s+/).includes(className);
    }
    return false;
  }

  /**
   * Classify why an element is excluded from proofreading, or return `null` if editable.
   * Returns `"quotes"` | `"signature"` | `"forwarded"` | `"ignored"` | `null`.
   */
  function getExclusionCategory(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = (el.tagName || "").toUpperCase();
    if (IGNORED_TAGS.has(tag)) return "ignored";
    if (typeof el.getAttribute === "function" && el.getAttribute("data-ai-proofreader-ui") === "true") {
      return "ignored";
    }
    if (tag === "BLOCKQUOTE" || hasElementClass(el, "moz-cite-prefix")) {
      return "quotes";
    }
    if (hasElementClass(el, "moz-signature")) {
      return "signature";
    }
    if (hasElementClass(el, "moz-forward-container")) {
      return "forwarded";
    }
    return null;
  }

  /** All text below a node (its `textContent`, or the walked text where that is missing). */
  function textOf(node) {
    if (!node) return "";
    if (typeof node.textContent === "string") return node.textContent;
    if (node.nodeType === 3) return node.nodeValue || "";
    let out = "";
    for (const child of node.childNodes || []) out += ` ${textOf(child)}`;
    return out;
  }

  /**
   * Check whether an element represents quoted reply content, a signature,
   * forwarded message, or our own extension overlay UI.
   */
  function isExcludedElement(el) {
    return getExclusionCategory(el) !== null;
  }

  /**
   * Normalize NBSP (\u00A0) to regular space (\u0020) preserving exact 1:1 length
   * so LLM matches work cleanly against Gecko HTML compose text.
   */
  function normalizeSpacesForMatch(str) {
    return typeof str === "string" ? str.replace(/\u00A0/g, " ") : "";
  }

  /**
   * Filter plain-text signature blocks (`-- ` RFC 3676 delimiter with trailing space)
   * and plain-text quoted lines (starting with `>`).
   *
   * Only called in plain-text compose mode (`isPlainText: true`) so HTML emails
   * containing `--` separators or `>` prefixes are never truncated.
   *
   * With `includeQuoted`, quoted lines are kept; the signature is always dropped.
   *
   * Returns `{ text, segments, skippedQuotes, skippedSignature, quoteWords, signatureWords }`.
   */
  function filterPlainTextQuotesAndSignature(rawText, rawSegments, { includeQuoted = false } = {}) {
    if (!rawText) {
      return {
        text: "", segments: [], skippedQuotes: false, skippedSignature: false, quoteWords: 0, signatureWords: 0,
      };
    }

    // Split rawText into lines preserving exact [start, end) ranges including '\n'
    const lines = [];
    let lineStart = 0;
    for (let i = 0; i <= rawText.length; i++) {
      if (i === rawText.length || rawText[i] === "\n") {
        const lineEnd = i < rawText.length ? i + 1 : i;
        const content = rawText.slice(lineStart, i).replace(/\r$/, "");
        lines.push({ start: lineStart, end: lineEnd, content });
        lineStart = lineEnd;
      }
    }

    // Determine kept character intervals in rawText
    const keptIntervals = [];
    let skippedQuotes = false;
    let skippedSignature = false;
    let quoteWords = 0;
    let signatureWords = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const normalizedLine = normalizeSpacesForMatch(line.content);
      // Standard RFC 3676 signature delimiter: strictly "-- " (dash, dash, space)
      if (normalizedLine === "-- ") {
        skippedSignature = true;
        for (const rest of lines.slice(i + 1)) signatureWords += countWords(rest.content);
        break;
      }
      // Plain-text quoted reply line starting with ">"
      if (/^\s*>/.test(normalizedLine)) {
        // Count the words, not the ">" markers.
        const words = countWords(normalizedLine.replace(/^[\s>]+/, ""));
        if (!includeQuoted) {
          skippedQuotes = true;
          quoteWords += words;
          continue;
        }
      }
      keptIntervals.push([line.start, line.end]);
    }

    // Merge adjacent intervals
    const merged = [];
    for (const [start, end] of keptIntervals) {
      if (start === end) continue;
      if (merged.length > 0 && merged[merged.length - 1][1] === start) {
        merged[merged.length - 1][1] = end;
      } else {
        merged.push([start, end]);
      }
    }

    let outText = "";
    const outSegments = [];

    for (const [ivStart, ivEnd] of merged) {
      const chunkOffsetInOut = outText.length;
      outText += rawText.slice(ivStart, ivEnd);

      for (const seg of rawSegments) {
        const overlapStart = Math.max(seg.flatStart, ivStart);
        const overlapEnd = Math.min(seg.flatEnd, ivEnd);
        if (overlapEnd <= overlapStart) continue;

        const deltaStart = overlapStart - seg.flatStart;
        const length = overlapEnd - overlapStart;
        const newFlatStart = chunkOffsetInOut + (overlapStart - ivStart);

        outSegments.push({
          node: seg.node,
          startInNode: seg.startInNode + deltaStart,
          endInNode: seg.startInNode + deltaStart + length,
          flatStart: newFlatStart,
          flatEnd: newFlatStart + length,
        });
      }
    }

    return {
      text: outText,
      segments: outSegments,
      skippedQuotes,
      skippedSignature,
      quoteWords,
      signatureWords,
    };
  }

  /**
   * Format a human-readable summary of skipped regions (e.g. "Skipped quoted text and signature").
   */
  function formatSkippedNotice(skipped) {
    if (!skipped || typeof skipped !== "object") return "";
    const parts = [];
    if (skipped.quotes) parts.push("quoted text");
    if (skipped.forwarded) parts.push("forwarded message");
    if (skipped.signature) parts.push("signature");
    if (parts.length === 0) return "";
    if (parts.length === 1) return `Skipped ${parts[0]}`;
    if (parts.length === 2) return `Skipped ${parts[0]} and ${parts[1]}`;
    return `Skipped ${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  }

  /**
   * Walk a DOM root (typically `document.body`) and extract flat text plus
   * an exact segment map `(node, startInNode, endInNode) <-> (flatStart, flatEnd)`.
   *
   * - When `selectionRange` is provided, only extracts text intersecting that range
   *   and does NOT strip quotes/signatures (respecting explicit user selection).
   * - Plain-text quote (`>`) and signature (`-- `) line filtering runs ONLY when
   *   `isPlainText` is `true`. HTML emails rely on element-level exclusions
   *   (`<blockquote>`, `.moz-cite-prefix`, `.moz-signature`, `.moz-forward-container`).
   * - `includeQuoted` keeps quoted and forwarded text (the "Include" button). The
   *   signature is always left out.
   *
   * `skippedWords` counts the words left out per category, for the confirm bar.
   */
  function extractEditableContent(rootEl, { selectionRange = null, isPlainText = false, includeQuoted = false } = {}) {
    const emptySkipped = { quotes: false, signature: false, forwarded: false };
    const emptyWords = { quotes: 0, signature: 0, forwarded: 0 };
    if (!rootEl) {
      return {
        text: "",
        segments: [],
        isSelectionOnly: Boolean(selectionRange),
        skipped: emptySkipped,
        skippedWords: emptyWords,
        includedQuoted: false,
      };
    }

    let rawText = "";
    const rawSegments = [];
    const skipped = { quotes: false, signature: false, forwarded: false };
    const skippedWords = { quotes: 0, signature: 0, forwarded: 0 };
    const included = Boolean(includeQuoted) && !selectionRange;

    // Selection mode defers line breaks (from <br> and block boundaries) and only
    // writes them between two pieces of selected text, so the lines outside the
    // selection never add leading or trailing blank lines.
    let pendingNewlines = 0;

    function appendLineBreak() {
      if (selectionRange) {
        pendingNewlines++;
      } else {
        rawText += "\n";
      }
    }

    function appendNewlineIfNeeded() {
      if (selectionRange) {
        if (pendingNewlines === 0 && rawText.length > 0 && !rawText.endsWith("\n")) {
          pendingNewlines = 1;
        }
        return;
      }
      if (rawText.length > 0 && !rawText.endsWith("\n")) {
        rawText += "\n";
      }
    }

    function appendTextSlice(textNode, startInNode, endInNode) {
      if (endInNode <= startInNode) return;
      const slice = textNode.nodeValue.slice(startInNode, endInNode);
      if (!slice) return;
      if (pendingNewlines > 0) {
        if (rawText.length > 0) {
          rawText += "\n".repeat(pendingNewlines);
        }
        pendingNewlines = 0;
      }
      const flatStart = rawText.length;
      rawText += slice;
      rawSegments.push({
        node: textNode,
        startInNode,
        endInNode,
        flatStart,
        flatEnd: rawText.length,
      });
    }

    function walk(node) {
      if (!node) return;

      if (node.nodeType === 1) {
        if (!selectionRange) {
          const category = getExclusionCategory(node);
          const keep = included && (category === "quotes" || category === "forwarded");
          if (category && !keep) {
            if (category in skipped) {
              skipped[category] = true;
              skippedWords[category] += countWords(textOf(node));
            }
            return;
          }
        }
        const tag = (node.tagName || "").toUpperCase();
        if (tag === "BR") {
          appendLineBreak();
          return;
        }
        const isBlock = BLOCK_TAGS.has(tag) && node !== rootEl;
        if (isBlock) {
          appendNewlineIfNeeded();
        }
        const children = node.childNodes || [];
        for (let i = 0; i < children.length; i++) {
          walk(children[i]);
        }
        if (isBlock) {
          appendNewlineIfNeeded();
        }
        return;
      }

      if (node.nodeType === 3) {
        const value = node.nodeValue || "";
        if (!value) return;

        if (!selectionRange) {
          appendTextSlice(node, 0, value.length);
          return;
        }

        // Check intersection with selectionRange
        if (typeof selectionRange.intersectsNode === "function" && !selectionRange.intersectsNode(node)) {
          return;
        }

        let start = 0;
        let end = value.length;
        if (node === selectionRange.startContainer) {
          start = Math.max(0, selectionRange.startOffset);
        }
        if (node === selectionRange.endContainer) {
          end = Math.min(value.length, selectionRange.endOffset);
        }
        appendTextSlice(node, start, end);
      }
    }

    walk(rootEl);

    if (selectionRange) {
      return {
        text: rawText,
        segments: rawSegments,
        isSelectionOnly: true,
        skipped: emptySkipped,
        skippedWords: emptyWords,
        includedQuoted: false,
      };
    }

    if (isPlainText) {
      const filtered = filterPlainTextQuotesAndSignature(rawText, rawSegments, { includeQuoted: included });
      if (filtered.skippedQuotes) skipped.quotes = true;
      if (filtered.skippedSignature) skipped.signature = true;
      skippedWords.quotes += filtered.quoteWords;
      skippedWords.signature += filtered.signatureWords;
      return {
        text: filtered.text,
        segments: filtered.segments,
        isSelectionOnly: false,
        skipped,
        skippedWords,
        includedQuoted: included,
      };
    }

    return {
      text: rawText,
      segments: rawSegments,
      isSelectionOnly: false,
      skipped,
      skippedWords,
      includedQuoted: included,
    };
  }

  /**
   * Score how well candidate position `idx` in `normalizedText` matches
   * `contextBefore` and `contextAfter`.
   */
  function scoreContextMatch(normalizedText, idx, originalLen, contextBefore, contextAfter) {
    let score = 0;
    const beforeNorm = normalizeSpacesForMatch(contextBefore || "");
    const afterNorm = normalizeSpacesForMatch(contextAfter || "");

    if (beforeNorm) {
      const actualBefore = normalizedText.slice(Math.max(0, idx - beforeNorm.length), idx);
      let matched = 0;
      const minLen = Math.min(actualBefore.length, beforeNorm.length);
      for (let i = 1; i <= minLen; i++) {
        if (actualBefore[actualBefore.length - i] === beforeNorm[beforeNorm.length - i]) {
          matched++;
        } else {
          break;
        }
      }
      score += matched * 3;
      if (actualBefore.endsWith(beforeNorm.trimEnd()) && beforeNorm.trimEnd().length > 0) {
        score += 20;
      }
    }

    if (afterNorm) {
      const actualAfter = normalizedText.slice(idx + originalLen, idx + originalLen + afterNorm.length);
      let matched = 0;
      const minLen = Math.min(actualAfter.length, afterNorm.length);
      for (let i = 0; i < minLen; i++) {
        if (actualAfter[i] === afterNorm[i]) {
          matched++;
        } else {
          break;
        }
      }
      score += matched * 3;
      if (actualAfter.startsWith(afterNorm.trimStart()) && afterNorm.trimStart().length > 0) {
        score += 20;
      }
    }

    return score;
  }

  /**
   * Match an array of LLM issue objects to exact, non-overlapping `[start, end)`
   * character offsets within `text`.
   */
  function matchIssuesToText(text, issues) {
    if (!text || !Array.isArray(issues) || issues.length === 0) {
      return [];
    }

    const normalizedText = normalizeSpacesForMatch(text);
    const occupied = []; // Array<[start, end]>
    const matched = [];
    let sequentialCursor = 0;

    function overlapsOccupied(start, end) {
      for (const [occStart, occEnd] of occupied) {
        if (start < occEnd && end > occStart) return true;
      }
      return false;
    }

    for (const issue of issues) {
      if (!issue || typeof issue.original !== "string" || !issue.original) continue;
      const needle = normalizeSpacesForMatch(issue.original);
      if (!needle) continue;

      const candidates = [];
      let searchFrom = 0;
      while (searchFrom <= normalizedText.length - needle.length) {
        const idx = normalizedText.indexOf(needle, searchFrom);
        if (idx === -1) break;
        if (!overlapsOccupied(idx, idx + needle.length)) {
          candidates.push(idx);
        }
        searchFrom = idx + 1;
      }

      if (candidates.length === 0) continue;

      let chosenIdx = candidates[0];
      if (candidates.length > 1) {
        let bestScore = -Infinity;
        for (const idx of candidates) {
          const ctxScore = scoreContextMatch(
            normalizedText,
            idx,
            needle.length,
            issue.contextBefore,
            issue.contextAfter,
          );
          const orderBonus = idx >= sequentialCursor ? 1 : 0;
          const totalScore = ctxScore * 10 + orderBonus;
          if (totalScore > bestScore) {
            bestScore = totalScore;
            chosenIdx = idx;
          }
        }
      }

      const start = chosenIdx;
      const end = chosenIdx + needle.length;
      occupied.push([start, end]);
      sequentialCursor = Math.max(sequentialCursor, end);

      matched.push({
        ...issue,
        start,
        end,
      });
    }

    matched.sort((a, b) => a.start - b.start);
    return matched;
  }

  /**
   * Convert a `[start, end)` flat offset span into DOM endpoints `{ startNode, startOffset, endNode, endOffset }`.
   */
  function resolveDomEndpoints(segments, start, end) {
    if (!Array.isArray(segments) || segments.length === 0 || end <= start) {
      return null;
    }

    let startNode = null;
    let startOffset = 0;
    let endNode = null;
    let endOffset = 0;

    for (const seg of segments) {
      if (!startNode && start >= seg.flatStart && start < seg.flatEnd) {
        startNode = seg.node;
        startOffset = seg.startInNode + (start - seg.flatStart);
      }
      if (end > seg.flatStart && end <= seg.flatEnd) {
        endNode = seg.node;
        endOffset = seg.startInNode + (end - seg.flatStart);
        break;
      }
    }

    // Handle edge case where start lands on a virtual newline before a segment
    if (!startNode) {
      for (const seg of segments) {
        if (seg.flatStart >= start && seg.flatStart < end) {
          startNode = seg.node;
          startOffset = seg.startInNode;
          break;
        }
      }
    }
    if (!endNode) {
      for (let i = segments.length - 1; i >= 0; i--) {
        const seg = segments[i];
        if (seg.flatEnd <= end && seg.flatEnd > start) {
          endNode = seg.node;
          endOffset = seg.endInNode;
          break;
        }
      }
    }

    if (!startNode || !endNode) return null;
    return { startNode, startOffset, endNode, endOffset };
  }

  /**
   * Apply a list of non-overlapping matched issues to a plain string (e.g. Subject line).
   */
  function applyIssuesToString(text, matchedIssues) {
    if (!text || !Array.isArray(matchedIssues) || matchedIssues.length === 0) {
      return text;
    }
    const sorted = [...matchedIssues].sort((a, b) => b.start - a.start);
    let result = text;
    for (const issue of sorted) {
      if (issue.start >= 0 && issue.end <= result.length && issue.end > issue.start) {
        result = result.slice(0, issue.start) + issue.replacement + result.slice(issue.end);
      }
    }
    return result;
  }

  /**
   * Count approximate words in text for confirmation display.
   */
  function countWords(text) {
    if (typeof text !== "string" || !text.trim()) return 0;
    return text.trim().split(/\s+/).length;
  }

  globalScope.__aiProofreaderComposeUtils = {
    getExclusionCategory,
    isExcludedElement,
    normalizeSpacesForMatch,
    filterPlainTextQuotesAndSignature,
    formatSkippedNotice,
    extractEditableContent,
    matchIssuesToText,
    resolveDomEndpoints,
    applyIssuesToString,
    countWords,
  };
})(globalThis);
