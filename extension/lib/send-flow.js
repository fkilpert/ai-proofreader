import { isBypassActive } from "./tab-state.js";

/**
 * Lightweight FNV-1a fingerprint to detect whether draft subject/body
 * changed since the last full-email proofread.
 */
export function computeDraftHash(subject, body) {
  const str = `${subject || ""}\u0000${body || ""}`;
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${str.length}:${hash >>> 0}`;
}

/**
 * Pure decision function for `browser.compose.onBeforeSend`.
 *
 * Returns one of:
 * - `{ action: "allow_bypass" }`
 * - `{ action: "warn_unresolved", unresolvedCount }`
 * - `{ action: "auto_proofread" }`
 * - `{ action: "allow_send" }`
 */
export function decideBeforeSend({
  settings = {},
  tabState = {},
  unresolvedCount = 0,
  currentHash = "",
  now = Date.now(),
} = {}) {
  if (isBypassActive(tabState, now)) {
    return { action: "allow_bypass" };
  }

  const count = Math.max(0, Number(unresolvedCount) || 0);
  if (settings.warnUnresolvedOnSend && count > 0) {
    return { action: "warn_unresolved", unresolvedCount: count };
  }

  if (settings.autoProofreadBeforeSend && tabState.lastCheckedHash !== currentHash) {
    return { action: "auto_proofread" };
  }

  return { action: "allow_send" };
}

/**
 * Pure decision function for what to do after a send-triggered proofread completes.
 *
 * Returns:
 * - `{ action: "send" }` when the draft is clean (0 issues) or empty
 * - `{ action: "cancel" }` when user review, confirmation, or error handling is required
 */
export function decideAfterSendCheck(outcome) {
  if (!outcome || typeof outcome !== "object") {
    return { action: "cancel" };
  }
  if (outcome.status === "completed" && (outcome.totalMatched || 0) === 0) {
    return { action: "send" };
  }
  if (outcome.status === "empty") {
    return { action: "send" };
  }
  return { action: "cancel" };
}
