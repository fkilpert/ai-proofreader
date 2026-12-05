import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

import { locateKey, scoreAnswer, scoreFailure, summarize } from "../bench/lib/score.mjs";

const corpusDir = new URL("../bench/corpus/", import.meta.url);
const corpus = [];
for (const file of readdirSync(corpusDir).filter((f) => f.endsWith(".mjs")).sort()) {
  corpus.push((await import(new URL(file, corpusDir))).default);
}

test("every answer key entry sits exactly once in its text", () => {
  assert.equal(corpus.length, 5);
  for (const text of corpus) {
    const spans = locateKey(text.body, text.key);
    for (const span of spans) assert.equal(text.body.slice(span.start, span.end), span.original);
  }
});

test("a fix with a different span but the same result counts as found", () => {
  const t2 = corpus.find((t) => t.id === "T2");
  const score = scoreAnswer(t2, [
    { original: "teh", replacement: "the" },
    { original: "recieve", replacement: "receive" },
    { original: "its", replacement: "it's" }, // the key span is "its important"
    { original: "better then", replacement: "better than" },
    { original: "monday", replacement: "Tuesday" }, // right place, wrong fix
    { original: "Best regards", replacement: "Kind regards" }, // no key entry here
  ]);
  assert.equal(score.found, 4);
  assert.equal(score.located, 1);
  assert.equal(score.falseAlarm, 1);
  assert.equal(score.missed, 5);
});

test("false alarms on the clean text weigh double", () => {
  const t3 = corpus.find((t) => t.id === "T3");
  const t1 = corpus.find((t) => t.id === "T1");
  const clean = scoreAnswer(t3, [{ original: "Backlog", replacement: "Rückstand" }]);
  assert.equal(clean.falseAlarm, 1);
  const found = scoreAnswer(t1, [{ original: "koop-Rollenspiel", replacement: "Koop-Rollenspiel" }]);
  const s = summarize([{ text: t3, score: clean }, { text: t1, score: found }]);
  assert.equal(s.found, 1);
  assert.equal(s.keys, 3);
  assert.equal(s.precision, 1 / 3); // 1 found, 1 false alarm weighing 2
});

test("a failed request misses every entry", () => {
  const t4 = corpus.find((t) => t.id === "T4");
  const s = summarize([{ text: t4, score: scoreFailure(t4) }]);
  assert.equal(s.missed, t4.key.length);
  assert.equal(s.f1, 0);
});

test("rescoring turns a wrong fix into a found one once the key accepts it", async () => {
  const { rescore } = await import("../bench/lib/score.mjs");
  const t2 = corpus.find((t) => t.id === "T2");
  const stored = {
    keyCount: 10, found: 0, located: 1, missed: 9, falseAlarm: 0, unlocated: 0,
    detail: [{ label: "located", original: "he go to the client", replacement: "he's going to the client", key: "he go" }],
  };
  const s = rescore(t2, stored);
  assert.equal(s.found, 1);
  assert.equal(s.located, 0);
  assert.equal(stored.found, 0); // the stored score is not changed
});
