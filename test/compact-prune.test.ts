// Verifies batch pruning: below ~60% of the context window history stays
// byte-identical (cache-friendly); above it, old tool outputs are stubbed in
// one pass while the last 15 messages keep full output.
// Run: bun test/compact-prune.test.ts
import { createServer } from "node:http";
import { runAgent } from "../src/agent.ts";
import type { ToolDef } from "../src/tools/index.ts";

const BIG = "x".repeat(3000); // > TOOL_PRUNE_MIN_CHARS (800)

const defs: ToolDef[] = [{
  name: "read_file",
  description: "fake",
  parameters: { type: "object", properties: {} },
  async execute() { return { ok: true, output: BIG }; },
}];

let requestCount = 0;
const sse = (chunks: string[]) => chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n";
const N_CALLS = 20; // enough messages that the 15-message keep-tail leaves prunable ones

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    requestCount++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requestCount % 2 === 1) {
      const tcs = Array.from({ length: N_CALLS }, (_, i) => ({
        index: i, id: `call_${requestCount}_${i}`, type: "function",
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

async function run(window: number) {
  requestCount = 0;
  return runAgent("go", { provider, cwd: process.cwd(), systemPrompt: "test", maxSteps: 5, toolDefs: defs, contextWindow: window });
}

const stubs = (msgs: any[]) => msgs.filter((m) => m.role === "tool" && typeof m.content === "string" && m.content.includes("output omitted"));
const toolMsgs = (msgs: any[]) => msgs.filter((m) => m.role === "tool");

// A) huge window -> far below 60% -> nothing may be pruned
const a = await run(1_000_000);
const aStubs = stubs(a.messages);

// B) window tuned so ~14k est. tokens sit between 60% (12k) and 80% (16k):
//    pruning fires, compaction does not.
const b = await run(20_000);
const bTool = toolMsgs(b.messages);
const bStubs = stubs(b.messages);
const lastToolIntact = bTool.at(-1)?.content?.length === BIG.length && !bTool.at(-1)?.content?.includes("omitted");

server.close();

const checks: [string, boolean][] = [
  ["below threshold: zero pruned outputs (prefix stays identical)", aStubs.length === 0],
  ["below threshold: all tool outputs kept full size", toolMsgs(a.messages).every((m) => m.content?.length === BIG.length)],
  ["above threshold: old outputs were pruned", bStubs.length > 0],
  ["above threshold: pruning is batched (all N-15 eligible stubbed in one pass)", bStubs.length === N_CALLS - 15],
  ["above threshold: last-15 tail keeps full outputs", lastToolIntact === true],
];

let fail = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) fail++;
}
console.log(`\nA: stubs=${aStubs.length}/${toolMsgs(a.messages).length}  B: stubs=${bStubs.length}/${bTool.length}`);
if (fail) process.exit(1);
console.log("All batch-pruning checks passed.");
