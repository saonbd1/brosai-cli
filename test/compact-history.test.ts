// Verifies mid-turn compaction fixes:
//  1. A long FIRST turn compacts (cut may land on any non-tool boundary, not just "user")
//  2. result.messages contains every new message even though compaction splices `messages`
//  3. Every tool result still has its tool_call after compaction
// Run: bun test/compact-history.test.ts
import { createServer } from "node:http";
import { runAgent } from "../src/agent.ts";
import type { ToolDef } from "../src/tools/index.ts";

const OUT = "y".repeat(2000);
const defs: ToolDef[] = [{
  name: "read_file", description: "fake",
  parameters: { type: "object", properties: {} },
  async execute() { return { ok: true, output: OUT }; },
}];

const N_CALLS = 12;
let agentReqs = 0, sawSummary = false;
const pairErrors: string[] = [];

const sse = (chunks: string[]) => chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n";

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const parsed = JSON.parse(body);
    const msgs = parsed.messages ?? [];
    const sys = typeof msgs[0]?.content === "string" ? msgs[0].content : JSON.stringify(msgs[0]?.content ?? "");

    // Summarization call from compactHistory?
    if (sys.includes("compressing a coding-agent conversation")) {
      sawSummary = true;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse([
        JSON.stringify({ choices: [{ delta: { content: "SUMMARY: user asked to go" }, finish_reason: "stop" }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10 } }),
      ]));
      return;
    }

    // Agent request: verify every tool result has its tool_call upstream.
    const callIds = new Set<string>();
    for (const m of msgs) {
      if (m.role === "assistant" && Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) callIds.add(tc.id);
      if (m.role === "tool" && !callIds.has(m.tool_call_id)) pairErrors.push(`orphan tool result ${m.tool_call_id}`);
    }

    agentReqs++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (agentReqs === 1) {
      const tcs = Array.from({ length: N_CALLS }, (_, i) => ({
        index: i, id: `call_${i}`, type: "function",
        function: { name: "read_file", arguments: "{}" },
      }));
      res.end(sse([
        JSON.stringify({ choices: [{ delta: { tool_calls: tcs }, finish_reason: "tool_calls" }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } }),
      ]));
    } else {
      res.end(sse([
        JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 3 } }),
      ]));
    }
  });
});
await new Promise<void>((r) => server.listen(0, () => r()));
const port = (server.address() as any).port;

const provider: any = {
  apiKey: "t", baseUrl: `http://localhost:${port}/v1`, model: "fake",
  def: { id: "custom", name: "mock", api: "openai-compat", apiKeyEnv: [], models: [] },
};

// Tiny window: ~25k chars of tool output blows past the 0.8 budget mid-turn.
const result = await runAgent("go", {
  provider, cwd: process.cwd(), systemPrompt: "test", maxSteps: 10,
  toolDefs: defs, contextWindow: 3000,
});
server.close();

const toolMsgs = result.messages.filter((m) => m.role === "tool");
const asstWithCalls = result.messages.find((m) => m.role === "assistant" && m.tool_calls?.length);
const callIds = new Set(asstWithCalls?.tool_calls?.map((t: any) => t.id) ?? []);
const everyResultPaired = toolMsgs.every((m) => callIds.has(m.tool_call_id ?? ""));
const lastIsDone = result.messages.at(-1)?.role === "assistant" && (result.messages.at(-1)?.content ?? "").includes("done");

const checks: [string, boolean][] = [
  ["first turn compacts: summarization request was made", sawSummary],
  ["all new messages saved (14 = 1 assistant + 12 tools + 1 final)", result.messages.length === N_CALLS + 2],
  ["all 12 tool results present", toolMsgs.length === N_CALLS],
  ["every tool result still has its tool_call", everyResultPaired],
  ["no orphan tool results in requests sent to provider", pairErrors.length === 0],
  ["turn ends with assistant reply", lastIsDone],
];
if (pairErrors.length) console.log("pairErrors:", pairErrors.slice(0, 5));

let fail = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) fail++;
}
console.log(`\nagentReqs=${agentReqs} sawSummary=${sawSummary} messages=${result.messages.length}`);
if (fail) process.exit(1);
console.log("All compaction checks passed.");
