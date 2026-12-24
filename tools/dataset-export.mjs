#!/usr/bin/env node
// Export agent run logs (~/.brosai/logs/*.jsonl) as fine-tuning trajectories.
// Each "run" event starts a trajectory; assistant_text/tool_call/tool_result
// events are replayed into chat-style messages, and "reply" closes it.
//
// Run: node tools/dataset-export.mjs [--days N] [--dir PATH] [--out FILE]
//      [--min-steps N] [--max-err-rate 0.5] [--include-bad] [--max-chars N] [--stats]
// Default output: JSONL, one {"messages":[...], meta} per line — feed to
// axolotl / LLaMA-Factory / unsloth after converting to their chat template.

import { readdirSync, readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const DAYS = Number(opt("--days", "0")) || 0;               // 0 = all
const DIR = opt("--dir", null);
const OUT = opt("--out", null);
const MIN_STEPS = Number(opt("--min-steps", "1"));
const MAX_ERR = Number(opt("--max-err-rate", "0.5"));
const MAX_CHARS = Number(opt("--max-chars", "12000"));
const INCLUDE_BAD = args.includes("--include-bad");
const STATS = args.includes("--stats");
const since = DAYS > 0 ? Date.now() - DAYS * 86_400_000 : 0;

const brosDir = process.env.BROS_DIR || join(homedir(), ".brosai");
const logsDir = DIR || join(brosDir, "logs");

function* records(file) {
  let text;
  try { text = readFileSync(file, "utf8"); } catch { return; }
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { yield JSON.parse(line); } catch {}
  }
}

const clip = (s, n) => (s.length > n ? s.slice(0, n) + "\n…[truncated]" : s);

/** Reconstruct one run segment into chat messages. Returns null when unusable. */
function buildTrajectory(events) {
  const run = events.find((e) => e.type === "run");
  if (!run?.prompt) return null;
  const messages = [{ role: "user", content: run.prompt }];
  let pending = { content: "", calls: [], results: [] };
  let sawError = false, cancelled = false, steps = 0;
  let replyText = "";

  // Emit one assistant step (text + its tool_calls) followed by the tool
  // results, once every call in the batch has a result.
  const emitStep = () => {
    if (!pending.calls.length) {
      if (pending.content.trim()) messages.push({ role: "assistant", content: pending.content });
      pending = { content: "", calls: [], results: [] };
      return;
    }
    messages.push({
      role: "assistant",
      content: pending.content || null,
      tool_calls: pending.calls.map((c, i) => ({ id: `call_${i}`, type: "function", function: { name: c.name, arguments: c.args } })),
    });
    for (let i = 0; i < pending.calls.length; i++) {
      const r = pending.results[i];
      messages.push({ role: "tool", name: pending.calls[i].name, content: clip(r ? r.output : "[no result — turn ended before this tool ran]", MAX_CHARS) });
    }
    pending = { content: "", calls: [], results: [] };
  };

  for (const e of events) {
    if (e.type === "assistant_text") pending.content += e.text ?? "";
    else if (e.type === "tool_call") { pending.calls.push({ name: e.name, args: typeof e.args === "string" ? e.args : JSON.stringify(e.args ?? {}) }); steps++; }
    else if (e.type === "tool_result") {
      pending.results.push({ name: e.name, ok: !!e.ok, output: String(e.output ?? "") });
      if (pending.results.length >= pending.calls.length) emitStep();
    }
    else if (e.type === "reply") { replyText = e.text ?? ""; }
    else if (e.type === "error") sawError = true;
    else if (e.type === "turn" && e.cancelled) cancelled = true;
  }
  // Close any unterminated step (cancelled mid-batch), then the final reply.
  emitStep();
  const last = messages[messages.length - 1];
  const replyIsLast = last?.role === "assistant" && (last.content ?? "").trim() === replyText.trim();
  if (replyText.trim() && !replyIsLast) messages.push({ role: "assistant", content: replyText });

  const toolResults = events.filter((e) => e.type === "tool_result");
  const errs = toolResults.filter((e) => !e.ok).length;
  const errRate = toolResults.length ? errs / toolResults.length : 0;
  return {
    trajectory: { messages, meta: { provider: run.provider, model: run.model, cwd: run.cwd, steps } },
    quality: { steps, cancelled, sawError, errRate, toolCalls: toolResults.length, replyLen: replyText.trim().length },
  };
}

const trajectories = [];
const skipped = { noPrompt: 0, bad: 0, short: 0 };
let files = 0;

if (existsSync(logsDir)) {
  for (const f of readdirSync(logsDir).filter((f) => f.endsWith(".jsonl"))) {
    const p = join(logsDir, f);
    try { if (since && statSync(p).mtimeMs < since) continue; } catch { continue; }
    files++;
    // Segment the file into run-scoped event lists.
    let seg = null;
    const segments = [];
    for (const e of records(p)) {
      if (e.type === "run") { if (seg) segments.push(seg); seg = []; }
      if (seg) seg.push(e);
    }
    if (seg) segments.push(seg);
    for (const s of segments) {
      const built = buildTrajectory(s);
      if (!built) { skipped.noPrompt++; continue; }
      const q = built.quality;
      if (!INCLUDE_BAD && (q.cancelled || q.sawError || !q.replyLen || q.steps < MIN_STEPS || q.errRate > MAX_ERR)) { skipped.bad++; continue; }
      trajectories.push(built.trajectory);
    }
  }
}

if (STATS || !OUT) {
  const totalMsgs = trajectories.reduce((n, t) => n + t.messages.length, 0);
  const totalTools = trajectories.reduce((n, t) => n + t.meta.steps, 0);
  console.log(`files scanned : ${files}`);
  console.log(`trajectories  : ${trajectories.length} kept, ${skipped.bad} filtered out, ${skipped.noPrompt} empty`);
  console.log(`messages      : ${totalMsgs} total, ~${totalTools} tool calls`);
  if (OUT) console.log(`output        : ${OUT}`);
}

if (OUT) {
  writeFileSync(OUT, trajectories.map((t) => JSON.stringify(t)).join("\n") + (trajectories.length ? "\n" : ""), "utf8");
  console.log(`wrote ${trajectories.length} trajectories -> ${OUT}`);
} else if (!STATS) {
  for (const t of trajectories) console.log(JSON.stringify(t));
}
