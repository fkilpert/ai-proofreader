/**
 * Per-compose-tab state persisted in `browser.storage.session` so it survives
 * Manifest V3 background event-page unloads while staying strictly in RAM
 * (automatically cleared when Thunderbird exits).
 */

export const BYPASS_SEND_TTL_MS = 15_000;
export const TAB_STATE_PREFIX = "aiProofreaderTabState:";

export const DEFAULT_TAB_STATE = Object.freeze({
  pendingRequest: null,
  bypassSendUntil: 0,
  lastCheckedHash: null,
  unresolvedCount: 0,
  activeRequestSeq: 0,
  // Set when the user confirmed sending this draft to a host; lets Retry skip the
  // confirm bar. { host, encryptedWarningShown, lengthWarningShown, grantedAt }
  consent: null,
  // Set while a request runs. A background start that finds it set knows the
  // request was lost when Thunderbird unloaded the background script.
  // { seq, logId, model, startedAt }
  inFlight: null,
});

// Fallback in-memory map used only when no storageArea is available.
const fallbackMemoryStore = new Map();

// Per-tab async serialization queue to prevent overlapping read-modify-write races.
const tabMutationQueues = new Map();

function getStorageKey(tabId) {
  return `${TAB_STATE_PREFIX}${tabId}`;
}

function resolveSessionStorage(storageArea) {
  if (storageArea !== undefined) return storageArea;
  return globalThis.browser?.storage?.session || null;
}

export function sanitizeTabState(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    pendingRequest: src.pendingRequest && typeof src.pendingRequest === "object"
      ? { ...src.pendingRequest }
      : null,
    bypassSendUntil: typeof src.bypassSendUntil === "number" && Number.isFinite(src.bypassSendUntil)
      ? src.bypassSendUntil
      : 0,
    lastCheckedHash: typeof src.lastCheckedHash === "string" ? src.lastCheckedHash : null,
    unresolvedCount: typeof src.unresolvedCount === "number" && Number.isFinite(src.unresolvedCount)
      ? Math.max(0, Math.floor(src.unresolvedCount))
      : 0,
    activeRequestSeq: typeof src.activeRequestSeq === "number" && Number.isFinite(src.activeRequestSeq)
      ? Math.max(0, Math.floor(src.activeRequestSeq))
      : 0,
    consent: src.consent && typeof src.consent === "object" && typeof src.consent.host === "string"
      ? {
          host: src.consent.host,
          encryptedWarningShown: Boolean(src.consent.encryptedWarningShown),
          lengthWarningShown: Boolean(src.consent.lengthWarningShown),
          grantedAt: Number(src.consent.grantedAt) || 0,
        }
      : null,
    inFlight: src.inFlight && typeof src.inFlight === "object"
      ? { ...src.inFlight }
      : null,
  };
}

/**
 * All tab states in session storage, as `[tabId, state]` pairs (used at background start).
 */
export async function listTabStates(storageArea) {
  const area = resolveSessionStorage(storageArea);
  if (!area || typeof area.get !== "function") {
    return Array.from(fallbackMemoryStore.entries())
      .map(([key, value]) => [Number(key.slice(TAB_STATE_PREFIX.length)), sanitizeTabState(value)]);
  }
  const all = await area.get(null);
  return Object.entries(all || {})
    .filter(([key]) => key.startsWith(TAB_STATE_PREFIX))
    .map(([key, value]) => [Number(key.slice(TAB_STATE_PREFIX.length)), sanitizeTabState(value)]);
}

export function isBypassActive(tabState, now = Date.now()) {
  return typeof tabState?.bypassSendUntil === "number" && tabState.bypassSendUntil > now;
}

export async function getTabState(tabId, storageArea) {
  const key = getStorageKey(tabId);
  const area = resolveSessionStorage(storageArea);
  if (area && typeof area.get === "function") {
    const data = await area.get(key);
    return sanitizeTabState(data?.[key]);
  }
  return sanitizeTabState(fallbackMemoryStore.get(key));
}

export function updateTabState(tabId, patchOrUpdater, storageArea) {
  const key = getStorageKey(tabId);
  const prevQueue = tabMutationQueues.get(key) || Promise.resolve();

  const nextTask = prevQueue
    .catch(() => {})
    .then(async () => {
      const current = await getTabState(tabId, storageArea);
      const patch = typeof patchOrUpdater === "function"
        ? patchOrUpdater(current)
        : (patchOrUpdater || {});
      const next = sanitizeTabState({ ...current, ...patch });

      const area = resolveSessionStorage(storageArea);
      if (area && typeof area.set === "function") {
        await area.set({ [key]: next });
      } else {
        fallbackMemoryStore.set(key, next);
      }
      return next;
    });

  const settled = nextTask.finally(() => {
    if (tabMutationQueues.get(key) === settled) {
      tabMutationQueues.delete(key);
    }
  });
  tabMutationQueues.set(key, settled);
  return nextTask;
}

export function deleteTabState(tabId, storageArea) {
  const key = getStorageKey(tabId);
  const prevQueue = tabMutationQueues.get(key) || Promise.resolve();

  const nextTask = prevQueue
    .catch(() => {})
    .then(async () => {
      const area = resolveSessionStorage(storageArea);
      if (area && typeof area.remove === "function") {
        await area.remove(key);
      } else {
        fallbackMemoryStore.delete(key);
      }
    });

  const settled = nextTask.finally(() => {
    if (tabMutationQueues.get(key) === settled) {
      tabMutationQueues.delete(key);
    }
  });
  tabMutationQueues.set(key, settled);
  return nextTask;
}
