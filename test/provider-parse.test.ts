// Verifies the SSE parsers in src/providers/index.ts: tool-call accumulation,
// usage extraction, [DONE] handling, and the truncated-stream warning.
// Run: bun test/provider-parse.test.ts
import { createServer } from "node:http";
import { chatStream } from "../src/providers/index.ts";
import type { StreamEvent } from "../src/providers/index.ts";
import type { ResolvedProvider } from "../src/secrets.ts";

const sse = (chunks: unknown[]) =>
  chunks.map((c) => "data: " + (typeof c === "string" ? c : JSON.stringify(c)) + "\n\n").join("");

function mockProvider(port: number): ResolvedProvider {
  return {
    apiKey: "test",
    baseUrl: "http://localhost:" + port + "/v1",
    model: "fake-model",
    def: { id: "custom", name: "mock", api: "openai-compat", apiKeyEnv: [], models: [] },
  };
}

async function collect(provider: ResolvedProvider): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const ev of chatStream(provider, { messages: [{ role: "user", content: "hi" }], tools: [] })) {
    events.push(ev);
  }
  return events;
}

let checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => { checks.push([name, ok]); };

// ---- server 1: OpenAI-compat — text, split tool call, usage, [DONE] ----
const server1 = createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse([
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" } }] },
      // one tool call streamed across two deltas: name and args must concatenate
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{\"pa" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "th\":\"x\"}" } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } },
      "[DONE]",
    ]));
  });
});
await new Promise<void>((r) => server1.listen(0, () => r()));
{
  const evs = await collect(mockProvider((server1.address() as any).port));
  const texts = evs.filter((e: any) => e.type === "text").map((e: any) => e.delta).join("");
  const tcs = evs.filter((e: any) => e.type === "tool_call");
  const usage = evs.find((e: any) => e.type === "usage") as any;
  const done = evs.find((e: any) => e.type === "done") as any;
  check("sse: text deltas concatenate in order", texts === "Hello");
  check("sse: split tool call reassembled (name)", Boolean(tcs[0]) && (tcs[0] as any).name === "read");
  check("sse: split tool call reassembled (args)", Boolean(tcs[0]) && (tcs[0] as any).arguments === '{"path":"x"}');
  check("sse: usage extracted (10 in / 4 out)", Boolean(usage) && usage.input === 10 && usage.output === 4);
  check("sse: finish_reason surfaces as done event", Boolean(done) && done.finishReason === "tool_calls");
  check("sse: no truncation warning on clean [DONE]", !evs.some((e: any) => e.type === "warning"));
}
server1.close();

// ---- server 2: socket closes without [DONE] -> truncation warning ----
const server2 = createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse([{ choices: [{ delta: { content: "partial" } }] }])); // no [DONE], no finish_reason
  });
});
await new Promise<void>((r) => server2.listen(0, () => r()));
{
  const evs = await collect(mockProvider((server2.address() as any).port));
  check("sse: truncated stream yields warning", evs.some((e: any) => e.type === "warning"));
}
server2.close();

// ---- server 3: Anthropic — tool_use block + message_delta + message_start ----
const server3 = createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse([
      { type: "message_start", message: { usage: { input_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "grep" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"pattern\":\"a" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "b\"}" } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
    ]));
  });
});
await new Promise<void>((r) => server3.listen(0, () => r()));
{
  const p: ResolvedProvider = { ...mockProvider((server3.address() as any).port), def: { id: "anthropic", name: "mock", api: "anthropic", apiKeyEnv: [], models: [] } };
  const evs = await collect(p);
  const tcs = evs.filter((e: any) => e.type === "tool_call");
  // Anthropic streams usage split across events: input+cache at message_start,
  // output at message_delta — aggregate like chatOnce does.
  const us = evs.filter((e: any) => e.type === "usage") as any[];
  const usage = {
    input: us.reduce((a, e) => a + e.input, 0),
    output: us.reduce((a, e) => a + e.output, 0),
    cacheRead: us.reduce((a, e) => a + (e.cacheRead ?? 0), 0),
    cacheWrite: us.reduce((a, e) => a + (e.cacheWrite ?? 0), 0),
  };
  const done = evs.find((e: any) => e.type === "done") as any;
  check("anthropic: tool_use block parsed", tcs.length === 1 && (tcs[0] as any).name === "grep" && (tcs[0] as any).id === "toolu_1");
  check("anthropic: partial json deltas concatenated", (tcs[0] as any).arguments === '{"pattern":"ab"}');
  check("anthropic: cache read/write usage captured", Boolean(usage) && usage.input === 20 && usage.output === 7 && usage.cacheRead === 5 && usage.cacheWrite === 2);
  check("anthropic: stop_reason surfaces as done", Boolean(done) && done.finishReason === "tool_use");
}
server3.close();

// ---- server 4: retry on 5xx then success ----
let hits = 0;
const server4 = createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    hits++;
    if (hits === 1) { res.writeHead(503); res.end("overloaded"); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]));
  });
});
await new Promise<void>((r) => server4.listen(0, () => r()));
{
  const evs = await collect(mockProvider((server4.address() as any).port));
  const texts = evs.filter((e: any) => e.type === "text").map((e: any) => e.delta).join("");
  check("retry: 503 retried once, then success", hits === 2 && texts === "ok");
}
server4.close();

let fail = 0;
for (const [name, ok] of checks) {
  console.log((ok ? "ok  " : "FAIL") + " " + name);
  if (!ok) fail++;
}
console.log("\n" + checks.length + " checks, " + fail + " failed");
if (fail) process.exit(1);
console.log("All provider-parser checks passed.");
