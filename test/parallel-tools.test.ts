// Verifies parallel tool execution: overlap, the 5-call cap, and result order.
// Run: bun test/parallel-tools.test.ts
import { createServer } from "node:http";
import { runAgent } from "../src/agent.ts";
import type { ToolDef } from "../src/tools/index.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- instrumented fake tools ----
// PARALLEL_SAFE names (one def each — duplicate names would collapse in lookup)
const SAFE = ["read_file", "glob", "grep", "list_dir", "web_fetch", "load_skill", "web_search"];
let active = 0, maxActive = 0;
const finishes: string[] = [];
const toolEvents: { type: "start" | "end"; name: string; callId?: string }[] = [];
const makeTool = (name: string): ToolDef => ({
  name,
  description: "fake",
  parameters: { type: "object", properties: {} },
  async execute(_args: any) {
    active++; maxActive = Math.max(maxActive, active);
    await sleep(80);
    finishes.push(name);
    active--;
    return { ok: true, output: `res-${name}` };
  },
});

const defs: ToolDef[] = [
  ...SAFE.map(makeTool),   // 7 parallel-safe calls -> batches of 5 + 2
  makeTool("edit_file"),   // state-changing -> breaks the batch, runs alone
];

// ---- mock OpenAI-compatible provider ----
let requestCount = 0;
const sse = (chunks: string[]) => chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n";
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    requestCount++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requestCount === 1) {
      // One turn emits 9 calls, including two read_file calls with distinct IDs.
      const calls = defs.map((d, i) => ({
        index: i,
        id: `call_${i}`,
        type: "function",
        function: { name: d.name, arguments: "{}" },
      }));
      calls.splice(SAFE.length, 0, {
        index: SAFE.length,
        id: "call_duplicate",
        type: "function",
        function: { name: "read_file", arguments: '{"path":"other"}' },
      });
      const tcs = calls.map((tc, i) => ({ ...tc, index: i }));
      res.end(sse([
        JSON.stringify({ choices: [{ delta: { tool_calls: tcs }, finish_reason: "tool_calls" }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      ]));
    } else {
      res.end(sse([
        JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 3 } }),
      ]));
    }
  });
});
await new Promise<void>((r) => server.listen(0, () => r()));
const port = (server.address() as any).port;

const provider: any = {
  apiKey: "test",
  baseUrl: `http://localhost:${port}/v1`,
  model: "fake-model",
  def: { id: "custom", name: "mock", api: "openai-compat", apiKeyEnv: [], models: [] },
};

const result = await runAgent("go", {
  provider,
  cwd: process.cwd(),
  systemPrompt: "test",
  maxSteps: 5,
  toolDefs: defs,
  events: {
    onToolStart: (name, _args, callId) => toolEvents.push({ type: "start", name, callId }),
    onToolEnd: (name, _result, callId) => toolEvents.push({ type: "end", name, callId }),
  },
});
server.close();

// ---- assertions ----
const toolMsgs = result.messages.filter((m) => m.role === "tool");
const order = toolMsgs.map((m) => (m.content ?? "").replace("res-", ""));
const expected = [...SAFE, "read_file", "edit_file"];
const startIds = toolEvents.filter((e) => e.type === "start").map((e) => e.callId);
const endIds = toolEvents.filter((e) => e.type === "end").map((e) => e.callId);

const checks: [string, boolean][] = [
  ["overlap: tools ran concurrently (maxActive > 1)", maxActive > 1],
  ["limit: never more than 5 concurrent", maxActive <= 5],
  ["cap hit: exactly 5 ran at peak", maxActive === 5],
  ["order: tool results appended in call order", order.join(",") === expected.join(",")],
  ["stateful call ran after the parallel batches", finishes.at(-1) === "edit_file"],
  ["all 9 tool calls ran", finishes.length === 9],
  ["tool event correlation: every duplicate-name call has a matching ID", startIds.length === 9 && endIds.length === 9 && new Set(startIds).size === 9 && startIds.join(",") === endIds.join(",")],
];

let fail = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) fail++;
}
console.log(`\nmaxActive=${maxActive} finishes=${finishes.join(",")}`);
if (fail) process.exit(1);
console.log("All parallel-tool checks passed.");
