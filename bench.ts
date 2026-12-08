/**
 * Provider/model bake-off bench. Run: bun bench.ts [candidate ...]
 * Candidates: cerebras-gptoss, cerebras-qwen, gateway-gemini, gateway-gpt5mini,
 * gateway-haiku, colibri (custom), colibri-4b (custom small model).
 * Each runs a chat probe + a real agent task; prints a comparison table.
 */
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatOnce, chatStream, type ChatMessage } from "./src/providers/index.ts";
import { runAgent } from "./src/agent.ts";
import { readConfig } from "./src/config.ts";
import { getProvider, type ResolvedProvider } from "./src/secrets.ts";

const cfg = readConfig();

function providerFor(id: string, model: string, baseUrl?: string): ResolvedProvider {
  const stored = cfg.providers[id]?.settings;
  const builtin = getProvider(id);
  const apiKey = stored?.apiKey?.trim() ?? process.env.BROSAI_API_KEY?.trim() ?? "local";
  const url = baseUrl ?? stored?.baseUrl ?? builtin?.baseUrl ?? "";
  return {
    def: { ...(builtin ?? { id, name: id, api: "openai-compat", apiKeyEnv: [], models: [] }), name: stored?.name ?? builtin?.name ?? id },
    apiKey, model, baseUrl: url,
  } as ResolvedProvider;
}

const GATEWAY_KEY = process.env.BENCH_GATEWAY_KEY?.trim();

const CANDIDATES: Record<string, () => ResolvedProvider | null> = {
  "cerebras/gpt-oss-120b": () => providerFor("cerebras", "gpt-oss-120b"),
  "cerebras/qwen-3.8-27b": () => providerFor("cerebras", "qwen-3.8-27b"),
  "gateway/gemini-2.5-flash": () => GATEWAY_KEY ? providerFor("vercel-gateway", "google/gemini-2.5-flash", "https://ai-gateway.vercel.sh/v1") && {...providerFor("vercel-gateway","google/gemini-2.5-flash"), apiKey: GATEWAY_KEY} : null,
  "gateway/gpt-5-mini": () => GATEWAY_KEY ? { ...providerFor("vercel-gateway", "openai/gpt-5-mini"), apiKey: GATEWAY_KEY } : null,
  "gateway/claude-haiku-4.5": () => GATEWAY_KEY ? { ...providerFor("vercel-gateway", "anthropic/claude-haiku-4.5"), apiKey: GATEWAY_KEY } : null,
  "colibri/30b": () => providerFor("custom", "qwen3-coder-30b-a3b-colibri", process.env.COLIBRI_URL ?? "http://localhost:8000/v1"),
  "colibri/4b": () => providerFor("custom", cfg.providers.custom?.settings?.model ?? "qwen3.6-colibri", process.env.COLIBRI_URL ?? "http://localhost:8000/v1"),
};

async function chatProbe(p: ResolvedProvider) {
  const t0 = Date.now();
  let ttft = 0, text = "";
  const messages: ChatMessage[] = [{ role: "user", content: "Reply with exactly the word: ok" }];
  for await (const ev of chatStream(p, { messages, tools: [], maxTokens: 20 })) {
    if (ev.type === "text") { if (!ttft) ttft = Date.now() - t0; text += ev.delta; }
    if (ev.type === "error") throw new Error(ev.message);
  }
  const total = Date.now() - t0;
  const outTok = Math.max(1, Math.round(text.length / 4));
  return { ttft, total, tokPerSec: outTok / Math.max(0.001, (total - ttft) / 1000) };
}

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "brosai-bench-"));
  writeFileSync(join(dir, "calc.js"), `function add(a,b){return a+b}\nfunction sub(a,b){return a+b} // BUG: should be a-b\nfunction mul(a,b){return a*b}\nmodule.exports={add,sub,mul};\n`);
  writeFileSync(join(dir, "calc.test.js"), `const {sub,mul}=require("./calc.js");\nconst assert=require("assert");\nassert.strictEqual(sub(5,3),2,"sub broken");\nassert.strictEqual(mul(3,4),12);\nconsole.log("all tests pass");\n`);
  writeFileSync(join(dir, "README.md"), "# calc\nTiny calculator module. Run tests with: node calc.test.js\n");
  return dir;
}

async function agentTask(p: ResolvedProvider) {
  const dir = makeWorkspace();
  const t0 = Date.now();
  try {
    const r = await runAgent(
      "In this directory there is calc.js with a bug in sub() and calc.test.js that verifies it. Fix the bug so the tests pass, then run `node calc.test.js` to confirm. Keep the reply to one short sentence.",
      { provider: p, cwd: dir, maxSteps: 12, contextWindow: 8192 },
    );
    const total = Date.now() - t0;
    const src = readFileSync(join(dir, "calc.js"), "utf8");
    const fixed = /sub\s*\([^)]*\)\s*\{[^}]*a\s*-\s*b/.test(src) || src.includes("return a-b") || src.includes("return a - b");
    return { total, steps: r.steps, inTok: r.usage.input, outTok: r.usage.output, cancelled: r.cancelled, fixed };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const only = process.argv.slice(2);
const names = only.length ? only : Object.keys(CANDIDATES);
const rows: any[] = [];

for (const name of names) {
  const make = CANDIDATES[name];
  if (!make) { console.log(`skip ${name} (unknown)`); continue; }
  const p = make();
  if (!p) { console.log(`skip ${name} (no key — set BENCH_GATEWAY_KEY)`); continue; }
  process.stdout.write(`${name.padEnd(24)} chat… `);
  try {
    const chat = await chatProbe(p);
    process.stdout.write(`ttft ${chat.ttft}ms  `);
    process.stdout.write(`agent… `);
    const agent = await agentTask(p);
    rows.push({ name, ...chat, agent });
    console.log(`DONE ${agent.total}ms ${agent.steps} steps`);
  } catch (e) {
    console.log(`FAIL ${e instanceof Error ? e.message.slice(0, 120) : e}`);
    rows.push({ name, fail: String(e instanceof Error ? e.message : e).slice(0, 120) });
  }
}

console.log("\n=== RESULTS ===");
for (const r of rows) {
  if (r.fail) { console.log(`${r.name.padEnd(24)} FAIL  ${r.fail}`); continue; }
  console.log(
    `${r.name.padEnd(24)} ttft=${String(r.ttft).padStart(5)}ms  gen=${r.tokPerSec.toFixed(0).padStart(4)}tok/s  ` +
    `agent=${String(r.agent.total).padStart(6)}ms  steps=${r.agent.steps}  tok=${r.agent.inTok}+${r.agent.outTok}  fixed=${r.agent.fixed}`,
  );
}
