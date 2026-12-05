/**
 * Scoring for the benchmark: model issues against an answer key.
 *
 * Each model issue is located in the body with the add-on's own matcher. It then gets
 * one label against the answer key:
 *   found       right place, and applying the fix gives the same text as an accepted fix
 *   located     right place, wrong fix
 *   falseAlarm  matches no answer-key entry
 * Key entries nothing matched are `missed`.
 */
import "../../extension/compose/compose-utils.js";

const utils = globalThis.__aiProofreaderComposeUtils;

/** Weight of a false alarm on a text without errors (the "false-alarm bait" text). */
export const CLEAN_TEXT_FALSE_ALARM_WEIGHT = 2;

/** Turn the key's `before` + `original` into character spans in `body`. Throws if not unique. */
export function locateKey(body, key) {
  return key.map((entry) => {
    const probe = `${entry.before || ""}${entry.original}`;
    const first = body.indexOf(probe);
    if (first === -1) throw new Error(`answer key entry not found in text: ${JSON.stringify(probe)}`);
    if (body.indexOf(probe, first + 1) !== -1) {
      throw new Error(`answer key entry is not unique, add context: ${JSON.stringify(probe)}`);
    }
    const start = first + (entry.before || "").length;
    return { ...entry, start, end: start + entry.original.length };
  });
}

const squash = (s) => s.replace(/\s+/g, " ").trim();

function sameResult(body, a, aReplacement, b, bReplacement) {
  const from = Math.min(a.start, b.start);
  const to = Math.max(a.end, b.end);
  const apply = (span, replacement) =>
    squash(body.slice(from, span.start) + replacement + body.slice(span.end, to));
  return apply(a, aReplacement) === apply(b, bReplacement);
}

/**
 * Score one answer.
 * @param {object} text      corpus entry: `{ body, key }`
 * @param {Array}  bodyIssues issues the add-on kept for the body
 * @param {Array}  subjectIssues issues for the subject (always false alarms: no corpus subject has errors)
 */
export function scoreAnswer(text, bodyIssues = [], subjectIssues = []) {
  const keySpans = locateKey(text.body, text.key);
  const matched = utils.matchIssuesToText(text.body, bodyIssues);
  const unlocated = bodyIssues.length - matched.length;

  const taken = new Set();
  let found = 0;
  let located = 0;
  let falseAlarm = 0;
  const detail = [];

  for (const issue of matched) {
    const idx = keySpans.findIndex(
      (k, i) => !taken.has(i) && issue.start < k.end && issue.end > k.start,
    );
    if (idx === -1) {
      falseAlarm += 1;
      detail.push({ label: "falseAlarm", original: issue.original, replacement: issue.replacement });
      continue;
    }
    taken.add(idx);
    const k = keySpans[idx];
    const ok = k.fixes.some((fix) => sameResult(text.body, issue, issue.replacement, k, fix));
    if (ok) found += 1;
    else located += 1;
    detail.push({ label: ok ? "found" : "located", original: issue.original, replacement: issue.replacement, key: k.original });
  }
  falseAlarm += subjectIssues.length;
  for (const s of subjectIssues) detail.push({ label: "falseAlarm", original: s.original, replacement: s.replacement, scope: "subject" });

  const missed = keySpans.length - taken.size;
  return { keyCount: keySpans.length, found, located, missed, falseAlarm, unlocated, detail };
}

/** A failed or timed-out request: every answer-key entry counts as missed. */
export function scoreFailure(text) {
  return { keyCount: text.key.length, found: 0, located: 0, missed: text.key.length, falseAlarm: 0, unlocated: 0, detail: [] };
}

/**
 * recall, precision and F1 over a list of `{ text, score }`.
 * False alarms on a text without errors weigh `CLEAN_TEXT_FALSE_ALARM_WEIGHT`.
 */
export function summarize(items) {
  let keys = 0;
  let found = 0;
  let located = 0;
  let missed = 0;
  let falseAlarm = 0;
  let weightedFalse = 0;
  for (const { text, score } of items) {
    keys += score.keyCount;
    found += score.found;
    located += score.located;
    missed += score.missed;
    falseAlarm += score.falseAlarm;
    weightedFalse += score.falseAlarm * (text.key.length === 0 ? CLEAN_TEXT_FALSE_ALARM_WEIGHT : 1);
  }
  const recall = keys ? found / keys : 0;
  const denom = found + located + weightedFalse;
  const precision = denom ? found / denom : 0;
  const f1 = recall + precision ? (2 * recall * precision) / (recall + precision) : 0;
  return { keys, found, located, missed, falseAlarm, recall, precision, f1 };
}

/**
 * Re-check a stored score against the current answer key, for runs saved before the key
 * changed. Only "located" (wrong fix) entries can change: their fix is compared again with
 * the key's accepted fixes. Returns a new score; the stored one is left alone.
 */
export function rescore(text, score) {
  if (!score?.detail?.length) return score;
  const keySpans = locateKey(text.body, text.key);
  const out = { ...score, detail: score.detail.map((d) => ({ ...d })) };
  for (const d of out.detail) {
    if (d.label !== "located") continue;
    const k = keySpans.find((s) => s.original === d.key);
    if (!k) continue;
    for (let i = text.body.indexOf(d.original); i !== -1; i = text.body.indexOf(d.original, i + 1)) {
      const span = { start: i, end: i + d.original.length };
      if (span.start >= k.end || span.end <= k.start) continue;
      if (k.fixes.some((fix) => sameResult(text.body, span, d.replacement, k, fix))) {
        d.label = "found";
        out.found += 1;
        out.located -= 1;
      }
      break;
    }
  }
  return out;
}
