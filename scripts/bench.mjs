#!/usr/bin/env node
/**
 * Benchmark runner: sends the corpus texts to the models with the add-on's own request
 * code (extension/lib/llm.js) and scores the answers against the answer keys.
 *
 *   node scripts/bench.mjs [--models a,b] [--texts T1,T2] [--thinking recommended]
 *                          [--runs 1] [--parallel 2] [--timeout 120] [--out bench/runs/<date>/round0]
 *
 * Reads SAIA_API_BASE and SAIA_API_KEY from `.env` (never printed, never written to the
 * output). One JSON line per request goes to `<out>.jsonl`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { proofreadWithLlm, ProofreadError } from "../extension/lib/llm.js";
import { sanitizeSettings } from "../extension/lib/storage.js";
import { MODEL_TABLE, resolveThinking } from "../extension/lib/models.js";
import { scoreAnswer, scoreFailure, summarize } from "../bench/lib/score.mjs";

// Node's fetch ignores HTTP(S)_PROXY unless this is set. Behind a proxy, start again with it.
if (!process.env.NODE_USE_ENV_PROXY && (process.env.HTTPS_PROXY || process.env.https_proxy)) {
  const again = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
  });
  process.exit(again.status ?? 1);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const name = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[name] = true;
    else { out[name] = next; i++; }
  }
  return out;
}

function loadEnv(path) {
  const env = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return env;
}

async function loadCorpus(only) {
  const dir = resolve(root, "bench/corpus");
  const texts = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort()) {
    texts.push((await import(resolve(dir, file))).default);
  }
  return only ? texts.filter((t) => only.includes(t.id)) : texts;
}

/** A tiny in-memory stand-in for browser.storage.local (capability memory). */
function memoryStorage() {
  const data = {};
  return {
    async get(key) { return typeof key === "string" ? { [key]: data[key] } : { ...data }; },
    async set(obj) { Object.assign(data, obj); },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = loadEnv(resolve(root, ".env"));
  if (!env.SAIA_API_KEY || !env.SAIA_API_BASE) {
    console.error("`.env` needs SAIA_API_BASE and SAIA_API_KEY.");
    process.exit(2);
  }
  const apiKey = env.SAIA_API_KEY;
  const redact = (s) => (typeof s === "string" ? s.split(apiKey).join("***") : s);

  const models = typeof args.models === "string" ? args.models.split(",") : Object.keys(MODEL_TABLE);
  const texts = await loadCorpus(typeof args.texts === "string" ? args.texts.split(",") : null);
  const levels = typeof args.thinking === "string" ? args.thinking.split(",") : ["recommended"];
  const runs = Number(args.runs) || 1;
  const parallel = Math.max(1, Number(args.parallel) || 2);
  const timeoutSeconds = Number(args.timeout) || 120;
  const date = new Date().toISOString().slice(0, 10);
  const outBase = resolve(root, typeof args.out === "string" ? args.out : `bench/runs/${date}/round0`);
  mkdirSync(dirname(outBase), { recursive: true });
  const jsonl = `${outBase}.jsonl`;
  // --resume keeps the requests already in the file and runs only the rest.
  const done = new Set();
  if (args.resume) {
    try {
      for (const line of readFileSync(jsonl, "utf8").split("\n").filter(Boolean)) {
        const r = JSON.parse(line);
        done.add(`${r.model}|${r.thinking}|${r.text}|${r.run}`);
      }
    } catch {
      // no earlier file
    }
  } else {
    writeFileSync(jsonl, "");
  }

  if (done.size) console.log(`resuming: ${done.size} requests already done`);
  console.log(`models ${models.length}, texts ${texts.length}, levels ${levels.join("/")}, runs ${runs}, parallel ${parallel}, timeout ${timeoutSeconds}s`);

  const records = [];
  const storageArea = memoryStorage();

  async function runOne(model, level, text, run) {
    const settings = sanitizeSettings({
      apiBaseUrl: env.SAIA_API_BASE,
      apiKey,
      model,
      thinkingLevel: level,
      timeoutSeconds,
    });
    const resolved = resolveThinking(model, level);
    const record = { model, thinking: level, text: text.id, run, requested: resolved.send };
    for (let attempt = 1; attempt <= 4; attempt++) {
      const trace = {};
      const startedAt = Date.now();
      try {
        const result = await proofreadWithLlm({
          settings, subject: text.subject, body: text.body, trace, storageArea,
        });
        record.ok = true;
        record.seconds = (Date.now() - startedAt) / 1000;
        record.sent = result.thinking?.sent ?? null;
        record.rejected = result.thinking?.rejected ?? null;
        record.firstTokenMs = trace.firstTokenMs ?? null;
        record.tokens = result.usage?.completion_tokens ?? result.stats?.tokens ?? null;
        record.finishReason = trace.finishReason ?? null;
        record.attempts = trace.attempts?.length ?? 1;
        record.paramFallbacks = trace.paramFallbacks ?? [];
        record.dropped = trace.issues?.dropped?.map((d) => d.code) ?? [];
        record.score = scoreAnswer(text, result.bodyIssues, result.subjectIssues);
        // The issues themselves (test text only), so a run can be scored again after a key change.
        const keep = (i) => ({ original: i.original, replacement: i.replacement, contextBefore: i.contextBefore, contextAfter: i.contextAfter });
        record.issues = { body: result.bodyIssues.map(keep), subject: result.subjectIssues.map(keep) };
        return record;
      } catch (err) {
        record.ok = false;
        record.seconds = (Date.now() - startedAt) / 1000;
        record.error = {
          kind: err instanceof ProofreadError ? err.kind : err?.name || "error",
          message: redact(String(err?.message || err)).slice(0, 300),
        };
        record.attempts = trace.attempts?.length ?? 1;
        record.partial = trace.partial ?? null;
        if (record.error.kind === "rate_limit" && attempt < 4) {
          const wait = 20 * attempt;
          record.rateLimited = (record.rateLimited || 0) + 1;
          console.log(`  429 for ${model}; waiting ${wait}s`);
          await sleep(wait * 1000);
          continue;
        }
        record.score = scoreFailure(text);
        return record;
      }
    }
    return record;
  }

  for (const model of models) {
    const jobs = [];
    for (const level of levels) for (const text of texts) for (let run = 1; run <= runs; run++) {
      if (!done.has(`${model}|${level}|${text.id}|${run}`)) jobs.push({ level, text, run });
    }
    let next = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        const rec = await runOne(model, job.level, job.text, job.run);
        records.push({ rec, text: job.text });
        appendFileSync(jsonl, `${JSON.stringify(rec)}\n`);
        const s = rec.score;
        const status = rec.ok ? "ok  " : `FAIL(${rec.error.kind})`;
        console.log(`${model.padEnd(28)} ${job.text.id} ${status} ${rec.seconds.toFixed(1).padStart(6)}s sent=${rec.sent ?? rec.requested ?? "-"} found ${s.found}/${s.keyCount} located ${s.located} false ${s.falseAlarm}${rec.rejected ? ` REJECTED=${rec.rejected}` : ""}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, worker));
  }

  console.log("\nmodel × thinking: recall precision F1 | failures | median s | max s");
  const groups = new Map();
  for (const { rec, text } of records) {
    const k = `${rec.model} [${rec.thinking}]`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ rec, text });
  }
  for (const [k, items] of groups) {
    const s = summarize(items.map(({ rec, text }) => ({ text, score: rec.score })));
    const secs = items.map((i) => i.rec.seconds).sort((a, b) => a - b);
    const fails = items.filter((i) => !i.rec.ok).length;
    console.log(`${k.padEnd(44)} ${s.recall.toFixed(2)} ${s.precision.toFixed(2)} ${s.f1.toFixed(2)} | ${fails}/${items.length} | ${secs[Math.floor(secs.length / 2)].toFixed(1)} | ${secs[secs.length - 1].toFixed(1)}`);
  }
  console.log(`\nraw results: ${jsonl.replace(root + "/", "")}`);
}

main().catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});
