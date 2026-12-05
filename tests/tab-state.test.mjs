import test from "node:test";
import assert from "node:assert/strict";

import {
  sanitizeTabState,
  updateTabState,
  getTabState,
  listTabStates,
} from "../extension/lib/tab-state.js";

function memoryArea() {
  const store = {};
  return {
    async get(key) {
      if (key === null) return structuredClone(store);
      return { [key]: structuredClone(store[key]) };
    },
    async set(obj) {
      Object.assign(store, structuredClone(obj));
    },
    async remove(key) {
      delete store[key];
    },
  };
}

test("tab state keeps a valid consent and in-flight marker, and drops malformed ones", () => {
  const state = sanitizeTabState({
    consent: { host: "chat-ai.academiccloud.de", encryptedWarningShown: 1, lengthWarningShown: 0, grantedAt: 5 },
    inFlight: { seq: 2, logId: "x", model: "m", startedAt: 9 },
  });
  assert.deepEqual(state.consent, {
    host: "chat-ai.academiccloud.de",
    encryptedWarningShown: true,
    lengthWarningShown: false,
    grantedAt: 5,
  });
  assert.deepEqual(state.inFlight, { seq: 2, logId: "x", model: "m", startedAt: 9 });

  const bad = sanitizeTabState({ consent: { host: 42 }, inFlight: "yes" });
  assert.equal(bad.consent, null);
  assert.equal(bad.inFlight, null);
});

test("listTabStates finds every compose tab's state in session storage", async () => {
  const area = memoryArea();
  await updateTabState(3, { inFlight: { seq: 1, logId: "a" } }, area);
  await updateTabState(8, { consent: { host: "h" } }, area);
  await area.set({ unrelatedKey: { foo: 1 } });

  const states = await listTabStates(area);
  assert.deepEqual(states.map(([id]) => id).sort((a, b) => a - b), [3, 8]);
  assert.equal((await getTabState(3, area)).inFlight.logId, "a");
});
