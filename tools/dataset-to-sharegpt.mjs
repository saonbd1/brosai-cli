#!/usr/bin/env node
// Convert dataset-export.mjs JSONL trajectories into training formats.
//
// Input : {"messages":[{role,content,tool_calls?,name?}], "meta":{...}} per line
// Output: ShareGPT-style JSONL — {"conversations":[{"from":"human|gpt|tool","value":...}]}
//         tool calls become gpt messages with embedded <tool_call> JSON and
//         tool results become "tool" turns, matching common chat templates.
//
// Run: node tools/dataset-to-sharegpt.mjs [--in FILE] [--out FILE] [--system PROMPT_FILE]

import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const IN = opt("--in", null);
const OUT = opt("--out", "dataset.sharegpt.jsonl");
const SYSTEM_FILE = opt("--system", null);

if (!IN) { console.error("usage: dataset-to-sharegpt.mjs --in <export.jsonl> [--out file] [--system prompt.md]"); process.exit(2); }

const systemText = SYSTEM_FILE ? readFileSync(SYSTEM_FILE, "utf8") : "";

const ROLE = { user: "human", assistant: "gpt", tool: "tool", system: "system" };

function toSharegpt(t) {
  const conv = [];
  if (systemText) conv.push({ from: "system", value: systemText });
  for (const m of t.messages ?? []) {
    if (m.role === "assistant" && m.tool_calls?.length) {
      const calls = m.tool_calls.map((c) => ({ name: c.function?.name, arguments: safeJson(c.function?.arguments) }));
      conv.push({ from: "gpt", value: (m.content ? m.content + "\n" : "") + "<tool_call>\n" + JSON.stringify(calls) + "\n</tool_call>" });
    } else {
      const v = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
      if (!v.trim()) continue;
      conv.push({ from: ROLE[m.role] ?? m.role, value: m.name ? `[${m.name}]\n${v}` : v });
    }
  }
  return conv.length >= 2 ? { conversations: conv, meta: t.meta } : null;
}

function safeJson(s) { try { return JSON.parse(s); } catch { return s; } }

const lines = readFileSync(IN, "utf8").split("\n").filter(Boolean);
const out = [];
let skipped = 0;
for (const line of lines) {
  try {
    const conv = toSharegpt(JSON.parse(line));
    if (conv) out.push(JSON.stringify(conv)); else skipped++;
  } catch { skipped++; }
}
writeFileSync(OUT, out.join("\n") + (out.length ? "\n" : ""), "utf8");
console.log(`wrote ${out.length} conversations -> ${OUT}${skipped ? ` (${skipped} skipped)` : ""}`);
