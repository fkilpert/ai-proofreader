/**
 * Compose editor script for AI Proofreader (Thunderbird 140+ ESR).
 *
 * - Extracts editable text (respecting explicit scope and HTML vs plain-text mode)
 * - Paints inline highlights strictly via the CSS Custom Highlight API (zero <span> injection)
 * - Mounts a Shadow DOM top bar and anchored issue popover only while visible, and scrubs
 *   every `[data-ai-proofreader-ui]` node on startup, dismiss, and before send so no
 *   placeholder element ever reaches recipients.
 */
(function initAiProofreaderCompose() {
  if (window.__aiProofreaderComposeInitialized) {
    return;
  }
  window.__aiProofreaderComposeInitialized = true;

  const utils = globalThis.__aiProofreaderComposeUtils;
  if (!utils) {
    console.error("[AI Proofreader] compose-utils.js was not loaded before compose.js.");
    return;
  }

  const HL_SPELLING = "ai-proofread-spelling";
  const HL_GRAMMAR = "ai-proofread-grammar";
  const HL_STYLE = "ai-proofread-style";
  const HL_SENDING = "ai-proofread-sending";
  const HL_ACTIVE = "ai-proofread-active";
  const ALL_HIGHLIGHT_NAMES = [HL_SPELLING, HL_GRAMMAR, HL_STYLE, HL_ACTIVE]
    .flatMap((name) => [name, `${name}-bg`]);
  const SETTINGS_STORAGE_KEY = "aiProofreaderSettings";
  // Grace period before a hover popover closes, long enough to move the
  // pointer from the highlighted word across the gap into the popover.
  const HOVER_HIDE_DELAY_MS = 450;
  // While a request runs, ping the background this often. Each message resets
  // Thunderbird's idle timer for the background event page, so it is not unloaded
  // mid-request, and the answer tells whether the request is still alive there.
  const KEEPALIVE_INTERVAL_MS = 10_000;
  // Show "lost contact" when no result arrives this long after the request's timeout.
  const WATCHDOG_GRACE_MS = 15_000;
  // The longest timeout "Retry with 2× timeout" may ask for (the settings maximum).
  const MAX_TIMEOUT_SECONDS = 300;

  const state = {
    lastExtracted: null,
    lastIsPlainText: false,
    // What the last results left out (skipped, skippedWords, includedQuoted, scope)
    lastSkipInfo: null,
    bodyIssues: [],     // Array<{ id, original, replacement, category, reason, range }>
    subjectText: "",
    subjectIssues: [],  // Array<{ id, original, replacement, category, reason, start, end }>
    subjectNotice: "",
    activeIssue: null,  // { scope: "body" | "subject", issue, pinned: boolean, anchorRect }
    modelUsed: "",
    loadingModel: "",
    loadingThinking: "",
    lastStats: null,
    // Total time of the last request in ms (from the background), shown in the results bar
    lastDurationMs: null,
    loadingLabelEl: null,
    // The metrics pill of the loading bar (tokens, speed, countdown)
    loadingMetrics: null,
    // "underline" (wavy lines) or "background" (tinted backgrounds), from Settings
    highlightStyle: "background",
    // Countdown shown while a request runs, based on past request durations
    countdownTimer: null,
    // Keep-alive pings and watchdog for the running request (see startRequestWatch)
    keepAliveTimer: null,
    watchdogTimer: null,
    keepAliveFailures: 0,
    watchedRequestSeq: 0,
    watchedInstance: null,
    loadingStartedAt: 0,
    loadingTimeoutMs: 0,
    // Model and thinking level of the last results, shown as a tag in the results bar
    resultModel: "",
    resultThinking: "",
    // Interactive model & reasoning-effort controls state (confirm, results, error bars)
    barConfig: null,
    resultsRunModel: "",
    resultsRunThinkingLevel: "",
    confirmCharCount: 0,
    refreshingModels: false,
    pendingConfigUpdate: null,
    // Re-applies saved settings to the model controls on screen (set while a bar shows them)
    syncBarControls: null,
    // The model or effort dropdown whose list is open (see createDropdown)
    openDropdown: null,
    // Set when the chosen thinking level was not used (rejected by the server)
    thinkingNotice: "",
    isSelectionOnly: false,
    triggeredBySend: false,
    lastScope: "auto",
    // Issues the last results started with, to tell "none found" from "all resolved"
    foundCount: 0,
    // Statistics key of the last results, for counting accepted and ignored suggestions
    statsKey: "",
    // Quoted and forwarded text was included for the current request ("Include" button)
    lastIncludeQuoted: false,
    // Ranges of the text being sent, shown in pale mint until results arrive
    sendingRanges: [],
    currentRequestSeq: 0,
    barVisible: false,
    // Which bar is showing: "results" | "loading" | "confirm" | "error" | "info" | "send_warning" | null
    barMode: null,
    barCollapsed: false,
    hoverHideTimer: null,
    hoverCheckTimer: null,
    overlayHost: null,
    shadowRoot: null,
    barContainer: null,
    popoverEl: null,
  };

  /* ------------------------------------------------------------------------
   * Shadow DOM Overlay Host (mounted only while bar or popover is visible)
   * --------------------------------------------------------------------- */

  const OVERLAY_STYLES = `
    :host {
      all: initial;
      color-scheme: light dark;
      --bg: #ffffff;
      --bg-subtle: #f3f5f8;
      --border: #d5dce6;
      --text: #1b2230;
      --text-muted: #5a6475;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --apply: #16a34a;
      --apply-hover: #15803d;
      --primary-text: #ffffff;
      --spelling: #dc2626;
      --spelling-bg: rgba(220, 38, 38, 0.12);
      --grammar: #2563eb;
      --grammar-bg: rgba(37, 99, 235, 0.12);
      --style: #9333ea;
      --style-bg: rgba(147, 51, 234, 0.12);
      --success: #15803d;
      --warn: #b45309;
      --warn-bg: #fef3c7;
      --danger: #b91c1c;
      --danger-bg: #fee2e2;
      --shadow: 0 6px 20px rgba(15, 23, 42, 0.16);
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      line-height: 1.4;
    }

    @media (prefers-color-scheme: dark) {
      :host {
        --bg: #232730;
        --bg-subtle: #2d333f;
        --border: #3d4554;
        --text: #eef1f6;
        --text-muted: #a3adbc;
        --primary: #3b82f6;
        --primary-hover: #60a5fa;
        --apply: #16a34a;
        --apply-hover: #22c55e;
        --spelling: #f87171;
        --spelling-bg: rgba(248, 113, 113, 0.18);
        --grammar: #60a5fa;
        --grammar-bg: rgba(96, 165, 250, 0.18);
        --style: #c084fc;
        --style-bg: rgba(192, 132, 252, 0.18);
        --success: #4ade80;
        --warn: #fbbf24;
        --warn-bg: rgba(245, 158, 11, 0.2);
        --danger: #fca5a5;
        --danger-bg: rgba(220, 38, 38, 0.24);
        --shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      }
    }

    /* Text marker highlight style: pills and the subject preview use the same
       highlighter colours as the words in the email. */
    :host([data-highlight-style="background"]) {
      --spelling: #a3195b;
      --spelling-bg: rgba(255, 64, 160, 0.3);
      --grammar: #7a5c00;
      --grammar-bg: rgba(255, 230, 0, 0.55);
      --style: #2f6b12;
      --style-bg: rgba(80, 230, 40, 0.38);
    }

    @media (prefers-color-scheme: dark) {
      :host([data-highlight-style="background"]) {
        --spelling: #ff9ccc;
        --spelling-bg: rgba(255, 64, 160, 0.32);
        --grammar: #ffe766;
        --grammar-bg: rgba(255, 220, 0, 0.24);
        --style: #9cf27c;
        --style-bg: rgba(80, 230, 40, 0.24);
      }
    }

    :host([data-highlight-style="background"]) .subject-issue {
      text-decoration-line: none;
    }

    * { box-sizing: border-box; }

    .bar-wrap {
      padding: 8px 10px 4px;
      pointer-events: none;
      display: flex;
      justify-content: center;
    }

    .bar-wrap.collapsed {
      justify-content: flex-end;
    }

    .bar {
      position: relative;
      pointer-events: auto;
      width: 100%;
      /* Wide enough for a typical results bar in full (about 930 px) */
      max-width: 1000px;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      box-shadow: var(--shadow);
      padding: 7px 10px 7px 12px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .bar.compact-pill {
      width: auto;
      padding: 5px 10px;
      border-radius: 999px;
      flex-direction: row;
      align-items: center;
      gap: 8px;
      cursor: pointer;
    }

    /*
     * Every bar is one row that never wraps: status · counts · selection · model ·
     * thinking · metrics · skipped … actions · – ×. When space runs out, text is cut
     * with "…" in this order: model name, metrics, skipped pill (flex-shrink weights
     * and min-widths below). Status, thinking level and buttons keep their size.
     */
    .bar-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: nowrap;
      /* The same height in every bar, with or without buttons */
      min-height: 26px;
    }

    .bar-left {
      display: flex;
      align-items: center;
      gap: 7px;
      flex-wrap: nowrap;
      flex: 1 1 auto;
      min-width: 0;
      /* Too narrow even after shrinking: cut at the side, never under the buttons.
         Only sideways, so the open model and thinking lists still drop down. */
      overflow-x: clip;
    }

    .bar-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: nowrap;
      flex-shrink: 0;
    }

    .title {
      font-weight: 600;
      font-size: 13px;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .status {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      flex-shrink: 0;
    }

    /* The status of every bar is a title; its colour says how it ended. */
    .title-success { color: var(--success); }
    .title-danger  { color: var(--danger); }
    .title-warn    { color: var(--warn); }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      white-space: nowrap;
      flex-shrink: 0;
    }

    /* Suggestion counts: the number in the category's highlight colour */
    .pill-count {
      justify-content: center;
      min-width: 22px;
      padding: 2px 7px;
      font-variant-numeric: tabular-nums;
    }

    /* Tokens, speed and time, in every bar the same pill */
    .pill-metrics {
      display: inline-block;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 52px;
      flex-shrink: 10;
      background: var(--bg-subtle);
      color: var(--text-muted);
      border: 1px solid var(--border);
      font-variant-numeric: tabular-nums;
    }

    /* Quoted or forwarded text that was not sent; a click includes it */
    .pill-skipped {
      display: inline-block;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 40px;
      flex-shrink: 0.1;
      background: transparent;
      color: var(--text-muted);
      border: 1px dashed var(--border);
      font: inherit;
      font-size: 11.5px;
      font-weight: 600;
    }

    button.pill-skipped { cursor: pointer; }
    button.pill-skipped:hover:not(:disabled) { border-color: var(--primary); color: var(--text); }
    button.pill-skipped:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }

    .pill-spelling { background: var(--spelling-bg); color: var(--spelling); }
    .pill-grammar  { background: var(--grammar-bg); color: var(--grammar); }
    .pill-style    { background: var(--style-bg); color: var(--style); }
    .pill-success  { background: rgba(21, 128, 61, 0.14); color: var(--success); }
    /* Selection only: shown the same way in the confirm, loading and results bars */
    .pill-scope {
      background: var(--bg-subtle);
      color: var(--text);
      border: 1px solid var(--border);
    }
    .pill-warn     { background: var(--warn-bg); color: var(--warn); }
    .pill-danger   { background: var(--danger-bg); color: var(--danger); }
    .pill-stats {
      background: var(--bg-subtle);
      color: var(--text);
      border: 1px solid var(--border);
      font-variant-numeric: tabular-nums;
    }

    .hidden {
      display: none !important;
    }

    /* Interactive Model + Effort switcher shown directly in the confirm, results, and error bars. */
    /* A grid, so the element can only shrink as far as its model column (min 80 px)
       allows; the thinking level keeps its width. */
    .model-controls {
      display: inline-grid;
      grid-auto-flow: column;
      grid-template-columns: minmax(80px, max-content) auto auto auto;
      align-items: center;
      /* Shrink weights 1000 : 10 : 0.1 (model, metrics, skipped): flex shrinks in
         proportion, so the next one only gives way once the previous is at its minimum. */
      flex-shrink: 1000;
      gap: 4px;
      padding: 1px 6px 1px 4px;
      border-radius: 999px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      max-width: 100%;
    }

    /* Model and effort dropdowns: buttons with a list below (see createDropdown). */
    .dd {
      position: relative;
      display: inline-flex;
      flex-shrink: 0;
    }

    /* The model name is the first to shrink (its grid column, see .model-controls) */
    .dd-model {
      min-width: 0;
    }

    .dd-model .bar-select-model {
      flex: 1 1 auto;
    }

    .bar-select {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      border: none;
      background: transparent;
      color: var(--text);
      font: inherit;
      font-size: 11.5px;
      font-weight: 600;
      padding: 2px 4px;
      border-radius: 4px;
      cursor: pointer;
      min-width: 0;
    }

    .bar-select:hover:not(:disabled),
    .bar-select[aria-expanded="true"] {
      background: var(--bg);
    }

    .bar-select:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 1px;
    }

    .bar-select:disabled {
      opacity: 0.65;
      cursor: default;
    }

    .dd-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .dd-chevron {
      flex-shrink: 0;
      color: var(--text-muted);
      font-size: 10px;
    }

    .bar-select-model {
      max-width: 170px;
      /* A short name in the 80 px minimum: the chevron at the end, as in a select */
      justify-content: space-between;
    }

    /* The thinking level never shrinks */
    .bar-select-thinking {
      min-width: max-content;
    }

    .dd-list {
      position: absolute;
      top: calc(100% + 4px);
      left: 0;
      z-index: 10;
      display: flex;
      flex-direction: column;
      min-width: 100%;
      max-width: 340px;
      max-height: 280px;
      overflow-y: auto;
      padding: 4px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      box-shadow: var(--shadow);
    }

    .dd-option {
      /* Never squeeze rows to fit the list's max-height (overflow: hidden would let
         flex shrink them below their text); the list scrolls instead. */
      flex: none;
      border: none;
      background: transparent;
      color: var(--text);
      font: inherit;
      font-size: 12px;
      text-align: left;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      padding: 5px 8px;
      border-radius: 5px;
      cursor: pointer;
    }

    .dd-option:hover,
    .dd-option:focus {
      background: var(--bg-subtle);
      outline: none;
    }

    /* "Reload model list" at the end of the model list */
    .dd-action {
      margin-top: 3px;
      border-top: 1px solid var(--border);
      border-radius: 0 0 5px 5px;
      color: var(--text-muted);
    }

    .dd-option[aria-selected="true"] {
      color: var(--primary);
      font-weight: 600;
    }

    /* The loading bar shows the same model and effort element, locked while it runs. */
    .model-controls.locked .dd-chevron {
      display: none;
    }

    .model-controls.locked .bar-select:disabled {
      opacity: 1;
      cursor: default;
    }

    .controls-sep {
      width: 1px;
      height: 14px;
      background: var(--border);
      flex-shrink: 0;
    }

    .controls-label {
      color: var(--text-muted);
      font-size: 11px;
      font-weight: 500;
      white-space: nowrap;
      user-select: none;
    }

    /* Not even the shortest forms fit (see fitBarRows): whole elements go,
       least important first, instead of one cut in half at the side. */
    .bar-left.fit-no-metrics .pill-metrics,
    .bar-left.fit-no-label .controls-label,
    .bar-left.fit-no-skipped .pill-skipped {
      display: none;
    }

    /* Progress of the loading bar, along its bottom edge: no extra row */
    .eta-track {
      position: absolute;
      left: 12px;
      right: 12px;
      bottom: 2px;
      height: 2px;
      border-radius: 999px;
      background: var(--bg-subtle);
      overflow: hidden;
    }

    .eta-fill {
      height: 100%;
      width: 0;
      background: var(--primary);
      transition: width 0.25s linear;
    }

    /* A notice line: only for something that needs attention, one line each */
    .notice {
      display: flex;
      align-items: baseline;
      gap: 6px;
      font-size: 12px;
      color: var(--text);
    }

    .notice-icon {
      flex-shrink: 0;
      font-weight: 700;
    }

    .notice-danger .notice-icon { color: var(--danger); }
    .notice-warn .notice-icon { color: var(--warn); }

    .subject-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 9px;
      border-radius: 7px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      flex-wrap: wrap;
    }

    .subject-text {
      font-size: 12.5px;
      word-break: break-word;
    }

    .subject-label {
      font-weight: 600;
      color: var(--text-muted);
      margin-right: 6px;
    }

    .subject-issue {
      cursor: pointer;
      border-radius: 3px;
      padding: 0 2px;
      text-decoration-line: underline;
      text-decoration-style: wavy;
      text-decoration-thickness: 2px;
    }

    .subject-issue:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 1px;
    }

    .subject-issue.spelling { text-decoration-color: var(--spelling); background: var(--spelling-bg); }
    .subject-issue.grammar  { text-decoration-color: var(--grammar); background: var(--grammar-bg); }
    .subject-issue.style    { text-decoration-color: var(--style); background: var(--style-bg); }

    .btn {
      border: 1px solid var(--border);
      background: var(--bg-subtle);
      color: var(--text);
      border-radius: 6px;
      padding: 4px 10px;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }

    .btn:hover:not(:disabled) { border-color: var(--primary); }
    .btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }

    .btn-primary {
      background: var(--primary);
      border-color: var(--primary);
      color: var(--primary-text);
    }

    .btn-primary:hover:not(:disabled) { background: var(--primary-hover); }

    /* Green: changes the email (Correct all). Blue stays for sending a request. */
    .btn-apply {
      background: var(--apply);
      border-color: var(--apply);
      color: #ffffff;
    }

    .btn-apply:hover:not(:disabled) { background: var(--apply-hover); }

    .btn-small { padding: 1px 8px; font-size: 11px; }

    .btn-danger {
      background: var(--danger-bg);
      border-color: transparent;
      color: var(--danger);
    }

    .btn-icon {
      border: none;
      background: transparent;
      color: var(--text-muted);
      cursor: pointer;
      font-size: 15px;
      line-height: 1;
      padding: 2px 5px;
      border-radius: 5px;
    }

    .btn-icon:hover {
      background: var(--bg-subtle);
      color: var(--text);
    }

    .btn-icon:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 1px;
    }

    .spinner {
      width: 14px;
      height: 14px;
      border: 2px solid var(--border);
      border-top-color: var(--primary);
      border-radius: 50%;
      animation: spin 0.75s linear infinite;
      flex-shrink: 0;
    }

    @keyframes spin {
      to { transform: rotate(360deg); }
    }

    .popover {
      position: fixed;
      z-index: 2147483645;
      width: min(320px, calc(100vw - 20px));
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      box-shadow: var(--shadow);
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .popover.hidden {
      display: none;
    }

    .popover-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .popover-diff {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 13px;
    }

    .orig-text {
      text-decoration: line-through;
      color: var(--text-muted);
      word-break: break-word;
    }

    .arrow {
      color: var(--text-muted);
      font-size: 12px;
    }

    .replacement-btn {
      background: var(--primary);
      color: var(--primary-text);
      border: none;
      border-radius: 6px;
      padding: 4px 10px;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      text-align: left;
      word-break: break-word;
    }

    .replacement-btn:hover {
      background: var(--primary-hover);
    }

    .replacement-btn:focus-visible {
      outline: 2px solid var(--text);
      outline-offset: 2px;
    }

    .popover-reason {
      margin: 0;
      font-size: 12.5px;
      color: var(--text-muted);
    }

    .popover-footer {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
      padding-top: 2px;
    }
  `;

  /**
   * Remove ALL overlay host elements in the document (including any stale
   * placeholder saved into a reopened draft inside <body> or <html>).
   */
  function removeAllOverlayHosts() {
    if (typeof document.querySelectorAll === "function") {
      const stale = document.querySelectorAll("[data-ai-proofreader-ui]");
      for (const el of stale) {
        el.remove();
      }
    }
    if (state.overlayHost) {
      state.overlayHost.remove();
    }
    state.overlayHost = null;
    state.shadowRoot = null;
    state.barContainer = null;
    state.popoverEl = null;
  }

  function syncOverlayMount() {
    if (!state.barVisible && !state.activeIssue) {
      removeAllOverlayHosts();
    }
  }

  function ensureOverlay() {
    if (state.overlayHost && state.overlayHost.isConnected) {
      return;
    }
    // Scrub any stale nodes before mounting a fresh host
    removeAllOverlayHosts();

    const host = document.createElement("div");
    host.setAttribute("data-ai-proofreader-ui", "true");
    host.setAttribute("contenteditable", "false");
    host.setAttribute("data-highlight-style", state.highlightStyle);
    // Sticky, in-flow block placed before <body>: while the bar shows, it takes
    // up its own height and pushes the email text down instead of covering it.
    // With no bar (popover only) the host is empty and has zero height.
    host.style.cssText = "all: initial; display: block; position: sticky; top: 0; z-index: 2147483640;";

    const shadow = host.attachShadow({ mode: "open" });

    const styleEl = document.createElement("style");
    styleEl.textContent = OVERLAY_STYLES;

    const barContainer = document.createElement("div");
    barContainer.setAttribute("role", "status");
    barContainer.setAttribute("aria-live", "polite");

    const popoverEl = document.createElement("div");
    popoverEl.className = "popover hidden";
    popoverEl.setAttribute("role", "dialog");
    popoverEl.setAttribute("aria-label", "Proofreading suggestion");

    // Reaching the popover with the pointer, focusing it or pressing in it
    // means the user is working with it: pin it so it stays open.
    popoverEl.addEventListener("mouseenter", pinActivePopover);
    popoverEl.addEventListener("focusin", pinActivePopover);
    popoverEl.addEventListener("pointerdown", pinActivePopover);
    popoverEl.addEventListener("mouseleave", () => {
      if (state.activeIssue && !state.activeIssue.pinned) {
        scheduleHidePopover();
      }
    });
    popoverEl.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        hidePopover({ restoreEditorFocus: true });
      }
    });

    shadow.append(styleEl, barContainer, popoverEl);
    // Attach to documentElement (sibling of <body>), NEVER inside <body>!
    // Insert it before <body> so the in-flow bar sits above the email text.
    const body = document.body;
    if (body && body.parentNode === document.documentElement) {
      document.documentElement.insertBefore(host, body);
    } else {
      document.documentElement.appendChild(host);
    }

    state.overlayHost = host;
    state.shadowRoot = shadow;
    state.barContainer = barContainer;
    state.popoverEl = popoverEl;
  }

  // Immediately scrub any stale placeholder left over from a reopened saved draft
  removeAllOverlayHosts();

  /* ------------------------------------------------------------------------
   * CSS Custom Highlight API Management
   * --------------------------------------------------------------------- */

  function clearCssHighlights() {
    if (typeof CSS === "undefined" || !CSS.highlights) return;
    for (const name of ALL_HIGHLIGHT_NAMES) {
      CSS.highlights.delete(name);
    }
  }

  /**
   * The text being sent, in pale mint: shown with the confirm and loading bars,
   * kept on an error until Retry or until the bar is closed, removed when results
   * arrive. Like the issue highlights it never changes the email's DOM.
   */
  function rangesFromSegments(segments) {
    const ranges = [];
    for (const seg of segments || []) {
      if (!seg?.node || seg.endInNode <= seg.startInNode) continue;
      try {
        const range = document.createRange();
        range.setStart(seg.node, seg.startInNode);
        range.setEnd(seg.node, seg.endInNode);
        ranges.push(range);
      } catch {
        // The node changed since extraction
      }
    }
    return ranges;
  }

  function showSendingHighlight() {
    if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") return;
    const live = state.sendingRanges.filter((r) => document.body.contains(r.startContainer));
    if (live.length === 0) {
      CSS.highlights.delete(HL_SENDING);
      return;
    }
    CSS.highlights.set(HL_SENDING, new Highlight(...live));
  }

  function clearSendingHighlight() {
    state.sendingRanges = [];
    if (typeof CSS !== "undefined" && CSS.highlights) CSS.highlights.delete(HL_SENDING);
  }

  /**
   * Each highlight style has its own set of names, styled in compose.css. Choosing
   * the name here avoids adding any class or attribute to the email's own DOM.
   */
  function highlightName(base) {
    return state.highlightStyle === "background" ? `${base}-bg` : base;
  }

  /** Lets the bar and popover CSS match the chosen highlight style. */
  function syncOverlayHighlightStyle() {
    if (state.overlayHost) {
      state.overlayHost.setAttribute("data-highlight-style", state.highlightStyle);
    }
  }

  function setHighlightStyle(style) {
    const next = style === "underline" ? "underline" : "background";
    if (next === state.highlightStyle) return;
    state.highlightStyle = next;
    syncOverlayHighlightStyle();
    if (state.bodyIssues.length > 0 || state.activeIssue) {
      syncCssHighlights();
    }
  }

  function syncCssHighlights() {
    if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") {
      return;
    }
    // Drop the other style's highlights; the current style's are set below.
    clearCssHighlights();
    const buckets = {
      spelling: [],
      grammar: [],
      style: [],
    };

    for (const issue of state.bodyIssues) {
      if (!issue.range || issue.range.collapsed) continue;
      if (issue.category === "spelling") buckets.spelling.push(issue.range);
      else if (issue.category === "style") buckets.style.push(issue.range);
      else buckets.grammar.push(issue.range);
    }

    if (buckets.spelling.length > 0) {
      CSS.highlights.set(highlightName(HL_SPELLING), new Highlight(...buckets.spelling));
    }

    if (buckets.grammar.length > 0) {
      CSS.highlights.set(highlightName(HL_GRAMMAR), new Highlight(...buckets.grammar));
    }

    if (buckets.style.length > 0) {
      CSS.highlights.set(highlightName(HL_STYLE), new Highlight(...buckets.style));
    }

    if (state.activeIssue?.scope === "body" && state.activeIssue.issue?.range) {
      CSS.highlights.set(highlightName(HL_ACTIVE), new Highlight(state.activeIssue.issue.range));
    }
  }

  function getUnresolvedCount() {
    return state.bodyIssues.length + state.subjectIssues.length;
  }

  function notifyUnresolvedCount() {
    browser.runtime
      .sendMessage({ type: "UPDATE_UNRESOLVED_COUNT", count: getUnresolvedCount() })
      .catch(() => {});
  }

  function isStaleRequestSeq(requestSeq) {
    return typeof requestSeq === "number" && requestSeq > 0 && requestSeq < state.currentRequestSeq;
  }

  function recordRequestSeq(requestSeq) {
    if (typeof requestSeq === "number" && requestSeq > state.currentRequestSeq) {
      state.currentRequestSeq = requestSeq;
    }
  }

  /* ------------------------------------------------------------------------
   * Popover Rendering, Positioning & Keyboard Navigation
   * --------------------------------------------------------------------- */

  function hidePopover({ restoreEditorFocus = false } = {}) {
    clearTimeout(state.hoverHideTimer);
    state.activeIssue = null;
    if (state.popoverEl) {
      state.popoverEl.classList.add("hidden");
      state.popoverEl.textContent = "";
    }
    syncCssHighlights();
    syncOverlayMount();
    if (restoreEditorFocus && document.body && typeof document.body.focus === "function") {
      document.body.focus();
    }
  }

  /**
   * Keeps the open popover up until the user closes it (Esc, ×, click
   * elsewhere, scroll) or acts on it. Hover timers never close a pinned one.
   * Pinning on arrival matters: resting the pointer on a button shows its
   * tooltip, and Thunderbird may then report the pointer as gone.
   */
  function pinActivePopover() {
    clearTimeout(state.hoverCheckTimer);
    clearTimeout(state.hoverHideTimer);
    if (state.activeIssue) state.activeIssue.pinned = true;
  }

  function scheduleHidePopover() {
    clearTimeout(state.hoverHideTimer);
    state.hoverHideTimer = setTimeout(() => {
      if (state.activeIssue && !state.activeIssue.pinned) {
        hidePopover();
      }
    }, HOVER_HIDE_DELAY_MS);
  }

  function positionPopover(anchorRect) {
    if (!state.popoverEl || !anchorRect) return;
    const pop = state.popoverEl;
    pop.classList.remove("hidden");
    pop.style.left = "0px";
    pop.style.top = "0px";

    const popRect = pop.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    let left = anchorRect.left;
    if (left + popRect.width > vw - margin) {
      left = Math.max(margin, vw - popRect.width - margin);
    }
    if (left < margin) left = margin;

    let top = anchorRect.bottom + 6;
    if (top + popRect.height > vh - margin) {
      const aboveTop = anchorRect.top - popRect.height - 6;
      if (aboveTop >= margin) {
        top = aboveTop;
      } else {
        top = Math.max(margin, vh - popRect.height - margin);
      }
    }

    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function showIssuePopover(scope, issue, anchorRect, { pinned = false, focusReplacement = false } = {}) {
    ensureOverlay();
    clearTimeout(state.hoverHideTimer);

    state.activeIssue = { scope, issue, pinned, anchorRect };
    syncCssHighlights();

    const pop = state.popoverEl;
    pop.textContent = "";

    const header = document.createElement("div");
    header.className = "popover-header";

    const catPill = document.createElement("span");
    const catClass = issue.category === "spelling"
      ? "pill-spelling"
      : issue.category === "style"
        ? "pill-style"
        : "pill-grammar";
    catPill.className = `pill ${catClass}`;
    catPill.textContent =
      (scope === "subject" ? "Subject • " : "") +
      issue.category.charAt(0).toUpperCase() +
      issue.category.slice(1);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn-icon";
    closeBtn.textContent = "×";
    closeBtn.title = "Close (Esc)";
    closeBtn.setAttribute("aria-label", "Close suggestion");
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      hidePopover({ restoreEditorFocus: true });
    });
    header.append(catPill, closeBtn);

    const diffRow = document.createElement("div");
    diffRow.className = "popover-diff";

    const origSpan = document.createElement("span");
    origSpan.className = "orig-text";
    origSpan.textContent = issue.original;

    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.textContent = "→";

    const replBtn = document.createElement("button");
    replBtn.type = "button";
    replBtn.className = "replacement-btn";
    replBtn.textContent = issue.replacement === "" ? "(delete)" : issue.replacement;
    replBtn.title = "Apply suggestion";
    replBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (scope === "body") {
        applyBodyIssue(issue);
      } else {
        applySubjectIssue(issue);
      }
    });
    diffRow.append(origSpan, arrow, replBtn);

    const reasonEl = document.createElement("p");
    reasonEl.className = "popover-reason";
    reasonEl.textContent = issue.reason || "";

    const footer = document.createElement("div");
    footer.className = "popover-footer";

    const ignoreBtn = document.createElement("button");
    ignoreBtn.type = "button";
    ignoreBtn.className = "btn";
    ignoreBtn.textContent = "Ignore";
    ignoreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      dismissIssue(scope, issue.id, { restoreEditorFocus: true });
    });

    const alwaysIgnoreBtn = document.createElement("button");
    alwaysIgnoreBtn.type = "button";
    alwaysIgnoreBtn.className = "btn";
    alwaysIgnoreBtn.textContent = "Always ignore";
    alwaysIgnoreBtn.title = "Save to your personal ignore list";
    alwaysIgnoreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      alwaysIgnoreTerm(issue.original, { restoreEditorFocus: true });
    });

    footer.append(ignoreBtn, alwaysIgnoreBtn);
    pop.append(header, diffRow, reasonEl, footer);

    positionPopover(anchorRect);

    if (focusReplacement) {
      replBtn.focus();
    }
  }

  /**
   * Keyboard navigation ("Next suggestion" shortcut):
   * Moves caret to the next highlighted issue, scrolls it into view, and opens its
   * popover with focus placed on the replacement button.
   */
  function focusNextSuggestion() {
    const validBody = state.bodyIssues.filter(
      (issue) =>
        issue.range
        && !issue.range.collapsed
        && document.body
        && document.body.contains(issue.range.startContainer),
    );
    const ordered = [
      ...validBody.map((issue) => ({ scope: "body", issue })),
      ...[...state.subjectIssues]
        .sort((a, b) => a.start - b.start)
        .map((issue) => ({ scope: "subject", issue })),
    ];

    if (ordered.length === 0) {
      return { ok: false, count: 0 };
    }

    let nextIndex = 0;
    if (state.activeIssue) {
      const currentIdx = ordered.findIndex(
        (entry) =>
          entry.scope === state.activeIssue.scope
          && entry.issue.id === state.activeIssue.issue?.id,
      );
      if (currentIdx !== -1) {
        nextIndex = (currentIdx + 1) % ordered.length;
      }
    }

    const target = ordered[nextIndex];
    if (target.scope === "body") {
      const range = target.issue.range;
      const startEl = range.startContainer.nodeType === 1
        ? range.startContainer
        : range.startContainer.parentElement;
      if (startEl && typeof startEl.scrollIntoView === "function") {
        startEl.scrollIntoView({ block: "nearest", inline: "nearest" });
      }

      try {
        const sel = window.getSelection();
        if (sel) {
          const caret = document.createRange();
          caret.setStart(range.startContainer, range.startOffset);
          caret.collapse(true);
          sel.removeAllRanges();
          sel.addRange(caret);
        }
      } catch {
        // Ignore selection positioning errors
      }

      const rects = typeof range.getClientRects === "function" ? range.getClientRects() : [];
      const rect = rects[0] || (typeof range.getBoundingClientRect === "function"
        ? range.getBoundingClientRect()
        : { left: 16, top: 64, bottom: 84, right: 100 });
      showIssuePopover("body", target.issue, rect, { pinned: true, focusReplacement: true });
      return { ok: true, scope: "body", issueId: target.issue.id };
    }

    // Subject issue: ensure results bar is expanded so the subject chip is rendered
    if (state.barCollapsed) {
      state.barCollapsed = false;
      renderResultsBar();
    }
    const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(target.issue.id)
      : String(target.issue.id).replace(/"/g, '\\"');
    const subjSpan = state.shadowRoot?.querySelector(
      `.subject-issue[data-issue-id="${escapedId}"]`,
    );
    const rect = subjSpan
      ? subjSpan.getBoundingClientRect()
      : { left: 16, top: 64, bottom: 84, right: 100 };
    showIssuePopover("subject", target.issue, rect, { pinned: true, focusReplacement: true });
    return { ok: true, scope: "subject", issueId: target.issue.id };
  }

  /* ------------------------------------------------------------------------
   * Applying & Dismissing Suggestions (Undo-Friendly + Live Subject Checks)
   * --------------------------------------------------------------------- */

  /** Tell the statistics how many suggestions were applied or dismissed. */
  function reportFeedback({ accepted = 0, ignored = 0 }) {
    if (!state.statsKey || (!accepted && !ignored)) return;
    browser.runtime
      .sendMessage({ type: "STATS_FEEDBACK", statsKey: state.statsKey, accepted, ignored })
      .catch(() => {});
  }

  function applyBodyIssue(issue, { silent = false } = {}) {
    if (!issue?.range || !document.body) return;
    const range = issue.range;

    try {
      const sel = window.getSelection();
      document.body.focus();
      sel.removeAllRanges();
      sel.addRange(range);

      const expectedAfter = issue.replacement;
      const inserted = typeof document.execCommand === "function"
        ? document.execCommand("insertText", false, expectedAfter)
        : false;
      if (!inserted) {
        range.deleteContents();
        if (expectedAfter) {
          range.insertNode(document.createTextNode(expectedAfter));
        }
      }
      sel.collapseToEnd();
    } catch (err) {
      console.error("[AI Proofreader] Failed to apply body replacement:", err);
    }

    state.bodyIssues = state.bodyIssues.filter((item) => item.id !== issue.id);
    if (!silent) {
      reportFeedback({ accepted: 1 });
      hidePopover({ restoreEditorFocus: true });
      syncCssHighlights();
      refreshResultsBar();
      notifyUnresolvedCount();
    }
  }

  async function fetchLiveSubject() {
    const resp = await browser.runtime.sendMessage({ type: "GET_SUBJECT" }).catch(() => null);
    if (resp && resp.ok && typeof resp.subject === "string") {
      return resp.subject;
    }
    return state.subjectText;
  }

  async function applySubjectIssue(issue) {
    const liveSubject = await fetchLiveSubject();
    const rematchedList = utils.matchIssuesToText(liveSubject, [issue]);

    if (rematchedList.length === 0) {
      state.subjectText = liveSubject;
      const remainingRaw = state.subjectIssues.filter((item) => item.id !== issue.id);
      state.subjectIssues = utils.matchIssuesToText(liveSubject, remainingRaw);
      state.subjectNotice = "Subject changed since proofreading — outdated suggestion removed.";
      hidePopover({ restoreEditorFocus: true });
      refreshResultsBar();
      notifyUnresolvedCount();
      return;
    }

    const updatedSubject = utils.applyIssuesToString(liveSubject, rematchedList);
    const resp = await browser.runtime
      .sendMessage({
        type: "APPLY_SUBJECT",
        subject: updatedSubject,
        expectedSubject: liveSubject,
      })
      .catch(() => ({ ok: false }));

    if (resp && resp.reason === "subject_changed") {
      const latestSubject = typeof resp.currentSubject === "string" ? resp.currentSubject : liveSubject;
      state.subjectText = latestSubject;
      state.subjectIssues = utils.matchIssuesToText(latestSubject, state.subjectIssues);
      state.subjectNotice = "Subject changed before applying fix — your edit was kept.";
      hidePopover({ restoreEditorFocus: true });
      refreshResultsBar();
      notifyUnresolvedCount();
      return;
    }

    if (!resp || !resp.ok) {
      return;
    }

    state.subjectText = updatedSubject;
    state.subjectNotice = "";
    reportFeedback({ accepted: 1 });
    const remainingRaw = state.subjectIssues.filter((item) => item.id !== issue.id);
    state.subjectIssues = utils.matchIssuesToText(state.subjectText, remainingRaw);
    hidePopover({ restoreEditorFocus: true });
    refreshResultsBar();
    notifyUnresolvedCount();
  }

  /** Returns how many subject fixes were applied. */
  async function applyAllSubjectIssues() {
    if (state.subjectIssues.length === 0) return 0;
    const liveSubject = await fetchLiveSubject();
    const rematched = utils.matchIssuesToText(liveSubject, state.subjectIssues);

    if (rematched.length === 0) {
      state.subjectText = liveSubject;
      state.subjectIssues = [];
      state.subjectNotice = "Subject changed since proofreading — outdated suggestions removed.";
      hidePopover({ restoreEditorFocus: true });
      refreshResultsBar();
      notifyUnresolvedCount();
      return 0;
    }

    const droppedCount = state.subjectIssues.length - rematched.length;
    const updatedSubject = utils.applyIssuesToString(liveSubject, rematched);
    const resp = await browser.runtime
      .sendMessage({
        type: "APPLY_SUBJECT",
        subject: updatedSubject,
        expectedSubject: liveSubject,
      })
      .catch(() => ({ ok: false }));

    if (resp && resp.reason === "subject_changed") {
      const latestSubject = typeof resp.currentSubject === "string" ? resp.currentSubject : liveSubject;
      state.subjectText = latestSubject;
      state.subjectIssues = utils.matchIssuesToText(latestSubject, state.subjectIssues);
      state.subjectNotice = "Subject changed before applying fixes — your edit was kept.";
      hidePopover({ restoreEditorFocus: true });
      refreshResultsBar();
      notifyUnresolvedCount();
      return 0;
    }

    if (!resp || !resp.ok) {
      return 0;
    }

    state.subjectText = updatedSubject;
    state.subjectIssues = [];
    state.subjectNotice = droppedCount > 0
      ? "Applied matching subject fixes; skipped outdated suggestions after your edit."
      : "";
    hidePopover({ restoreEditorFocus: true });
    refreshResultsBar();
    notifyUnresolvedCount();
    return rematched.length;
  }

  async function applyAllIssues() {
    hidePopover();
    let accepted = 0;
    if (state.subjectIssues.length > 0) {
      accepted += await applyAllSubjectIssues();
    }

    // Apply body issues in reverse DOM order so earlier ranges stay valid
    const sorted = [...state.bodyIssues].sort((a, b) => {
      try {
        return b.range.compareBoundaryPoints(Range.START_TO_START, a.range);
      } catch {
        return 0;
      }
    });

    for (const issue of sorted) {
      if (!issue.range || issue.range.collapsed) continue;
      if (!document.body.contains(issue.range.startContainer)) continue;
      applyBodyIssue(issue, { silent: true });
      accepted += 1;
    }
    reportFeedback({ accepted });

    state.bodyIssues = [];
    syncCssHighlights();
    refreshResultsBar();
    notifyUnresolvedCount();
  }

  function dismissIssue(scope, issueId, { restoreEditorFocus = false } = {}) {
    reportFeedback({ ignored: 1 });
    if (scope === "body") {
      state.bodyIssues = state.bodyIssues.filter((item) => item.id !== issueId);
    } else {
      state.subjectIssues = state.subjectIssues.filter((item) => item.id !== issueId);
    }
    hidePopover({ restoreEditorFocus });
    syncCssHighlights();
    refreshResultsBar();
    notifyUnresolvedCount();
  }

  async function alwaysIgnoreTerm(term, { restoreEditorFocus = false } = {}) {
    const key = (term || "").trim().toLowerCase();
    if (!key) return;
    await browser.runtime.sendMessage({ type: "ALWAYS_IGNORE_TERM", term }).catch(() => {});

    const before = state.bodyIssues.length + state.subjectIssues.length;
    state.bodyIssues = state.bodyIssues.filter((item) => item.original.trim().toLowerCase() !== key);
    state.subjectIssues = state.subjectIssues.filter((item) => item.original.trim().toLowerCase() !== key);
    reportFeedback({ ignored: before - state.bodyIssues.length - state.subjectIssues.length });
    hidePopover({ restoreEditorFocus });
    syncCssHighlights();
    refreshResultsBar();
    notifyUnresolvedCount();
  }

  function clearAll() {
    state.bodyIssues = [];
    state.subjectIssues = [];
    state.foundCount = 0;
    state.subjectText = "";
    state.subjectNotice = "";
    state.lastSkipInfo = null;
    state.activeIssue = null;
    state.lastStats = null;
    state.lastDurationMs = null;
    state.barConfig = null;
    state.resultsRunModel = "";
    state.resultsRunThinkingLevel = "";
    state.confirmCharCount = 0;
    state.syncBarControls = null;
    state.openDropdown = null;
    state.loadingLabelEl = null;
    state.loadingMetrics = null;
    state.barVisible = false;
    state.barMode = null;
    state.barCollapsed = false;
    state.triggeredBySend = false;
    stopCountdown();
    stopRequestWatch();
    clearCssHighlights();
    clearSendingHighlight();
    removeAllOverlayHosts();
    notifyUnresolvedCount();
  }

  /* ------------------------------------------------------------------------
   * Top Bar Rendering States
   * --------------------------------------------------------------------- */

  function renderBarShell(
    contentBuilder,
    { mode, collapsible = false, collapsedLabel = "", role = "status" } = {},
  ) {
    // Any bar replacing the loading bar ends its countdown and its keep-alive.
    stopCountdown();
    stopRequestWatch();
    state.syncBarControls = null;
    state.openDropdown = null;
    state.barVisible = true;
    state.barMode = mode || null;
    ensureOverlay();
    state.barContainer.setAttribute("role", role);
    state.barContainer.setAttribute("aria-live", role === "alert" ? "assertive" : "polite");
    state.barContainer.textContent = "";

    const wrap = document.createElement("div");
    wrap.className = `bar-wrap${collapsible && state.barCollapsed ? " collapsed" : ""}`;

    if (collapsible && state.barCollapsed) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "bar compact-pill";
      pill.title = "Expand AI Proofreader bar";
      pill.textContent = collapsedLabel || "AI Proofreader";
      pill.addEventListener("click", () => {
        state.barCollapsed = false;
        renderResultsBar();
      });
      wrap.appendChild(pill);
      state.barContainer.appendChild(wrap);
      return;
    }

    const bar = document.createElement("div");
    bar.className = "bar";
    contentBuilder(bar);
    wrap.appendChild(bar);
    state.barContainer.appendChild(wrap);
    fitBarRows();
  }

  const FIT_STEPS = ["fit-no-metrics", "fit-no-label", "fit-no-skipped"];

  /**
   * The row never wraps. Shrinking (model name, then metrics, then the skipped
   * pill, each down to a minimum) covers most widths; when even that is too
   * wide, hide whole elements in FIT_STEPS order: metrics, the "thinking" label,
   * the skipped pill. Called after each render, on resize, and when a text in
   * the row changes width.
   */
  function fitBarRows() {
    if (!state.barContainer) return;
    for (const left of state.barContainer.querySelectorAll(".bar-left")) {
      for (const step of FIT_STEPS) left.classList.remove(step);
      const overflows = () => {
        const edge = left.getBoundingClientRect().right;
        return Array.from(left.children).some((child) => child.getBoundingClientRect().right > edge + 0.5);
      };
      for (const step of FIT_STEPS) {
        if (!overflows()) break;
        left.classList.add(step);
      }
    }
  }

  /**
   * Re-render the results bar after issues change, but only when the results bar
   * is the one showing. Edits and popover actions on old highlights must never
   * replace a confirm, loading, error, info, or send-warning bar.
   */
  function refreshResultsBar() {
    if (state.barMode === "results") {
      renderResultsBar();
    }
  }

  /** How long a finished request took: "0.8 s", "12.4 s", "1:05 min". */
  function formatDuration(ms) {
    const secs = Math.max(0, Number(ms) || 0) / 1000;
    if (secs < 60) return `${secs.toFixed(1)} s`;
    return formatSeconds(secs);
  }

  function stopCountdown() {
    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
  }

  function formatSeconds(totalSeconds) {
    const secs = Math.max(0, Math.ceil(totalSeconds));
    if (secs < 60) return `${secs} s`;
    const m = Math.floor(secs / 60);
    const r = secs % 60;
    return `${m}:${String(r).padStart(2, "0")} min`;
  }

  /**
   * Count down from the estimated duration. Past the estimate, the text says so
   * instead of showing negative time, and the progress line waits just short of full.
   */
  /**
   * The loading bar's stopwatch: the time so far, in the same place and format as
   * the total in the results bar, followed by the estimate when there is one
   * ("4.2 s / ≈ 7 s"). The progress line along the bottom follows the estimate.
   */
  function startCountdown(estimatedMs, metrics, fillEl) {
    stopCountdown();
    const startedAt = Date.now();
    const hasEstimate = Number.isFinite(estimatedMs) && estimatedMs > 0;
    const total = hasEstimate ? formatSeconds(estimatedMs / 1000) : "";
    // Every other bar and clearAll() stop the stopwatch; this is a safety net.
    const tick = () => {
      if (state.barMode !== "loading") {
        stopCountdown();
        return;
      }
      const elapsed = Date.now() - startedAt;
      const running = `${formatDuration(elapsed)} since the request was sent`;
      if (!hasEstimate) {
        metrics.set({ time: formatDuration(elapsed), timeTitle: running });
      } else {
        metrics.set({
          time: `${formatDuration(elapsed)} / ≈ ${total}`,
          timeTitle: elapsed < estimatedMs
            ? `${running}; estimated from your recent requests: about ${total} in total`
            : `${running}; taking longer than the estimate of about ${total}`,
        });
      }
      if (fillEl && hasEstimate) {
        fillEl.style.width = `${Math.min(95, (elapsed / estimatedMs) * 100)}%`;
      }
    };
    tick();
    state.countdownTimer = setInterval(tick, 100);
  }

  /*
   * One element per kind of information, the same in every bar (confirm, loading,
   * results, error): a change in looks should mean a change in meaning.
   */

  /**
   * The single row of every bar, always in this order:
   * status · counts · Selection · model/thinking · metrics · skipped … actions · – ×.
   * `close` is { title, onClick }; `minimize` a handler (results only).
   */
  function buildBarRow({
    status,
    counts = [],
    selection = false,
    model = null,
    metrics = null,
    skipped = null,
    actions = [],
    minimize = null,
    close = null,
  }) {
    const row = document.createElement("div");
    row.className = "bar-row";
    const left = document.createElement("div");
    left.className = "bar-left";
    left.append(status, ...counts);
    if (selection) left.append(createScopePill());
    for (const el of [model, metrics, skipped]) {
      if (el) left.append(el);
    }
    const right = document.createElement("div");
    right.className = "bar-actions";
    right.append(...actions.filter(Boolean));
    if (minimize) right.append(createIconButton("–", "Minimize bar", minimize));
    if (close) right.append(createIconButton("×", close.title, close.onClick));
    row.append(left, right);
    return row;
  }

  /** The status at the start of every bar; `tone` colours how it ended. */
  function createStatus(text, { tone = "", spinner = false, title = "" } = {}) {
    const wrap = document.createElement("span");
    wrap.className = "status";
    if (spinner) {
      const spin = document.createElement("span");
      spin.className = "spinner";
      wrap.append(spin);
    }
    const label = document.createElement("span");
    label.className = tone ? `title title-${tone}` : "title";
    label.textContent = text;
    if (title) label.title = title;
    wrap.append(label);
    return { el: wrap, label };
  }

  function createIconButton(text, title, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-icon";
    btn.textContent = text;
    btn.title = title;
    btn.setAttribute("aria-label", title);
    btn.addEventListener("click", onClick);
    return btn;
  }

  function createButton(text, onClick, { primary = false, apply = false, title = "" } = {}) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = primary ? "btn btn-primary" : apply ? "btn btn-apply" : "btn";
    btn.textContent = text;
    if (title) btn.title = title;
    btn.addEventListener("click", onClick);
    return btn;
  }

  /** "Send anyway": the same label in every bar of the check before sending. */
  function createSendAnywayButton({ primary = false } = {}) {
    return createButton("Send anyway", () => {
      browser.runtime.sendMessage({ type: "SEND_ANYWAY" }).catch(() => {});
    }, { primary, title: "Send the email now, without (further) proofreading" });
  }

  /** "Selection": only the selected text is proofread. */
  function createScopePill() {
    const pill = document.createElement("span");
    pill.className = "pill pill-scope";
    pill.textContent = "Selection";
    pill.title = "Only the selected text is proofread";
    return pill;
  }

  const CATEGORY_NAMES = { spelling: "spelling", grammar: "grammar", style: "style" };

  /** A suggestion count in its category's highlight colour; the name is in the tooltip. */
  function createCountPill(category, count) {
    const pill = document.createElement("span");
    pill.className = `pill pill-count pill-${category}`;
    pill.textContent = String(count);
    pill.title = `${count} ${CATEGORY_NAMES[category]} suggestion${count === 1 ? "" : "s"}`;
    return pill;
  }

  /**
   * Speed, tokens and time in one pill, the same in every bar: "≈ 6 s" (confirm),
   * "137 tok/s · 684 tok · 4.2 s / ≈ 7 s" (loading), "136 tok/s · 1934 tok · 14.4 s"
   * (results), "2:01 min" (error). `set()` updates it while a request runs.
   */
  function createMetricsPill() {
    const pill = document.createElement("span");
    pill.className = "pill pill-metrics";
    const parts = { tokens: 0, tokensPerSec: 0, time: "", timeTitle: "" };
    const render = () => {
      const text = [];
      const tokens = Math.max(0, Math.round(Number(parts.tokens) || 0));
      const rate = Number(parts.tokensPerSec) || 0;
      // Speed, tokens, time
      if (tokens > 0) text.push(`${Math.round(rate)} tok/s`, `${tokens} tok`);
      if (parts.time) text.push(parts.time);
      pill.textContent = text.join(" · ");
      pill.classList.toggle("hidden", text.length === 0);
      const title = [];
      if (tokens > 0) title.push(`${tokens} token${tokens === 1 ? "" : "s"}, ${rate.toFixed(1)} tokens per second`);
      if (parts.timeTitle) title.push(parts.timeTitle);
      pill.title = title.join("\n");
    };
    render();
    return {
      el: pill,
      set(patch) {
        Object.assign(parts, patch);
        render();
      },
    };
  }

  /** Time of a finished or failed request, with what it covers. */
  function durationParts(ms, ending) {
    return {
      time: formatDuration(ms),
      timeTitle: `${formatDuration(ms)} from sending the request until ${ending}, automatic retries included`,
    };
  }

  /** An estimate before sending ("≈ 6 s"). */
  function estimateParts(estimatedMs) {
    if (!(Number.isFinite(estimatedMs) && estimatedMs > 0)) return { time: "", timeTitle: "" };
    return {
      time: `≈ ${formatSeconds(estimatedMs / 1000)}`,
      timeTitle: "Estimated from your recent requests to this model",
    };
  }

  /**
   * Quoted or forwarded text that was not sent, as a pill: "120 quoted skipped".
   * A click proofreads it too (this time only). The signature is always left out
   * and not mentioned. Before sending (send check) the pill only informs.
   */
  function createSkippedPill({ skippedWords, skipped, includedQuoted, isSelectionOnly, triggeredBySend, scope }, { reuseConsent }) {
    if (isSelectionOnly || includedQuoted) return null;
    const quotes = Number(skippedWords?.quotes) || 0;
    const forwarded = Number(skippedWords?.forwarded) || 0;
    const hasQuotes = quotes > 0 || (!skippedWords && skipped?.quotes);
    const hasForwarded = forwarded > 0 || (!skippedWords && skipped?.forwarded);
    if (!hasQuotes && !hasForwarded) return null;
    const words = quotes + forwarded;
    const kind = hasQuotes ? "quoted" : "forwarded";
    const label = [hasQuotes && "quoted text", hasForwarded && "forwarded message"].filter(Boolean).join(" and ");
    const what = words > 0 ? `${words} word${words === 1 ? "" : "s"} of ${label}` : `The ${label}`;
    const text = words > 0 ? `${words} ${kind} skipped` : `${kind} skipped`;

    if (triggeredBySend) {
      const pill = document.createElement("span");
      pill.className = "pill pill-skipped";
      pill.textContent = text;
      pill.title = `${what} ${words === 1 ? "was" : "were"} not proofread`;
      return pill;
    }
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "pill pill-skipped";
    pill.textContent = text;
    pill.title = `${what} ${words === 1 ? "was" : "were"} not sent. Click to proofread it too (this time only; the signature stays out).`;
    pill.addEventListener("click", () => {
      pill.disabled = true;
      requestIncludeQuoted(scope || "auto", reuseConsent);
    });
    return pill;
  }

  /**
   * One plain line per notice under the row, only for something that needs
   * attention. `level`: "danger" (errors, encrypted draft) or "warn". Most
   * important first.
   */
  function appendNotices(bar, notices) {
    const order = { danger: 0, warn: 1 };
    const list = notices.filter((n) => n && n.text)
      .sort((a, b) => (order[a.level] ?? 2) - (order[b.level] ?? 2));
    const els = [];
    for (const { level, text } of list) {
      const line = document.createElement("div");
      line.className = `notice notice-${level || "warn"}`;
      line.setAttribute("role", level === "danger" ? "alert" : "note");
      const icon = document.createElement("span");
      icon.className = "notice-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = "⚠";
      const body = document.createElement("span");
      body.className = "notice-text";
      body.textContent = text;
      line.append(icon, body);
      bar.appendChild(line);
      els.push(line);
    }
    return els;
  }

  function cloneBarConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return null;
    return {
      model: typeof cfg.model === "string" ? cfg.model : "",
      thinkingLevel: typeof cfg.thinkingLevel === "string" ? cfg.thinkingLevel : "recommended",
      thinkingLabel: typeof cfg.thinkingLabel === "string" ? cfg.thinkingLabel : "",
      thinkingOptions: Array.isArray(cfg.thinkingOptions)
        ? cfg.thinkingOptions.map((o) => ({ value: o.value, label: o.label }))
        : [],
      availableModels: Array.isArray(cfg.availableModels) ? [...cfg.availableModels] : [],
      modelsStale: Boolean(cfg.modelsStale),
      host: typeof cfg.host === "string" ? cfg.host : "",
    };
  }

  /**
   * A dropdown made of buttons. Native <select> lists do not open in Thunderbird's
   * compose editor, while buttons and their click handlers work there (like the
   * suggestion popover). `trigger.value` holds the chosen value.
   */
  function createDropdown({ className, ariaLabel, onSelect, wrapClass = "", shortLabel = null, footer = null }) {
    const wrap = document.createElement("span");
    wrap.className = wrapClass ? `dd ${wrapClass}` : "dd";

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = `bar-select ${className}`;
    trigger.setAttribute("aria-label", ariaLabel);
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    const text = document.createElement("span");
    text.className = "dd-text";
    const chevron = document.createElement("span");
    chevron.className = "dd-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = "▾";
    trigger.append(text, chevron);

    const list = document.createElement("div");
    list.className = "dd-list hidden";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", ariaLabel);
    wrap.append(trigger, list);

    let options = [];
    let value = "";
    // An action after the options (the model list's "Reload model list")
    let footerText = footer?.label || "";

    const api = {
      wrap,
      trigger,
      onOpen: null,
      get value() {
        return value;
      },
      isOpen: () => state.openDropdown === api,
      setValue(next) {
        value = typeof next === "string" ? next : "";
        trigger.value = value;
        const option = options.find((o) => o.value === value);
        // The closed button may show a shorter text than the list ("Low" for "Low (recommended)")
        text.textContent = option ? (shortLabel ? shortLabel(option) : option.label) : value;
        if (api.isOpen()) renderList();
      },
      setFooterLabel(label) {
        footerText = label;
        const item = items().find((el) => el.getAttribute("data-action") === "footer");
        if (item) item.textContent = label;
      },
      setOptions(nextOptions, nextValue) {
        options = Array.isArray(nextOptions) ? nextOptions : [];
        api.setValue(nextValue);
      },
      setDisabled(disabled) {
        trigger.disabled = Boolean(disabled);
        if (disabled && api.isOpen()) api.close();
      },
      open,
      close,
    };

    const items = () => Array.from(list.childNodes);

    function renderList() {
      // Keep the keyboard position when the list changes while open (model refresh)
      const focusedValue = state.shadowRoot?.activeElement?.getAttribute?.("data-value") ?? null;
      list.textContent = "";
      options.forEach((option, index) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "dd-option";
        item.tabIndex = -1;
        item.setAttribute("role", "option");
        item.setAttribute("data-value", option.value);
        item.setAttribute("aria-selected", String(option.value === value));
        item.textContent = option.label;
        item.addEventListener("click", (event) => {
          event.stopPropagation();
          choose(option.value);
        });
        item.addEventListener("keydown", (event) => onItemKey(event, index));
        list.appendChild(item);
      });
      if (footer) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "dd-option dd-action";
        item.tabIndex = -1;
        item.setAttribute("data-action", "footer");
        item.textContent = footerText;
        if (footer.title) item.title = footer.title;
        item.addEventListener("click", (event) => {
          event.stopPropagation();
          footer.onClick();
        });
        item.addEventListener("keydown", (event) => onItemKey(event, options.length));
        list.appendChild(item);
      }
      if (focusedValue !== null && api.isOpen()) {
        items().find((el) => el.getAttribute("data-value") === focusedValue)?.focus();
      }
    }

    function open() {
      if (trigger.disabled || api.isOpen()) return;
      state.openDropdown?.close();
      state.openDropdown = api;
      renderList();
      list.classList.remove("hidden");
      trigger.setAttribute("aria-expanded", "true");
      const selected = items().find((el) => el.getAttribute("data-value") === value) || items()[0];
      selected?.focus();
      selected?.scrollIntoView?.({ block: "nearest" });
      if (typeof api.onOpen === "function") api.onOpen();
    }

    function close({ focusTrigger = false } = {}) {
      if (state.openDropdown === api) state.openDropdown = null;
      list.classList.add("hidden");
      trigger.setAttribute("aria-expanded", "false");
      if (focusTrigger) trigger.focus();
    }

    function choose(next) {
      // Enter can also produce a click on the same option: act once
      if (!api.isOpen()) return;
      close({ focusTrigger: true });
      if (next !== value) {
        api.setValue(next);
        onSelect(next);
      }
    }

    function onItemKey(event, index) {
      const all = items();
      let target = null;
      switch (event.key) {
        case "ArrowDown":
          target = all[Math.min(all.length - 1, index + 1)];
          break;
        case "ArrowUp":
          target = all[Math.max(0, index - 1)];
          break;
        case "Home":
          target = all[0];
          break;
        case "End":
          target = all[all.length - 1];
          break;
        case "Enter":
        case " ":
          event.preventDefault();
          event.stopPropagation();
          if (index >= options.length) footer?.onClick();
          else choose(options[index]?.value);
          return;
        case "Escape":
          event.preventDefault();
          event.stopPropagation();
          close({ focusTrigger: true });
          return;
        case "Tab":
          close();
          return;
        default:
          return;
      }
      event.preventDefault();
      event.stopPropagation();
      target?.focus();
    }

    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      if (api.isOpen()) close();
      else open();
    });
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        open();
      } else if (event.key === "Escape" && api.isOpen()) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });

    return api;
  }

  function populateModelSelect(dropdown, models, currentModel) {
    const list = [];
    const seen = new Set();
    const add = (id) => {
      if (typeof id !== "string" || !id.trim()) return;
      const trimmed = id.trim();
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push(trimmed);
      }
    };
    for (const id of Array.isArray(models) ? models : []) add(id);
    add(currentModel);
    list.sort((a, b) => a.localeCompare(b));
    dropdown.setOptions(list.map((id) => ({ value: id, label: id })), currentModel);
  }

  function populateThinkingSelect(dropdown, options, currentLevel) {
    const list = Array.isArray(options) && options.length > 0
      ? options.map(({ value, label }) => ({ value, label }))
      : [{ value: "recommended", label: "Recommended" }];
    const selectedValue = list.some((o) => o.value === currentLevel) ? currentLevel : list[0].value;
    dropdown.setOptions(list, selectedValue);
    dropdown.setDisabled(list.length <= 1);
  }

  function modelSelectTitle(model, modelUsed, availableCount, { host = state.barConfig?.host || "", locked = false } = {}) {
    const base = modelUsed && modelUsed !== model ? `${model} (server reports: ${modelUsed})` : model;
    const lines = [host ? `${base} on ${host}` : base];
    if (locked) return lines.join("\n");
    lines.push("Changing it here also changes it in Settings.");
    if (availableCount <= 1) lines.push("Click ↻ to load all models from your server.");
    return lines.join("\n");
  }

  const RELOAD_MODELS_LABEL = "↻ Reload model list";

  /** Load the server's model list into the model dropdown (it stays open). */
  async function triggerRefreshModels(modelDropdown, { manual = false } = {}) {
    if (state.refreshingModels) return;
    state.refreshingModels = true;
    modelDropdown.setFooterLabel("Reloading model list…");
    try {
      const resp = await browser.runtime.sendMessage({ type: "REFRESH_BAR_MODELS" });
      if (resp?.ok && Array.isArray(resp.availableModels)) {
        if (state.barConfig) {
          state.barConfig.availableModels = [...resp.availableModels];
          state.barConfig.modelsStale = false;
        }
        if (modelDropdown.wrap.isConnected) {
          const activeModel = state.barConfig?.model || modelDropdown.value;
          populateModelSelect(modelDropdown, resp.availableModels, activeModel);
          modelDropdown.trigger.title = modelSelectTitle(activeModel, "", resp.availableModels.length);
        }
        modelDropdown.setFooterLabel(RELOAD_MODELS_LABEL);
      } else {
        if (state.barConfig) state.barConfig.modelsStale = false;
        modelDropdown.setFooterLabel(manual
          ? `Could not reload: ${resp?.error || "unknown error"}`
          : RELOAD_MODELS_LABEL);
      }
    } catch {
      if (state.barConfig) state.barConfig.modelsStale = false;
      modelDropdown.setFooterLabel(manual ? "Could not reach the background script" : RELOAD_MODELS_LABEL);
    } finally {
      state.refreshingModels = false;
    }
  }

  /**
   * The closed thinking button names the level only: "Low (recommended)" -> "Low",
   * "High (model default)" -> "High", "No thinking mode" -> "none".
   */
  function shortThinkingLabel(label) {
    const text = String(label || "");
    if (/^no thinking mode$/i.test(text)) return "none";
    if (/^model default\b/i.test(text)) return "default";
    return text.replace(/\s*\((recommended|model default)\)$/i, "") || "—";
  }

  /**
   * The model and effort element of every bar. In the confirm, results and error
   * bars it switches both; `locked` (the loading bar: the request already runs)
   * shows the same element without the lists. Without the server's options (no
   * `barConfig`) it shows the model and level it was given, locked.
   */
  function createModelControls({
    model,
    modelUsed = "",
    thinking = "",
    barConfig = null,
    onConfigUpdated = null,
    locked = false,
  }) {
    if (!barConfig || !Array.isArray(barConfig.thinkingOptions) || barConfig.thinkingOptions.length === 0) {
      if (!model) return null;
      barConfig = {
        model,
        thinkingLevel: "current",
        thinkingOptions: [{ value: "current", label: thinking || "—" }],
        availableModels: [model],
        modelsStale: false,
      };
      locked = true;
    }

    const wrap = document.createElement("div");
    wrap.className = locked ? "model-controls locked" : "model-controls";

    const modelDd = createDropdown({
      className: "bar-select-model",
      wrapClass: "dd-model",
      ariaLabel: "Model",
      onSelect: (value) => applyUpdate({ model: value }),
      footer: locked ? null : {
        label: RELOAD_MODELS_LABEL,
        title: "Load the list of models from your server",
        onClick: () => triggerRefreshModels(modelDd, { manual: true }),
      },
    });
    populateModelSelect(modelDd, barConfig.availableModels, barConfig.model || model);
    modelDd.trigger.title = modelSelectTitle(
      barConfig.model || model,
      modelUsed,
      barConfig.availableModels?.length || 1,
      { host: barConfig.host || "", locked },
    );

    const sep = document.createElement("span");
    sep.className = "controls-sep";
    sep.setAttribute("aria-hidden", "true");

    const effortLabel = document.createElement("span");
    effortLabel.className = "controls-label";
    effortLabel.textContent = "thinking";

    const thinkingDd = createDropdown({
      className: "bar-select-thinking",
      ariaLabel: "Thinking level",
      shortLabel: (option) => shortThinkingLabel(option.label),
      onSelect: (value) => applyUpdate({
        model: state.barConfig?.model || modelDd.value,
        thinkingLevel: value,
      }),
    });
    populateThinkingSelect(thinkingDd, barConfig.thinkingOptions, barConfig.thinkingLevel);
    const thinkingTitle = () => {
      const full = barConfig.thinkingOptions.find((o) => o.value === thinkingDd.value)?.label || "";
      thinkingDd.trigger.title = locked
        ? `Thinking level of this request: ${full}`
        : `Thinking level for this model: ${full}\nChanging it here also changes it in Settings.`;
    };
    thinkingTitle();

    if (locked) {
      modelDd.setDisabled(true);
      thinkingDd.setDisabled(true);
      wrap.append(modelDd.wrap, sep, effortLabel, thinkingDd.wrap);
      return wrap;
    }

    // A list older than the cache time is refreshed when it is opened.
    modelDd.onOpen = () => {
      if (state.barConfig?.modelsStale && !state.refreshingModels) {
        triggerRefreshModels(modelDd, { manual: false });
      }
    };

    function applyUpdate(patch) {
      const task = (async () => {
        const prevModel = state.barConfig?.model || model;
        const prevLevel = state.barConfig?.thinkingLevel || "recommended";
        modelDd.setDisabled(true);
        thinkingDd.setDisabled(true);
        try {
          const resp = await browser.runtime.sendMessage({
            type: "UPDATE_BAR_CONFIG",
            ...patch,
            charCount: state.barMode === "confirm" ? state.confirmCharCount : 0,
          });
          if (!resp?.ok) {
            modelDd.setValue(prevModel);
            thinkingDd.setValue(prevLevel);
            return;
          }
          applyConfigResponse(resp);
        } catch {
          modelDd.setValue(prevModel);
          thinkingDd.setValue(prevLevel);
        } finally {
          modelDd.setDisabled(false);
          thinkingDd.setDisabled((state.barConfig?.thinkingOptions?.length || 0) <= 1);
        }
      })();
      state.pendingConfigUpdate = task;
      task.finally(() => {
        if (state.pendingConfigUpdate === task) state.pendingConfigUpdate = null;
      });
      return task;
    }

    // Show a saved model and effort (from this bar or from elsewhere) in the controls.
    function applyConfigResponse(resp) {
      state.barConfig = {
        ...(state.barConfig || {}),
        model: resp.model,
        thinkingLevel: resp.thinkingLevel,
        thinkingLabel: resp.thinking || "",
        thinkingOptions: Array.isArray(resp.thinkingOptions) ? resp.thinkingOptions : barConfig.thinkingOptions,
        availableModels: Array.isArray(resp.availableModels) ? resp.availableModels : (state.barConfig?.availableModels || []),
      };
      if (wrap.isConnected) {
        populateModelSelect(modelDd, state.barConfig.availableModels, state.barConfig.model);
        modelDd.trigger.title = modelSelectTitle(
          state.barConfig.model,
          "",
          state.barConfig.availableModels.length,
        );
        populateThinkingSelect(thinkingDd, state.barConfig.thinkingOptions, state.barConfig.thinkingLevel);
        barConfig = state.barConfig;
        thinkingTitle();
        fitBarRows();
      }
      if (typeof onConfigUpdated === "function") {
        onConfigUpdated(resp);
      }
    }
    state.syncBarControls = applyConfigResponse;

    wrap.append(modelDd.wrap, sep, effortLabel, thinkingDd.wrap);
    return wrap;
  }

  /* ------------------------------------------------------------------------
   * Keep-alive and watchdog while a request runs
   * --------------------------------------------------------------------- */

  function stopRequestWatch() {
    if (state.keepAliveTimer) {
      clearInterval(state.keepAliveTimer);
      state.keepAliveTimer = null;
    }
    if (state.watchdogTimer) {
      clearTimeout(state.watchdogTimer);
      state.watchdogTimer = null;
    }
    state.watchedRequestSeq = 0;
  }

  function isWatchedRequest(requestSeq) {
    return state.barMode === "loading" && state.watchedRequestSeq === requestSeq;
  }

  /**
   * Start pinging the background for the request whose loading bar is showing.
   * Must run after renderBarShell(), which stops any earlier watch.
   */
  function startRequestWatch({ requestSeq, timeoutMs, instance }) {
    stopRequestWatch();
    state.watchedRequestSeq = requestSeq;
    state.watchedInstance = typeof instance === "string" ? instance : null;
    state.keepAliveFailures = 0;
    state.keepAliveTimer = setInterval(() => sendKeepAlive(requestSeq), KEEPALIVE_INTERVAL_MS);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      state.watchdogTimer = setTimeout(
        () => reportLostContact(requestSeq, "no_answer"),
        timeoutMs + WATCHDOG_GRACE_MS,
      );
    }
  }

  function sendKeepAlive(requestSeq) {
    if (!isWatchedRequest(requestSeq)) {
      stopRequestWatch();
      return;
    }
    browser.runtime.sendMessage({ type: "KEEPALIVE", requestSeq }).then(
      (resp) => {
        if (!isWatchedRequest(requestSeq)) return;
        state.keepAliveFailures = 0;
        if (resp && resp.active === false) {
          const restarted = Boolean(state.watchedInstance && resp.instance && resp.instance !== state.watchedInstance);
          reportLostContact(requestSeq, restarted ? "restarted" : "request_gone");
        }
      },
      () => {
        if (!isWatchedRequest(requestSeq)) return;
        state.keepAliveFailures++;
        if (state.keepAliveFailures >= 2) {
          reportLostContact(requestSeq, "unreachable");
        }
      },
    );
  }

  const LOST_CONTACT_MESSAGES = {
    restarted: "Thunderbird restarted the add-on's background script while the request was running, so the request was lost.",
    request_gone: "The request is no longer running in the add-on's background script.",
    unreachable: "The add-on's background script stopped answering while the request was running.",
  };

  /**
   * The loading bar would otherwise spin forever: show an error the user can retry,
   * and record the event in the debug log.
   */
  function reportLostContact(requestSeq, reason) {
    if (!isWatchedRequest(requestSeq)) return;
    const elapsedMs = Date.now() - state.loadingStartedAt;
    const model = state.loadingModel || "";
    stopRequestWatch();
    browser.runtime.sendMessage({ type: "CANCEL_REQUEST" }).catch(() => {});
    browser.runtime
      .sendMessage({ type: "CLIENT_EVENT", event: "lost_contact", reason, model, elapsedMs, requestSeq })
      .catch(() => {});
    const message = reason === "no_answer"
      ? `No result after ${formatSeconds(elapsedMs / 1000)}, although the request should have ended after ${formatSeconds(state.loadingTimeoutMs / 1000)}.`
      : LOST_CONTACT_MESSAGES[reason] || LOST_CONTACT_MESSAGES.unreachable;
    renderErrorBar({
      requestSeq,
      message,
      errorKind: "lost_background",
      model,
      thinking: state.loadingThinking,
      barConfig: state.barConfig,
      elapsedMs,
      triggeredBySend: state.triggeredBySend,
      scope: state.lastScope,
    });
  }

  /** "No response from server, retrying (2/3)…" until the next progress update. */
  function updateLoadingStatus({ requestSeq, status, attempt, maxAttempts } = {}) {
    if (isStaleRequestSeq(requestSeq) || state.barMode !== "loading") return;
    if (status === "retrying" && state.loadingLabelEl) {
      state.loadingLabelEl.textContent = `Retrying ${attempt}/${maxAttempts}`;
      state.loadingLabelEl.title = `No response from the server, sending again (attempt ${attempt} of ${maxAttempts})`;
      fitBarRows();
    }
  }

  function updateLoadingProgress({ requestSeq, tokens = 0, tokensPerSec = 0, phase = "writing" } = {}) {
    if (isStaleRequestSeq(requestSeq)) return;
    if (state.loadingLabelEl) {
      const label = phase === "thinking" ? "Thinking" : "Proofreading";
      if (state.loadingLabelEl.textContent !== label) {
        state.loadingLabelEl.textContent = label;
        fitBarRows();
      }
      state.loadingLabelEl.title = "";
    }
    state.loadingMetrics?.set({ tokens, tokensPerSec });
  }

  function renderLoadingBar({
    requestSeq,
    model,
    thinking = "",
    barConfig = null,
    scope,
    triggeredBySend = false,
    estimatedMs = null,
    timeoutMs = null,
    instance = null,
    isSelectionOnly = false,
    includedQuoted = false,
    skippedWords = null,
  }) {
    if (isStaleRequestSeq(requestSeq)) return;
    recordRequestSeq(requestSeq);
    state.barCollapsed = false;
    state.loadingModel = model || "AI";
    state.loadingThinking = thinking || "";
    state.loadingLabelEl = null;
    state.loadingMetrics = null;
    state.triggeredBySend = Boolean(triggeredBySend);
    if (typeof scope === "string") state.lastScope = scope;
    if (barConfig) state.barConfig = cloneBarConfig(barConfig);
    hidePopover();
    renderBarShell((bar) => {
      const status = createStatus("Proofreading", { spinner: true });
      const metrics = createMetricsPill();
      const hasEstimate = Number.isFinite(estimatedMs) && estimatedMs > 0;
      bar.appendChild(buildBarRow({
        status: status.el,
        selection: isSelectionOnly,
        // The same element as in the other bars, locked: this request already runs
        model: createModelControls({
          model,
          thinking,
          barConfig: barConfig ? state.barConfig : null,
          locked: true,
        }),
        metrics: metrics.el,
        skipped: createSkippedPill(
          { skippedWords, includedQuoted, isSelectionOnly, triggeredBySend, scope },
          { reuseConsent: true },
        ),
        close: {
          title: "Stop the request",
          onClick: () => {
            browser.runtime.sendMessage({ type: "CANCEL_REQUEST" }).catch(() => {});
            clearAll();
          },
        },
      }));
      state.loadingLabelEl = status.label;
      state.loadingMetrics = metrics;

      let fill = null;
      if (hasEstimate) {
        const track = document.createElement("div");
        track.className = "eta-track";
        fill = document.createElement("div");
        fill.className = "eta-fill";
        track.appendChild(fill);
        bar.appendChild(track);
      }
      // Start after renderBarShell's own stopCountdown() has run.
      startCountdown(estimatedMs, metrics, fill);
    }, { mode: "loading" });
    showSendingHighlight();

    // After renderBarShell(), which stops any earlier watch.
    state.loadingStartedAt = Date.now();
    state.loadingTimeoutMs = Number(timeoutMs) || 0;
    if (typeof requestSeq === "number" && requestSeq > 0) {
      startRequestWatch({ requestSeq, timeoutMs: state.loadingTimeoutMs, instance });
    }
  }

  function renderConfirmBar(msg) {
    if (isStaleRequestSeq(msg.requestSeq)) return;
    recordRequestSeq(msg.requestSeq);
    state.barCollapsed = false;
    state.triggeredBySend = Boolean(msg.triggeredBySend);
    state.confirmCharCount = Number(msg.charCount) || 0;
    state.barConfig = msg.barConfig ? cloneBarConfig(msg.barConfig) : null;
    if (typeof msg.scope === "string") state.lastScope = msg.scope;
    hidePopover();
    renderBarShell((bar) => {
      const words = `${msg.wordCount} word${msg.wordCount === 1 ? "" : "s"}`;
      const status = createStatus(`Send ${words} to ${msg.host}?`);
      const metrics = createMetricsPill();
      metrics.set(estimateParts(msg.estimatedMs));
      const modelControl = createModelControls({
        model: msg.model || "",
        thinking: msg.thinking || "",
        barConfig: state.barConfig,
        onConfigUpdated: (resp) => metrics.set(estimateParts(resp.estimatedMs)),
      });

      const scopeForRetry = msg.scope || (msg.triggeredBySend ? "full" : "auto");
      const confirmBtn = createButton("Proofread", async () => {
        confirmBtn.disabled = true;
        if (state.pendingConfigUpdate) {
          await state.pendingConfigUpdate.catch(() => {});
        }
        // The background answers at once and runs the request on its own; the
        // loading bar and the results or error arrive as separate messages.
        try {
          const resp = await browser.runtime.sendMessage({
            type: "CONFIRM_PROOFREAD",
            token: msg.token,
          });
          if (resp && resp.ok === false && resp.reason === "expired") {
            renderErrorBar({
              message: "This proofreading request expired. Click Retry to proofread again.",
              errorKind: "expired",
              showSettingsButton: false,
              model: state.barConfig?.model || msg.model || "",
              thinking: state.barConfig?.thinkingLabel || msg.thinking || "",
              barConfig: state.barConfig,
              triggeredBySend: Boolean(msg.triggeredBySend),
              scope: scopeForRetry,
            });
          }
        } catch {
          renderErrorBar({
            message: "Could not reach the AI Proofreader background script. Click Retry to try again.",
            errorKind: "lost_background",
            showSettingsButton: false,
            model: state.barConfig?.model || msg.model || "",
            thinking: state.barConfig?.thinkingLabel || msg.thinking || "",
            barConfig: state.barConfig,
            triggeredBySend: Boolean(msg.triggeredBySend),
            scope: scopeForRetry,
          });
        }
      }, { primary: true });

      bar.appendChild(buildBarRow({
        status: status.el,
        selection: msg.isSelectionOnly,
        model: modelControl,
        metrics: metrics.el,
        skipped: createSkippedPill(msg, { reuseConsent: false }),
        actions: [confirmBtn, msg.triggeredBySend ? createSendAnywayButton() : null],
        close: {
          title: "Cancel: nothing is sent",
          onClick: () => {
            browser.runtime.sendMessage({ type: "CANCEL_REQUEST" }).catch(() => {});
            clearAll();
          },
        },
      }));

      appendNotices(bar, [
        msg.encryptedWarning && {
          level: "danger",
          text: `Encrypted draft (${msg.encryptionTech || "OpenPGP/S/MIME"}): proofreading sends the plain text to ${msg.host}, outside your computer.`,
        },
        msg.lengthWarning && {
          level: "warn",
          text: `Long draft: ${Number(msg.charCount).toLocaleString()} characters, more than your warning limit of ${Number(msg.maxCharWarningThreshold).toLocaleString()}.`,
        },
      ]);
    }, { mode: "confirm" });
    showSendingHighlight();
  }

  /** "Quoted text" / "forwarded message" words for the skip note. */
  function describeSkippedWords(skippedWords) {
    const quotes = Number(skippedWords?.quotes) || 0;
    const forwarded = Number(skippedWords?.forwarded) || 0;
    const parts = [];
    if (quotes) parts.push("quoted text");
    if (forwarded) parts.push("forwarded message");
    return { words: quotes + forwarded, label: parts.join(" and ") };
  }

  function requestIncludeQuoted(scope, fromLoading) {
    browser.runtime
      .sendMessage({ type: "INCLUDE_QUOTED", scope, fromLoading: Boolean(fromLoading) })
      .catch(() => {
        renderErrorBar({
          message: "Could not reach the AI Proofreader background script. Click Retry to try again.",
          errorKind: "lost_background",
          scope,
        });
      });
  }

  /** Your own text is empty, but the email quotes or forwards something. */
  function renderQuotedOnlyBar(msg) {
    state.barCollapsed = false;
    clearSendingHighlight();
    hidePopover();
    const { words, label } = describeSkippedWords(msg.skippedWords);
    renderBarShell((bar) => {
      const go = createButton("Proofread it", () => {
        go.disabled = true;
        requestIncludeQuoted(msg.scope || "auto", false);
      }, { primary: true });
      bar.appendChild(buildBarRow({
        status: createStatus(`Only ${label} found (${words} word${words === 1 ? "" : "s"}). Proofread it?`).el,
        actions: [go],
        close: { title: "Dismiss", onClick: clearAll },
      }));
    }, { mode: "info" });
  }

  /** The error bar's status: what failed, in a few words (the message follows below). */
  const ERROR_TITLES = {
    timeout: "Timed out",
    stall: "No response",
    rate_limit: "Rate limited",
    network: "Unreachable",
    parse: "Unreadable answer",
    empty: "Empty answer",
    config: "Not set up",
    lost_background: "Request lost",
    expired: "Expired",
  };

  function errorTitle(kind, httpStatus) {
    if (kind === "http") return Number.isFinite(httpStatus) ? `HTTP ${httpStatus}` : "Server error";
    return ERROR_TITLES[kind] || "Error";
  }

  /**
   * Error bar: what failed, with which model and after how long, plus Retry.
   * Retry re-reads the email and sends at once (the background reuses the user's
   * earlier confirmation for this window). A timeout also offers one retry with
   * twice the timeout, and every error offers "Copy debug log".
   */
  function renderErrorBar({
    requestSeq,
    message,
    showSettingsButton = false,
    triggeredBySend = false,
    scope,
    errorKind = null,
    httpStatus = null,
    model = "",
    thinking = "",
    barConfig = null,
    elapsedMs = null,
    timeoutSeconds = null,
  }) {
    if (isStaleRequestSeq(requestSeq)) return;
    recordRequestSeq(requestSeq);
    const retryTriggeredBySend = Boolean(triggeredBySend);
    const retryScope = typeof scope === "string"
      ? scope
      : (retryTriggeredBySend ? "full" : state.lastScope || "auto");
    state.triggeredBySend = retryTriggeredBySend;
    state.lastScope = retryScope;
    if (barConfig) {
      state.barConfig = cloneBarConfig(barConfig);
    } else if (errorKind === "config") {
      state.barConfig = null;
    }
    const effectiveBarConfig = errorKind !== "config"
      ? (barConfig ? state.barConfig : (errorKind === "lost_background" ? state.barConfig : null))
      : null;
    state.barCollapsed = false;
    hidePopover();

    const longerTimeout = errorKind === "timeout" && Number.isFinite(timeoutSeconds) && timeoutSeconds < MAX_TIMEOUT_SECONDS
      ? Math.min(MAX_TIMEOUT_SECONDS, timeoutSeconds * 2)
      : null;

    renderBarShell(
      (bar) => {
        const metrics = createMetricsPill();
        if (Number.isFinite(elapsedMs) && elapsedMs > 0) {
          metrics.set(durationParts(elapsedMs, "it failed"));
        }

        const retryButtons = [];
        const retry = async (button, extra = {}) => {
          for (const btn of retryButtons) btn.disabled = true;
          button.textContent = "Retrying…";
          if (state.pendingConfigUpdate) {
            await state.pendingConfigUpdate.catch(() => {});
          }
          browser.runtime
            .sendMessage({
              type: "RETRY_PROOFREAD",
              triggeredBySend: retryTriggeredBySend,
              scope: retryScope,
              includeQuoted: state.lastIncludeQuoted,
              ...extra,
            })
            .catch(() => {
              renderErrorBar({
                message: "Could not reach the AI Proofreader background script. Click Retry to try again.",
                errorKind: "lost_background",
                model,
                triggeredBySend: retryTriggeredBySend,
                scope: retryScope,
              });
            });
        };

        const actions = [];
        if (showSettingsButton) {
          actions.push(createButton("Open Settings", () => {
            browser.runtime.sendMessage({ type: "OPEN_OPTIONS" }).catch(() => {});
          }, { primary: true }));
        }
        const retryBtn = createButton("Retry", () => retry(retryBtn), {
          primary: !showSettingsButton,
          title: "Proofread again now",
        });
        retryButtons.push(retryBtn);
        actions.push(retryBtn);
        if (longerTimeout) {
          const longerBtn = createButton("2× timeout", () => retry(longerBtn, { timeoutSeconds: longerTimeout }), {
            title: `Retry once with a ${longerTimeout} s timeout (your setting stays ${timeoutSeconds} s)`,
          });
          retryButtons.push(longerBtn);
          actions.push(longerBtn);
        }
        if (errorKind !== "config") actions.push(createCopyDebugLogButton());
        if (retryTriggeredBySend) actions.push(createSendAnywayButton());

        bar.appendChild(buildBarRow({
          status: createStatus(errorTitle(errorKind, httpStatus), { tone: "danger" }).el,
          model: createModelControls({ model, thinking, barConfig: effectiveBarConfig }),
          metrics: metrics.el,
          actions,
          close: { title: "Dismiss", onClick: clearAll },
        }));
        appendNotices(bar, [{ level: "danger", text: message }]);
      },
      { mode: "error", role: "alert" },
    );
  }

  /**
   * Copies the debug log (built by the background, credentials removed) so the
   * user can paste it into an AI assistant.
   */
  function createCopyDebugLogButton() {
    const label = "Copy log";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn";
    copyBtn.textContent = label;
    copyBtn.title = "Copy a diagnostic log without passwords or API keys, to paste into an AI assistant";
    copyBtn.addEventListener("click", async () => {
      copyBtn.disabled = true;
      try {
        const resp = await browser.runtime.sendMessage({ type: "GET_DEBUG_LOG" });
        if (!resp?.ok || typeof resp.text !== "string") throw new Error(resp?.error || "No log");
        await navigator.clipboard.writeText(resp.text);
        copyBtn.textContent = "Copied ✓";
      } catch {
        copyBtn.textContent = "Copy failed";
        copyBtn.title = "Copying failed: copy the debug log from Settings → Diagnostics";
      }
      setTimeout(() => {
        if (!copyBtn.isConnected) return;
        copyBtn.textContent = label;
        copyBtn.disabled = false;
      }, 2500);
    });
    return copyBtn;
  }

  function renderInfoBar(message) {
    state.barCollapsed = false;
    clearSendingHighlight();
    hidePopover();
    renderBarShell((bar) => {
      bar.appendChild(buildBarRow({
        status: createStatus(message).el,
        close: { title: "Dismiss", onClick: clearAll },
      }));
    }, { mode: "info" });
  }

  function renderSendWarningBar(unresolvedCount) {
    state.barCollapsed = false;
    hidePopover();
    renderBarShell(
      (bar) => {
        const text = `${unresolvedCount} unresolved suggestion${unresolvedCount === 1 ? "" : "s"}`;
        bar.appendChild(buildBarRow({
          status: createStatus(text, { tone: "warn" }).el,
          actions: [
            createButton("Review", () => renderResultsBar(), { primary: true }),
            createSendAnywayButton(),
          ],
        }));
      },
      { mode: "send_warning", role: "alert" },
    );
  }

  function buildSubjectPreviewRow() {
    const row = document.createElement("div");
    row.className = "subject-row";

    const textWrap = document.createElement("div");
    textWrap.className = "subject-text";

    const label = document.createElement("span");
    label.className = "subject-label";
    label.textContent = "Subject:";
    textWrap.appendChild(label);

    const sorted = [...state.subjectIssues].sort((a, b) => a.start - b.start);
    let cursor = 0;
    for (const issue of sorted) {
      if (issue.start > cursor) {
        textWrap.appendChild(document.createTextNode(state.subjectText.slice(cursor, issue.start)));
      }
      const span = document.createElement("span");
      span.className = `subject-issue ${issue.category}`;
      span.dataset.issueId = issue.id;
      span.setAttribute("tabindex", "0");
      span.setAttribute("role", "button");
      span.textContent = state.subjectText.slice(issue.start, issue.end);
      span.title = `${issue.replacement} — ${issue.reason}`;
      span.addEventListener("click", (e) => {
        e.stopPropagation();
        showIssuePopover("subject", issue, span.getBoundingClientRect(), { pinned: true });
      });
      span.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          showIssuePopover("subject", issue, span.getBoundingClientRect(), {
            pinned: true,
            focusReplacement: true,
          });
        }
      });
      textWrap.appendChild(span);
      cursor = issue.end;
    }
    if (cursor < state.subjectText.length) {
      textWrap.appendChild(document.createTextNode(state.subjectText.slice(cursor)));
    }

    const applySubjBtn = document.createElement("button");
    applySubjBtn.type = "button";
    applySubjBtn.className = "btn";
    applySubjBtn.textContent = "Fix Subject";
    applySubjBtn.addEventListener("click", () => {
      applyAllSubjectIssues();
    });

    row.append(textWrap, applySubjBtn);
    return row;
  }

  function renderResultsBar() {
    const total = getUnresolvedCount();
    const allIssues = [...state.bodyIssues, ...state.subjectIssues];
    const counts = { spelling: 0, grammar: 0, style: 0 };
    for (const item of allIssues) {
      if (item.category === "spelling") counts.spelling++;
      else if (item.category === "style") counts.style++;
      else counts.grammar++;
    }

    // Every issue was corrected or ignored, as opposed to none being found.
    const allResolved = total === 0 && state.foundCount > 0;
    const collapsedLabel = total === 0
      ? (allResolved ? "AI Proofreader: no issues left" : "AI Proofreader: Clean")
      : `AI Proofreader: ${total} issue${total === 1 ? "" : "s"}`;

    renderBarShell(
      (bar) => {
        const status = total === 0
          ? createStatus(allResolved ? "No issues left" : "No issues found", { tone: "success" })
          : createStatus(`${total} suggestion${total === 1 ? "" : "s"}`);
        const countPills = total === 0
          ? []
          : ["spelling", "grammar", "style"]
            .filter((category) => counts[category] > 0)
            .map((category) => createCountPill(category, counts[category]));

        const tagModel = state.resultModel || state.modelUsed;
        let thinkingNoticeEl = null;
        let recheckBtn = null;
        const hasConfigChanged = () => Boolean(
          state.barConfig
            && (state.barConfig.model !== state.resultsRunModel
              || state.barConfig.thinkingLevel !== state.resultsRunThinkingLevel),
        );
        const syncRecheckBtn = () => {
          if (!recheckBtn) return;
          recheckBtn.title = hasConfigChanged()
            ? "Proofread again with the selected model and thinking level"
            : "Proofread again: a second pass can catch errors the first one missed";
        };

        const modelControl = createModelControls({
          model: tagModel,
          modelUsed: state.modelUsed,
          thinking: state.resultThinking,
          barConfig: state.barConfig,
          onConfigUpdated: (resp) => {
            state.resultModel = resp.model || state.resultModel;
            state.resultThinking = resp.thinking || "";
            state.thinkingNotice = "";
            if (thinkingNoticeEl) {
              thinkingNoticeEl.remove();
              thinkingNoticeEl = null;
            }
            syncRecheckBtn();
          },
        });

        const metrics = createMetricsPill();
        if (state.lastStats) {
          metrics.set({ tokens: state.lastStats.tokens, tokensPerSec: state.lastStats.tokensPerSec });
        }
        if (state.lastDurationMs) metrics.set(durationParts(state.lastDurationMs, "the answer arrived"));

        // Always offered, always blue and last, like Proofread in the confirm bar: a
        // second pass often finds errors the first one missed, also after
        // "No issues found" or once every issue was resolved.
        recheckBtn = createButton("Proofread", async () => {
          recheckBtn.disabled = true;
          recheckBtn.textContent = "Checking…";
          if (state.pendingConfigUpdate) {
            await state.pendingConfigUpdate.catch(() => {});
          }
          browser.runtime
            .sendMessage({
              type: "RETRY_PROOFREAD",
              triggeredBySend: state.triggeredBySend,
              scope: state.lastScope || "auto",
              includeQuoted: state.lastIncludeQuoted,
            })
            .catch(() => {
              renderErrorBar({
                message: "Could not reach the AI Proofreader background script. Click Retry to try again.",
                errorKind: "lost_background",
                model: state.barConfig?.model || tagModel,
                thinking: state.barConfig?.thinkingLabel || state.resultThinking,
                barConfig: state.barConfig,
                triggeredBySend: state.triggeredBySend,
                scope: state.lastScope || "auto",
              });
            });
        }, { primary: true });
        syncRecheckBtn();

        bar.appendChild(buildBarRow({
          status: status.el,
          counts: countPills,
          selection: state.isSelectionOnly,
          model: modelControl,
          metrics: metrics.el,
          skipped: createSkippedPill({
            ...(state.lastSkipInfo || {}),
            isSelectionOnly: state.isSelectionOnly,
            triggeredBySend: state.triggeredBySend,
          }, { reuseConsent: true }),
          actions: [
            state.triggeredBySend ? createSendAnywayButton() : null,
            total > 0 ? createButton("Correct all", () => applyAllIssues(), { apply: true }) : null,
            recheckBtn,
          ],
          minimize: () => {
            state.barCollapsed = true;
            renderResultsBar();
          },
          close: { title: "Remove all highlights and close", onClick: clearAll },
        }));

        [thinkingNoticeEl] = appendNotices(bar, [{ level: "warn", text: state.thinkingNotice }]);
        appendNotices(bar, [{ level: "warn", text: state.subjectNotice }]);

        if (state.subjectIssues.length > 0) {
          bar.appendChild(buildSubjectPreviewRow());
        }
      },
      { mode: "results", collapsible: true, collapsedLabel },
    );
  }

  /* ------------------------------------------------------------------------
   * Hit-Testing & Live Edit Invalidation
   * --------------------------------------------------------------------- */

  function findBodyIssueAtPoint(clientX, clientY) {
    for (const issue of state.bodyIssues) {
      if (!issue.range || issue.range.collapsed) continue;
      const rects = issue.range.getClientRects();
      for (const rect of rects) {
        if (
          clientX >= rect.left - 2 &&
          clientX <= rect.right + 2 &&
          clientY >= rect.top - 2 &&
          clientY <= rect.bottom + 4
        ) {
          return { issue, rect };
        }
      }
    }
    return null;
  }

  function isEventInsidePopover(event) {
    return Boolean(
      state.popoverEl &&
      typeof event.composedPath === "function" &&
      event.composedPath().includes(state.popoverEl),
    );
  }

  document.addEventListener("mousemove", (event) => {
    if (state.bodyIssues.length === 0) return;
    if (state.activeIssue?.pinned) return;

    clearTimeout(state.hoverCheckTimer);
    // Pointer on the popover: the user is reaching for it, so keep it open.
    if (isEventInsidePopover(event)) {
      pinActivePopover();
      return;
    }
    const x = event.clientX;
    const y = event.clientY;

    state.hoverCheckTimer = setTimeout(() => {
      // The popover may have been pinned since this check was queued.
      if (state.activeIssue?.pinned) return;
      const hit = findBodyIssueAtPoint(x, y);
      if (hit) {
        if (state.activeIssue?.issue?.id !== hit.issue.id) {
          showIssuePopover("body", hit.issue, hit.rect, { pinned: false });
        } else {
          clearTimeout(state.hoverHideTimer);
        }
      } else if (state.activeIssue && state.activeIssue.scope === "body" && !state.activeIssue.pinned) {
        scheduleHidePopover();
      }
    }, 90);
  });

  // Pressing anywhere outside an open model or effort list closes it.
  document.addEventListener("pointerdown", (event) => {
    const open = state.openDropdown;
    if (!open) return;
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    if (!path.includes(open.wrap)) open.close();
  }, true);

  document.addEventListener("click", (event) => {
    // Ignore clicks originating from inside our Shadow DOM host
    if (state.overlayHost && typeof event.composedPath === "function" && event.composedPath().includes(state.overlayHost)) {
      return;
    }
    if (state.bodyIssues.length === 0) {
      if (state.activeIssue) hidePopover();
      return;
    }

    const hit = findBodyIssueAtPoint(event.clientX, event.clientY);
    if (hit) {
      showIssuePopover("body", hit.issue, hit.rect, { pinned: true });
    } else if (state.activeIssue) {
      hidePopover();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.activeIssue) {
      event.preventDefault();
      hidePopover({ restoreEditorFocus: true });
    }
  });

  window.addEventListener("scroll", () => {
    if (state.activeIssue) {
      hidePopover();
    }
  }, true);

  // A narrower or wider compose window: hide or bring back whole elements of the row.
  let fitFrame = 0;
  window.addEventListener("resize", () => {
    if (!state.barVisible || fitFrame) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      fitBarRows();
    });
  });

  document.addEventListener("input", () => {
    if (state.bodyIssues.length === 0) return;

    let changed = false;
    const remaining = [];
    for (const issue of state.bodyIssues) {
      const r = issue.range;
      if (!r || r.collapsed || !document.body.contains(r.startContainer) || !document.body.contains(r.endContainer)) {
        changed = true;
        continue;
      }
      const currentText = utils.normalizeSpacesForMatch(r.toString());
      const expectedText = utils.normalizeSpacesForMatch(issue.original);
      if (currentText !== expectedText) {
        changed = true;
        continue;
      }
      remaining.push(issue);
    }

    if (changed) {
      state.bodyIssues = remaining;
      if (state.activeIssue?.scope === "body") {
        const stillExists = remaining.some((item) => item.id === state.activeIssue.issue.id);
        if (!stillExists) hidePopover();
      }
      syncCssHighlights();
      refreshResultsBar();
      notifyUnresolvedCount();
    }
  });

  /* ------------------------------------------------------------------------
   * Message Handling from Background Script
   * --------------------------------------------------------------------- */

  function getSelectionRangeInsideBody() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    if (!document.body || !document.body.contains(range.commonAncestorContainer)) {
      return null;
    }
    return range;
  }

  function handleExtractContent({ scope, forceSelection = false, isPlainText = false, includeQuoted = false } = {}) {
    const effectiveScope = typeof scope === "string"
      ? scope
      : (forceSelection ? "selection" : "auto");
    const plain = Boolean(isPlainText);
    state.lastIsPlainText = plain;
    state.lastScope = effectiveScope;

    let selectionRange = null;
    if (effectiveScope === "selection") {
      selectionRange = getSelectionRangeInsideBody();
      if (!selectionRange) {
        return {
          text: "",
          isSelectionOnly: true,
          wordCount: 0,
          charCount: 0,
          skipped: { quotes: false, signature: false, forwarded: false },
          skippedWords: { quotes: 0, signature: 0, forwarded: 0 },
          includedQuoted: false,
        };
      }
    } else if (effectiveScope === "auto") {
      selectionRange = getSelectionRangeInsideBody();
    }
    // effectiveScope === "full" deliberately leaves selectionRange = null

    const extracted = utils.extractEditableContent(document.body, {
      selectionRange,
      isPlainText: plain,
      includeQuoted: Boolean(includeQuoted),
    });
    state.lastExtracted = extracted;
    state.lastIncludeQuoted = Boolean(extracted.includedQuoted);
    state.sendingRanges = rangesFromSegments(extracted.segments);
    // An "Include" grows the highlight that is already showing right away.
    if (state.barMode === "confirm" || state.barMode === "loading") showSendingHighlight();
    return {
      text: extracted.text,
      isSelectionOnly: extracted.isSelectionOnly,
      wordCount: utils.countWords(extracted.text),
      charCount: extracted.text.length,
      skipped: extracted.skipped,
      skippedWords: extracted.skippedWords,
      includedQuoted: Boolean(extracted.includedQuoted),
    };
  }

  function handleShowResults(msg) {
    if (isStaleRequestSeq(msg.requestSeq)) {
      return {
        matchedBodyCount: state.bodyIssues.length,
        matchedSubjectCount: state.subjectIssues.length,
        ignoredStale: true,
      };
    }
    recordRequestSeq(msg.requestSeq);
    hidePopover();
    if (typeof msg.highlightStyle === "string") {
      state.highlightStyle = msg.highlightStyle === "underline" ? "underline" : "background";
      syncOverlayHighlightStyle();
    }
    state.modelUsed = msg.modelUsed || "";
    state.resultModel = msg.model || msg.modelUsed || "";
    state.resultThinking = typeof msg.thinking === "string" ? msg.thinking : "";
    state.thinkingNotice = typeof msg.thinkingNotice === "string" ? msg.thinkingNotice : "";
    state.barConfig = msg.barConfig ? cloneBarConfig(msg.barConfig) : null;
    state.resultsRunModel = state.barConfig?.model || state.resultModel;
    state.resultsRunThinkingLevel = state.barConfig?.thinkingLevel || "";
    state.lastStats = msg.stats || null;
    state.lastDurationMs = Number.isFinite(msg.durationMs) && msg.durationMs > 0 ? msg.durationMs : null;
    state.lastSkipInfo = {
      skipped: msg.skipped || null,
      skippedWords: msg.skippedWords || null,
      includedQuoted: Boolean(msg.includedQuoted),
      scope: typeof msg.scope === "string" ? msg.scope : "auto",
    };
    state.subjectNotice = "";
    clearSendingHighlight();
    state.loadingLabelEl = null;
    state.loadingMetrics = null;
    state.isSelectionOnly = Boolean(msg.isSelectionOnly);
    state.triggeredBySend = Boolean(msg.triggeredBySend);
    state.barCollapsed = false;

    const isPlainText = typeof msg.isPlainText === "boolean"
      ? msg.isPlainText
      : state.lastIsPlainText;

    // Match Subject issues
    state.subjectText = msg.subject || "";
    state.subjectIssues = state.subjectText
      ? utils.matchIssuesToText(state.subjectText, msg.subjectIssues || [])
      : [];

    // Re-extract live DOM segments for full-body checks in case user edited mid-request
    const extracted = msg.isSelectionOnly && state.lastExtracted
      ? state.lastExtracted
      : utils.extractEditableContent(document.body, { isPlainText, includeQuoted: state.lastIncludeQuoted });
    const matchedBody = utils.matchIssuesToText(extracted.text, msg.bodyIssues || []);

    const liveBodyIssues = [];
    for (const issue of matchedBody) {
      const endpoints = utils.resolveDomEndpoints(extracted.segments, issue.start, issue.end);
      if (!endpoints) continue;
      if (!document.body.contains(endpoints.startNode) || !document.body.contains(endpoints.endNode)) {
        continue;
      }
      try {
        const range = document.createRange();
        range.setStart(endpoints.startNode, endpoints.startOffset);
        range.setEnd(endpoints.endNode, endpoints.endOffset);
        if (range.collapsed) continue;
        if (utils.normalizeSpacesForMatch(range.toString()) !== utils.normalizeSpacesForMatch(issue.original)) {
          continue;
        }
        liveBodyIssues.push({
          ...issue,
          range,
        });
      } catch {
        // Skip invalid range
      }
    }

    state.bodyIssues = liveBodyIssues;
    state.foundCount = state.bodyIssues.length + state.subjectIssues.length;
    state.statsKey = typeof msg.statsKey === "string" ? msg.statsKey : "";
    syncCssHighlights();
    renderResultsBar();
    notifyUnresolvedCount();

    return {
      matchedBodyCount: state.bodyIssues.length,
      matchedSubjectCount: state.subjectIssues.length,
    };
  }

  /**
   * The model or effort was saved elsewhere (another compose window, Settings, or this
   * bar): ask the background for the bar's data so the controls show what will run.
   */
  function resyncBarControls() {
    const sync = state.syncBarControls;
    if (typeof sync !== "function") return;
    browser.runtime
      .sendMessage({
        type: "GET_BAR_CONFIG",
        charCount: state.barMode === "confirm" ? state.confirmCharCount : 0,
      })
      .then((resp) => {
        if (resp?.ok && state.syncBarControls === sync) sync(resp);
      })
      .catch(() => {});
  }

  // Changing the highlight style in Settings restyles highlights already showing;
  // a changed model or effort updates the model controls of a bar.
  if (browser.storage?.onChanged && typeof browser.storage.onChanged.addListener === "function") {
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[SETTINGS_STORAGE_KEY]) return;
      const next = changes[SETTINGS_STORAGE_KEY].newValue;
      const prev = changes[SETTINGS_STORAGE_KEY].oldValue;
      setHighlightStyle(next?.highlightStyle);
      if (next?.model !== prev?.model || next?.thinkingLevel !== prev?.thinkingLevel) {
        resyncBarControls();
      }
    });
  }

  browser.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== "string") return undefined;

    switch (message.type) {
      case "PING":
        return Promise.resolve({ ok: true });

      case "EXTRACT_CONTENT":
        return Promise.resolve(handleExtractContent(message));

      case "GET_STATUS": {
        const current = utils.extractEditableContent(document.body, {
          isPlainText: Boolean(message.isPlainText),
        });
        return Promise.resolve({
          unresolvedCount: getUnresolvedCount(),
          text: current.text,
        });
      }

      case "SHOW_LOADING":
        renderLoadingBar(message);
        return Promise.resolve({ ok: true });

      case "PROOFREAD_PROGRESS":
        updateLoadingProgress(message);
        return Promise.resolve({ ok: true });

      case "PROOFREAD_STATUS":
        updateLoadingStatus(message);
        return Promise.resolve({ ok: true });

      case "SHOW_CONFIRM":
        renderConfirmBar(message);
        return Promise.resolve({ ok: true });

      case "SHOW_RESULTS":
        return Promise.resolve(handleShowResults(message));

      case "SHOW_ERROR":
        renderErrorBar(message);
        return Promise.resolve({ ok: true });

      case "SHOW_QUOTED_ONLY":
        renderQuotedOnlyBar(message);
        return Promise.resolve({ ok: true });

      case "SHOW_INFO":
        renderInfoBar(message.message || "");
        return Promise.resolve({ ok: true });

      case "SHOW_SEND_WARNING":
        renderSendWarningBar(message.unresolvedCount || getUnresolvedCount());
        return Promise.resolve({ ok: true });

      case "NEXT_SUGGESTION":
        return Promise.resolve(focusNextSuggestion());

      case "CLEAR_ALL":
        clearAll();
        return Promise.resolve({ ok: true });

      default:
        return undefined;
    }
  });
})();
