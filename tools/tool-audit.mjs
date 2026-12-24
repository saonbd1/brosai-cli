#!/usr/bin/env node
// Weekly tool/skill usage audit: scans ~/.brosai/logs/*.jsonl + toolstats.json
// and reports per-tool call counts, error rates, error categories, and slow
// tools. Run: node tools/tool-audit.mjs [--days N] [--json]
// Exit 0 always — this is a report, not a gate.

import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const args = process.argv.slice(2);
const daysIdx = args.indexOf("--days");
const DAYS = daysIdx >= 0 ? Number(args[daysIdx + 1]) || 7 : 7;
const JSON_OUT = args.includes("--json");
const since = Date.now() - DAYS * 86_400_000;

const brosDir = process.env.BROS_DIR || join(homedir(), ".brosai");
const logsDir = join(brosDir, "logs");

const tools = new Map(); // name -> {calls, errors, errorSamples[]}
const bump = (name, ok, output) => {
  const t = tools.get(name) ?? { calls: 0, errors: 0, samples: [] };
  t.calls++;
  if (!ok) { t.errors++; if (t.samples.length < 5) t.samples.push(String(output ?? "").slice(0, 140).replace(/\n/g, " | ")); }
  tools.set(name, t);
};

function* records(file) {
  let text;
  try { text = readFileSync(file, "utf8"); } catch { return; }
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { yield JSON.parse(line); } catch {}
  }
}

let files = 0;
if (existsSync(logsDir)) {
  for (const f of readdirSync(logsDir).filter((f) => f.endsWith(".jsonl"))) {
    const p = join(logsDir, f);
    try { if (statSync(p).mtimeMs < since) continue; } catch { continue; }
    files++;
    // pair tool_call with following tool_result by name (results carry name+ok)
    for (const rec of records(p)) {
      if (rec.type === "tool_result") bump(rec.name ?? "?", rec.ok !== false, rec.output);
    }
  }
}

function categorize(sample) {
  const s = sample.toLowerCase();
  if (/not found|enoent|no such/.test(s)) return "not-found";
  if (/denied|approval|reject/.test(s)) return "denied";
  if (/timed?\s*out|timeout/.test(s)) return "timeout";
  if (/eacces|permission/.test(s)) return "perm";
  if (/syntax|parse|unexpected|unrecognized|not recognized/.test(s)) return "syntax/cmd";
  if (/http \d|fetch failed|search failed/.test(s)) return "network";
  return "other";
}

const rows = [...tools.entries()]
  .map(([name, t]) => ({
    name, calls: t.calls, errors: t.errors,
    errRate: t.calls ? Math.round((t.errors / t.calls) * 100) : 0,
    cats: t.samples.reduce((m, s) => { const c = categorize(s); m[c] = (m[c] ?? 0) + 1; return m; }, {}),
    samples: t.samples,
  }))
  .sort((a, b) => b.calls - a.calls);

// toolstats.json: duration stats (all-time, separate file)
let durStats = [];
try {
  const ts = JSON.parse(readFileSync(join(brosDir, "toolstats.json"), "utf8"));
  durStats = Object.entries(ts).map(([name, s]) => ({
    name, count: s.count, errors: s.errors,
    avgMs: Math.round(s.totalMs / s.count), maxMs: s.maxMs,
    slow: s.count >= 3 && s.totalMs / s.count >= 1000,
  })).sort((a, b) => b.count * b.avgMs - a.count * a.avgMs);
} catch {}

const report = { days: DAYS, filesScanned: files, tools: rows, durations: durStats };
if (JSON_OUT) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }

console.log(`Tool audit — last ${DAYS} day(s), ${files} log file(s)\n`);
console.log("tool                 calls  errors  err%   top error categories");
for (const r of rows) {
  const cats = Object.entries(r.cats).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, n]) => `${c}:${n}`).join(" ");
  console.log(`${r.name.padEnd(20)} ${String(r.calls).padStart(5)} ${String(r.errors).padStart(7)} ${String(r.errRate).padStart(5)}%  ${cats}`);
}
const flagged = rows.filter((r) => r.errRate >= 30 && r.calls >= 5);
if (flagged.length) {
  console.log("\n⚠ high error rate (>=30%, >=5 calls):");
  for (const r of flagged) console.log(`  ${r.name}: ${r.errRate}% of ${r.calls} calls`);
}
if (durStats.length) {
  console.log("\nDuration stats (all-time, toolstats.json):");
  for (const d of durStats.slice(0, 10)) {
    const ms = d.avgMs >= 1000 ? (d.avgMs / 1000).toFixed(1) + "s" : d.avgMs + "ms";
    console.log(`  ${d.name.padEnd(20)} ${String(d.count).padStart(4)}×  avg ${ms}${d.slow ? "  SLOW" : ""}`);
  }
}
