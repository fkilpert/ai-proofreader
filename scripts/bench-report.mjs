#!/usr/bin/env node
/**
 * Turn a benchmark run (`<out>.jsonl` from scripts/bench.mjs) into an HTML report.
 *
 *   node scripts/bench-report.mjs bench/runs/2026-12-05/round0.jsonl [more.jsonl ...] [out.html]
 *
 * Several run files (e.g. one per provider) go into one report; the first names the
 * output file and its notes.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { locateKey, rescore, scoreAnswer, summarize } from "../bench/lib/score.mjs";
import { describeThinking, resolveThinking } from "../extension/lib/models.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliArgs = process.argv.slice(2);
const inPaths = cliArgs.filter((a) => a.endsWith(".jsonl"));
const outArg = cliArgs.find((a) => a.endsWith(".html"));
const inPath = inPaths[0];
if (!inPath) {
  console.error("usage: bench-report.mjs <run.jsonl> [more.jsonl ...] [out.html]");
  process.exit(2);
}
const outPath = outArg || inPath.replace(/\.jsonl$/, ".html");
// Optional hand-written findings next to the run: <run>.notes.html (an HTML fragment).
let notes = "";
try {
  notes = readFileSync(inPath.replace(/\.jsonl$/, ".notes.html"), "utf8");
} catch {
  // none
}

const records = inPaths.flatMap((p) => readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
// Runs from before the --provider option are GWDG SAIA runs.
for (const r of records) r.provider ??= "saia";
const PROVIDER_LABELS = { saia: "GWDG SAIA", kiconnect: "KI-Connect" };
const providers = [...new Set(records.map((r) => r.provider))];
const providerLabel = (id) => PROVIDER_LABELS[id] || id;
const multiProvider = providers.length > 1;
const providerList = providers.map(providerLabel).join(" and ");
// A model id offered by more than one provider is shown with its provider.
const providersOf = new Map();
for (const r of records) providersOf.set(r.model, new Set([...(providersOf.get(r.model) || []), r.provider]));
const shownName = (provider, model) => (providersOf.get(model).size > 1 ? `${model} · ${providerLabel(provider)}` : model);
const corpusDir = resolve(root, "bench/corpus");
const texts = [];
for (const f of readdirSync(corpusDir).filter((x) => x.endsWith(".mjs")).sort()) {
  texts.push((await import(resolve(corpusDir, f))).default);
}
const textById = Object.fromEntries(texts.map((t) => [t.id, t]));

// Score against the current answer keys: from the saved issues when the run has them,
// otherwise by re-checking the wrong fixes.
let rescored = 0;
for (const r of records) {
  if (!r.ok) continue;
  const t = textById[r.text];
  const before = r.score.found;
  r.score = r.issues ? scoreAnswer(t, r.issues.body, r.issues.subject) : rescore(t, r.score);
  if (r.score.found !== before) rescored += 1;
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

const byModel = new Map();
for (const r of records) {
  const k = `${r.provider}|${r.model}|${r.thinking}`;
  if (!byModel.has(k)) byModel.set(k, []);
  byModel.get(k).push(r);
}

const rows = [...byModel.values()].map((rs) => {
  const { provider, model, thinking } = rs[0];
  const s = summarize(rs.map((r) => ({ text: textById[r.text], score: r.score })));
  const secs = rs.map((r) => r.seconds);
  const okSecs = rs.filter((r) => r.ok).map((r) => r.seconds);
  const fails = rs.filter((r) => !r.ok);
  const level = describeThinking(resolveThinking(model, thinking)) || "none";
  const rejected = rs.find((r) => r.rejected)?.rejected || null;
  const perText = Object.fromEntries(rs.map((r) => [r.text, r]));
  const t3 = perText.T3;
  const noAccess = fails.length === rs.length && fails.every((f) => /\b403\b/.test(f.error?.message || ""));
  const verdict = noAccess ? "noaccess" : fails.length === rs.length ? "drop" : s.f1 < 0.2 ? "drop" : "keep";
  const why = noAccess ? "HTTP 403: the key has no access" : fails.length === rs.length ? "every request failed" : s.f1 < 0.2 ? "F1 below 0.2" : "";
  return {
    provider, model, name: shownName(provider, model), thinking, level, rejected, s, fails, perText,
    t3False: t3?.ok ? t3.score.falseAlarm : null,
    med: median(okSecs.length ? okSecs : secs),
    max: Math.max(...secs),
    tokens: median(rs.filter((r) => r.tokens).map((r) => r.tokens)),
    stalls: rs.reduce((n, r) => n + Math.max(0, (r.attempts || 1) - 1), 0),
    verdict, why,
  };
}).sort((a, b) => b.s.f1 - a.s.f1 || a.med - b.med);

const rowsByKey = new Map(rows.map((r) => [`${r.provider}|${r.model}`, r]));
const kept = rows.filter((r) => r.verdict === "keep");
const tested = rows.filter((r) => r.verdict !== "noaccess");
const noAccess = rows.filter((r) => r.verdict === "noaccess");
const best = rows[0];
const fastestGood = [...kept].filter((r) => r.s.f1 >= best.s.f1 - 0.05).sort((a, b) => a.med - b.med)[0];
const allFails = rows.flatMap((r) => r.fails.map((f) => ({ model: r.model, ...f })));
const totalReq = records.length;
const date = (inPath.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || "";
const f2 = (x) => x.toFixed(2);
const sec = (x) => (x >= 100 ? x.toFixed(0) : x.toFixed(1));

const headline = fastestGood && fastestGood !== best
  ? `${best.name} scores best; ${fastestGood.name} comes close in ${sec(fastestGood.med)} s`
  : `${best.name} scores best, at ${sec(best.med)} s per text`;

// Dots of the first provider are filled, the others hollow.
const points = tested.map((r) => ({ m: r.name, f1: +r.s.f1.toFixed(3), s: +r.med.toFixed(1), keep: r.verdict === "keep", fails: r.fails.length, hollow: r.provider !== providers[0] }));

const cell = (r, id) => {
  const x = r.perText[id];
  if (!x) return `<td class="n">–</td>`;
  if (!x.ok) return `<td class="n bad" title="${esc(x.error?.message)}">${esc(x.error?.kind)}</td>`;
  const k = x.score.keyCount;
  const fa = x.score.falseAlarm;
  const main = k ? `${x.score.found}/${k}` : (fa ? "" : "clean");
  const extra = fa ? `<span class="fa">+${fa}✗</span>` : "";
  return `<td class="n${k && x.score.found === k && !fa ? " full" : ""}" title="${sec(x.seconds)} s · located ${x.score.located} · false alarms ${fa}">${main}${extra}</td>`;
};

const tableRows = rows.map((r) => `<tr class="${r.verdict}">
${multiProvider ? `<td>${esc(providerLabel(r.provider))}</td>` : ""}<td><b>${esc(r.model)}</b>${r.rejected ? `<br><small class="bad">level rejected: ${esc(r.rejected)}</small>` : ""}</td>
<td>${esc(r.level)}</td>
<td class="n">${f2(r.s.recall)}</td><td class="n">${f2(r.s.precision)}</td><td class="n f1">${f2(r.s.f1)}</td>
${texts.map((t) => cell(r, t.id)).join("")}
<td class="n">${sec(r.med)}</td><td class="n">${sec(r.max)}</td>
<td class="n">${r.fails.length ? `<span class="bad">${r.fails.length}</span>` : "0"}</td>
<td>${r.verdict === "keep" ? "keep" : r.verdict === "noaccess" ? `not tested <small>${esc(r.why)}</small>` : `<span class="bad">drop</span> <small>${esc(r.why)}</small>`}</td></tr>`).join("\n");

const detailFor = (r) => {
  const items = Object.values(r.perText).sort((a, b) => a.text.localeCompare(b.text)).map((x) => {
    if (!x.ok) return `<li><b>${esc(x.text)}</b>: <span class="bad">${esc(x.error?.kind)}</span>, ${esc(x.error?.message)}</li>`;
    const t = textById[x.text];
    const foundKeys = new Set(x.score.detail.filter((d) => d.key).map((d) => d.key));
    const missed = t.key.filter((k) => !foundKeys.has(k.original)).map((k) => `<q>${esc(k.original)}</q>`);
    const bits = x.score.detail.filter((d) => d.label !== "found").map((d) =>
      `${d.label === "located" ? "wrong fix" : "false alarm"}: <q>${esc(d.original)}</q> → <q>${esc(d.replacement)}</q>`);
    if (missed.length) bits.push(`missed ${missed.join(", ")}`);
    return `<li><b>${esc(x.text)}</b> ${sec(x.seconds)} s: ${bits.length ? bits.join("; ") : "all correct"}</li>`;
  }).join("");
  return `<details><summary>${esc(r.name)} <small>F1 ${f2(r.s.f1)}</small></summary><ul>${items}</ul></details>`;
};

const answered = (id) => records.filter((r) => r.ok && r.text === id && rowsByKey.get(`${r.provider}|${r.model}`)?.verdict !== "noaccess");
const textBlocks = texts.map((t) => {
  const spans = locateKey(t.body, t.key).sort((a, b) => a.start - b.start);
  const rs = answered(t.id);
  const hits = (k) => rs.filter((r) => r.score.detail.some((d) => d.label === "found" && d.key === k.original)).length;
  let html = "";
  let at = 0;
  spans.forEach((k, n) => {
    html += esc(t.body.slice(at, k.start));
    html += `<mark title="${esc(k.category)}">${esc(k.original)}</mark><sup>${n + 1}</sup><ins>${esc(k.fixes[0])}</ins>`;
    at = k.end;
  });
  html += esc(t.body.slice(at));
  const list = spans.map((k, n) => `<li value="${n + 1}"><q>${esc(k.original)}</q> → ${k.fixes.map((f) => `<q>${esc(f)}</q>`).join(" or ")} <small>${esc(k.category)} · found by ${hits(k)} of ${rs.length}</small></li>`).join("");
  const falseAlarms = rs.reduce((n, r) => n + r.score.falseAlarm, 0);
  return `<article class="text"><h3>${esc(t.id)} ${esc(t.name)} <small>${esc(t.language)} · ${t.body.split(/\s+/).length} words · ${t.key.length ? `${t.key.length} errors` : "no errors"}</small></h3>
${t.subject ? `<p class="subj"><b>Subject:</b> ${esc(t.subject)}</p>` : `<p class="subj"><b>Subject:</b> <i>none (body only)</i></p>`}
<div class="body">${html}</div>
${t.key.length ? `<ol class="keys">${list}</ol>` : `<p class="note">No errors: anything flagged here is a false alarm and counts double. ${rs.length} models answered; ${falseAlarms} false alarms in total.</p>`}</article>`;
}).join("\n");

const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Proofreader benchmark round 0</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&family=Inter:wght@400;600&display=swap" rel="stylesheet">
<style>
/* VOICE: a newspaper graphics desk reporting a screening run, finding first, plain and exact.
   IDEA: a lab test sheet — one chart of quality against speed, then the full score sheet.
   PICTURE: scatter of F1 against median seconds per model, the 120 s limit drawn as a wall.
   COLOUR and TYPE: ice ground, ink text, one hot pink for failures and dropped models; Space Grotesk + Inter.
   LAYOUT: headline and three figures, chart full width, score table, per-model details, method. */
