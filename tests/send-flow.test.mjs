import test from "node:test";
import assert from "node:assert/strict";

import {
  BYPASS_SEND_TTL_MS,
  getTabState,
  updateTabState,
  deleteTabState,
  isBypassActive,
} from "../extension/lib/tab-state.js";
import {
  computeDraftHash,
  decideBeforeSend,
  decideAfterSendCheck,
} from "../extension/lib/send-flow.js";

function createMemorySessionStorage() {
  const store = new Map();
  return {
    async get(key) {
      return { [key]: store.get(key) };
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) {
        store.set(k, structuredClone(v));
      }
    },
    async remove(key) {
      store.delete(key);
    },
  };
}

test("tab-state persists pending confirmation and hash in session storage across reloads", async () => {
  const session = createMemorySessionStorage();
  const pending = {
    token: "tok-123",
    subject: "Hello",
    body: "Body text",
    isSelectionOnly: false,
    scope: "full",
    triggeredBySend: true,
  };

  await updateTabState(42, { pendingRequest: pending, activeRequestSeq: 3 }, session);
  const loaded = await getTabState(42, session);
  assert.equal(loaded.pendingRequest.token, "tok-123");
  assert.equal(loaded.pendingRequest.triggeredBySend, true);
  assert.equal(loaded.activeRequestSeq, 3);

  await deleteTabState(42, session);
  const afterDelete = await getTabState(42, session);
  assert.equal(afterDelete.pendingRequest, null);
  assert.equal(afterDelete.activeRequestSeq, 0);
});

test("updateTabState serializes concurrent sequence increments cleanly", async () => {
  const session = createMemorySessionStorage();
  const [s1, s2, s3] = await Promise.all([
    updateTabState(7, (cur) => ({ activeRequestSeq: cur.activeRequestSeq + 1 }), session),
    updateTabState(7, (cur) => ({ activeRequestSeq: cur.activeRequestSeq + 1 }), session),
    updateTabState(7, (cur) => ({ activeRequestSeq: cur.activeRequestSeq + 1 }), session),
  ]);
  assert.deepEqual([s1.activeRequestSeq, s2.activeRequestSeq, s3.activeRequestSeq], [1, 2, 3]);
});

test("isBypassActive honors expiry window", () => {
  const now = 100_000;
  assert.equal(isBypassActive({ bypassSendUntil: now + BYPASS_SEND_TTL_MS }, now), true);
  assert.equal(isBypassActive({ bypassSendUntil: now }, now), false);
  assert.equal(isBypassActive({ bypassSendUntil: now - 1 }, now), false);
  assert.equal(isBypassActive({ bypassSendUntil: 0 }, now), false);
});

test("computeDraftHash changes whenever subject or body changes", () => {
  const h1 = computeDraftHash("Subj", "Body");
  const h2 = computeDraftHash("Subj", "Body");
  const h3 = computeDraftHash("Subj!", "Body");
  const h4 = computeDraftHash("Subj", "Body!");
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.notEqual(h1, h4);
});

test("decideBeforeSend covers bypass, expired bypass, unresolved warning, auto-proofread, and default send", () => {
  const now = 50_000;
  const hash = computeDraftHash("Hi", "Hello world");

  // 1. Active bypass takes precedence over warnings and auto-proofread
  assert.deepEqual(
    decideBeforeSend({
      settings: { warnUnresolvedOnSend: true, autoProofreadBeforeSend: true },
      tabState: { bypassSendUntil: now + 5000, lastCheckedHash: null },
      unresolvedCount: 3,
      currentHash: hash,
      now,
    }),
    { action: "allow_bypass" },
  );

  // 2. Expired bypass falls through to warning
  assert.deepEqual(
    decideBeforeSend({
      settings: { warnUnresolvedOnSend: true, autoProofreadBeforeSend: true },
      tabState: { bypassSendUntil: now - 10, lastCheckedHash: null },
      unresolvedCount: 2,
      currentHash: hash,
      now,
    }),
    { action: "warn_unresolved", unresolvedCount: 2 },
  );

  // 3. No unresolved warning -> auto-proofread when hash does not match
  assert.deepEqual(
    decideBeforeSend({
      settings: { warnUnresolvedOnSend: true, autoProofreadBeforeSend: true },
      tabState: { bypassSendUntil: 0, lastCheckedHash: "stale-hash" },
      unresolvedCount: 0,
      currentHash: hash,
      now,
    }),
    { action: "auto_proofread" },
  );

  // 4. Auto-proofread skipped when draft already checked with matching hash
  assert.deepEqual(
    decideBeforeSend({
      settings: { warnUnresolvedOnSend: false, autoProofreadBeforeSend: true },
      tabState: { bypassSendUntil: 0, lastCheckedHash: hash },
      unresolvedCount: 0,
      currentHash: hash,
      now,
    }),
    { action: "allow_send" },
  );

  // 5. Default behavior when both send guards are disabled
  assert.deepEqual(
    decideBeforeSend({
      settings: { warnUnresolvedOnSend: false, autoProofreadBeforeSend: false },
      tabState: { bypassSendUntil: 0, lastCheckedHash: null },
      unresolvedCount: 4,
      currentHash: hash,
      now,
    }),
    { action: "allow_send" },
  );
});

test("decideAfterSendCheck sends only on clean completion or empty draft", () => {
  assert.deepEqual(decideAfterSendCheck({ status: "completed", totalMatched: 0 }), { action: "send" });
  assert.deepEqual(decideAfterSendCheck({ status: "empty", totalMatched: 0 }), { action: "send" });
  assert.deepEqual(decideAfterSendCheck({ status: "completed", totalMatched: 1 }), { action: "cancel" });
  assert.deepEqual(decideAfterSendCheck({ status: "awaiting_confirm", totalMatched: 0 }), { action: "cancel" });
  assert.deepEqual(decideAfterSendCheck({ status: "error", totalMatched: 0 }), { action: "cancel" });
  assert.deepEqual(decideAfterSendCheck({ status: "cancelled", totalMatched: 0 }), { action: "cancel" });
  assert.deepEqual(decideAfterSendCheck(null), { action: "cancel" });
});