:root{color-scheme:light dark;--bg:light-dark(#dff1f7,#06222e);--ink:light-dark(#06222e,#dff1f7);--soft:light-dark(#3d5a66,#9cc3d0);--line:light-dark(#b5d6e1,#1d4655);--card:light-dark(#ffffff,#0b2f3d);--hot:#ff2e7e;--ok:light-dark(#06222e,#dff1f7)}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 Inter,system-ui,sans-serif;overflow-x:clip}
.band{padding:clamp(28px,4vw,56px) max(5vw,16px);max-width:1240px;margin:0 auto}
h1,h2{font-family:"Space Grotesk",system-ui,sans-serif;font-weight:700;line-height:1.05;text-wrap:balance;margin:0 0 .4em}
h1{font-size:clamp(30px,4.4vw,48px)}h2{font-size:24px;margin-top:1.2em}
.lede{max-width:68ch;color:var(--soft);margin:0 0 1.4em}
.figs{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:20px}
.figs div{background:var(--card);border-radius:10px;padding:14px 16px}
.figs b{display:block;font:700 clamp(26px,3.4vw,36px)/1.1 "Space Grotesk",sans-serif}
.figs span{font-size:14px;color:var(--soft)}
.fig{position:relative;min-height:380px;background:var(--card);border-radius:10px}
.fig>svg{position:absolute;inset:0;width:100%;height:100%}
.scroll{overflow-x:auto;background:var(--card);border-radius:10px}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{padding:7px 9px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{font-weight:600;color:var(--soft);white-space:nowrap}
td.n,th.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
td.f1{font-weight:600}td.full{font-weight:600}
tr.drop td,tr.noaccess td{color:var(--soft)}
.findings{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:12px}
.findings div{background:var(--card);border-radius:10px;padding:14px 16px;font-size:15px}
.findings .decision{grid-column:1/-1;background:var(--ink);color:var(--bg)}
.findings h3{font:700 17px/1.25 "Space Grotesk",sans-serif;margin:0 0 6px}
.bad{color:var(--hot);font-weight:600}.fa{color:var(--hot);margin-left:4px;font-size:12px}
small{font-size:13px}
details{background:var(--card);border-radius:8px;padding:8px 14px;margin:6px 0}
summary{cursor:pointer;font-weight:600;min-height:28px}
details ul{margin:6px 0 4px;padding-left:18px;font-size:14px}
q{quotes:"\\201C" "\\201D";font-family:ui-monospace,Menlo,monospace;font-size:13px}
.note{font-size:14px;color:var(--soft);max-width:75ch}
.text{background:var(--card);border-radius:10px;padding:16px clamp(14px,2.5vw,24px);margin:12px 0}
.text h3{font:700 19px/1.25 "Space Grotesk",sans-serif;margin:0 0 6px}.text h3 small{font:400 14px Inter,sans-serif;color:var(--soft)}
.subj{margin:0 0 8px;font-size:15px}
.body{white-space:pre-wrap;font-size:15px;line-height:1.7;max-width:80ch}
mark{background:light-dark(#ffd3e4,#5a1534);color:inherit;border-radius:3px;padding:0 2px;text-decoration:line-through;text-decoration-color:var(--hot)}
ins{text-decoration:none;color:light-dark(#00795a,#7fe3bf);font-weight:600;margin-left:3px}
sup{color:var(--hot);font-size:11px;margin-left:1px}
.keys{font-size:14px;margin:10px 0 0;padding-left:22px}.keys li{margin:2px 0}.keys small{color:var(--soft)}
.legend{font-size:13px;color:var(--soft);margin:8px 2px 0}
#chartkey{columns:2;column-gap:16px;padding-left:22px}#chartkey small{display:block}
</style></head><body>
<section class="band">
<h1>${esc(headline)}</h1>
<p class="lede">Round 0 screening, ${esc(date)}: every ${esc(providerList)} model once on each of ${texts.length} test emails, current prompt (P0), each model at its lowest thinking level, 120 s limit. ${totalReq} requests through the add-on's own request code.</p>
<div class="figs">
<div><b>${kept.length} of ${tested.length}</b><span>tested models pass screening${noAccess.length ? `; ${noAccess.length} more not reachable with this key` : ""}</span></div>
<div><b>${f2(best.s.f1)}</b><span>best F1 (${esc(best.name)})</span></div>
<div><b>${allFails.length - noAccess.length * texts.length}</b><span>failed or timed-out requests among tested models</span></div>
<div><b>${sec(median(records.filter((r) => r.ok).map((r) => r.seconds)))} s</b><span>median time per answered request</span></div>
</div>
<div class="fig"><svg id="chart" role="img" aria-label="F1 against median seconds per model"></svg></div>
<ol id="chartkey" class="legend" hidden></ol>
<p class="legend">Each dot is one model; on a phone the numbers match the list above. Up is more accurate (F1), left is faster (median seconds, log scale). Pink dots are dropped. The dashed line is the 120 s limit.${multiProvider ? ` Filled dots: ${esc(providerLabel(providers[0]))}; hollow dots: ${esc(providers.slice(1).map(providerLabel).join(", "))}.` : ""}</p>
</section>
${notes ? `<section class="band"><h2>Findings</h2>${notes}</section>` : ""}
<section class="band">
<h2>Score sheet</h2>
<p class="note">Per text: errors found / errors in the text; <span class="bad">+n✗</span> marks false alarms. T3 has no errors, so any flag there is a false alarm and counts double in precision. Hover a cell for its time.</p>
<div class="scroll"><table>
<thead><tr>${multiProvider ? "<th>Provider</th>" : ""}<th>Model</th><th>Thinking</th><th class="n">Recall</th><th class="n">Precision</th><th class="n">F1</th>${texts.map((t) => `<th class="n">${esc(t.id)}</th>`).join("")}<th class="n">Median s</th><th class="n">Max s</th><th class="n">Failed</th><th>Screening</th></tr></thead>
<tbody>${tableRows}</tbody></table></div>
<h2>What each model got wrong</h2>
${tested.map(detailFor).join("\n")}
</section>
<section class="band">
<h2 id="texts">Test texts and answer keys</h2>
<p class="note">Each error is <mark>marked</mark>, numbered, and followed by the <ins>accepted fix</ins>; the list under each text gives every accepted fix and how many models found it.</p>
${textBlocks}
<h2>How it was scored</h2>
<p class="note">Each issue is placed in the text with the add-on's own matcher. <b>Found</b>: it overlaps an answer-key error and applying its fix gives the accepted text. <b>Wrong fix</b>: right place, other result. <b>False alarm</b>: no key error there. Recall = found / key errors; precision = found / (found + wrong fixes + false alarms, T3's counted twice); F1 combines both. A failed request counts every error in that text as missed.</p>
<p class="note">Caveats: one run per text, so single results can be luck; the answer keys were drafted by Claude; T5 has about 400 words, not the planned 600.${rescored ? ` Scores use the current answer keys: ${rescored} result${rescored > 1 ? "s were" : " was"} rescored after a key was corrected.` : ""}</p>
</section>
<script>
{
const P=${JSON.stringify(points)};
const s=document.getElementById("chart");
const draw=()=>{
  const W=s.clientWidth,H=s.clientHeight,narrow=W<520;
  const L=narrow?36:48,R=narrow?12:24,T=18,B=40;
  const xMax=Math.max(130,...P.map(p=>p.s)),xMin=Math.max(0.2,Math.min(...P.map(p=>p.s))*0.7);
  const lx=v=>L+(Math.log(Math.max(v,xMin))-Math.log(xMin))/(Math.log(xMax)-Math.log(xMin))*(W-L-R);
  const ly=v=>T+(1-v)*(H-T-B);
  let g="";
  for(const v of [0,0.25,0.5,0.75,1]){g+='<line x1="'+L+'" x2="'+(W-R)+'" y1="'+ly(v)+'" y2="'+ly(v)+'" stroke="var(--line)"/><text x="'+(L-6)+'" y="'+(ly(v)+4)+'" text-anchor="end" font-size="12" fill="var(--soft)">'+v.toFixed(2)+'</text>';}
  const ticks=narrow?[1,10,100]:[0.5,1,2,5,10,20,50,100];
  for(const v of ticks){if(v<xMin||v>xMax)continue;g+='<text x="'+lx(v)+'" y="'+(H-B+18)+'" text-anchor="middle" font-size="12" fill="var(--soft)">'+v+' s</text>';}
  g+='<line x1="'+lx(120)+'" x2="'+lx(120)+'" y1="'+T+'" y2="'+(H-B)+'" stroke="var(--hot)" stroke-dasharray="4 4"/>';
  const lim=narrow?"120 s":"120 s limit",lw=lim.length*6.7;
  g+='<text x="'+(lx(120)-4)+'" y="'+(H-B-6)+'" text-anchor="end" font-size="12" fill="var(--hot)">'+lim+'</text>';
  g+='<text x="'+L+'" y="'+(H-6)+'" font-size="12" fill="var(--soft)">median seconds per text →</text>';
  // Labels: try right, left, above, below, then nudged rows; skip spots that hit a dot or another label.
  const dots=P.map(p=>({x:lx(p.s),y:ly(p.f1)}));
  const boxes=dots.map(d=>({x0:d.x-7,x1:d.x+7,y0:d.y-7,y1:d.y+7}));
  boxes.push({x0:lx(120)-4-lw,x1:lx(120),y0:H-B-18,y1:H-B});
  const hit=(b)=>b.x0<L||b.x1>W-R||b.y0<T-4||b.y1>H-B+2||boxes.some(o=>b.x0<o.x1&&b.x1>o.x0&&b.y0<o.y1&&b.y1>o.y0);
  for(const [i,p] of P.entries()){
    const {x,y}=dots[i],c=p.keep?"var(--ink)":"var(--hot)";
    g+=p.hollow?'<circle cx="'+x+'" cy="'+y+'" r="5" fill="var(--card)" stroke="'+c+'" stroke-width="2.5"/>':'<circle cx="'+x+'" cy="'+y+'" r="6" fill="'+c+'" stroke="var(--card)" stroke-width="2"/>';
  }
  const order=[...P.keys()].sort((a,b)=>P[b].f1-P[a].f1||P[a].s-P[b].s);
  const rank=new Map(order.map((i,n)=>[i,n+1]));
  const key=document.getElementById("chartkey");
  key.hidden=!narrow;
  key.innerHTML=narrow?order.map(i=>'<li>'+P[i].m.replace(/[&<>]/g,"")+' <small>F1 '+P[i].f1.toFixed(2)+', '+P[i].s+' s</small></li>').join(""):"";
  for(const i of order){
    const p=P[i],{x,y}=dots[i],c=p.keep?"var(--ink)":"var(--hot)";
    const name=narrow?String(rank.get(i)):p.m;
    const w=name.length*6.7,h=13;
    const spots=[];
    for(const dy of [0,-14,14,-28,28]){
      spots.push({tx:x+10,ty:y+4+dy,a:"start",b:{x0:x+9,x1:x+10+w,y0:y-6+dy,y1:y+6+dy}});
      spots.push({tx:x-10,ty:y+4+dy,a:"end",b:{x0:x-10-w,x1:x-9,y0:y-6+dy,y1:y+6+dy}});
      if(dy===0){
        spots.push({tx:x,ty:y-11,a:"middle",b:{x0:x-w/2,x1:x+w/2,y0:y-21,y1:y-8}});
        spots.push({tx:x,ty:y+21,a:"middle",b:{x0:x-w/2,x1:x+w/2,y0:y+9,y1:y+23}});
      }
    }
    const own=boxes[i];boxes[i]={x0:0,x1:0,y0:-99,y1:-99};
    const spot=spots.find(sp=>!hit(sp.b))||spots[0];
    boxes[i]=own;boxes.push(spot.b);
    if(spot.ty!==y+4&&spot.a!=="middle")g+='<line x1="'+x+'" y1="'+y+'" x2="'+(spot.a==="start"?spot.b.x0:spot.b.x1)+'" y2="'+(spot.ty-4)+'" stroke="'+c+'" stroke-width="0.8" opacity="0.6"/>';
    g+='<text x="'+spot.tx+'" y="'+spot.ty+'" text-anchor="'+spot.a+'" font-size="12" fill="'+c+'">'+name.replace(/[&<>]/g,"")+'</text>';
  }
  s.innerHTML=g;
};
const ro=new ResizeObserver(draw);ro.observe(s);
}
</script>
</body></html>
`;

writeFileSync(outPath, html);
console.log(`wrote ${outPath.replace(root + "/", "")}`);
