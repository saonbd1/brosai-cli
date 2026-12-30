// Verifies this batch's infra changes:
//  6. MCP servers connect in parallel (startup ~= slowest, one failure doesn't block)
//     and sync() only touches added/removed servers, keeping tool order stable.
//  7. fastModel is used for compaction summaries, falling back to the main model on failure.
//  9. web_fetch caches for 5 minutes; workspace file list caches until invalidated.
// Run: bun test/infra.test.ts
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!ok) failures++;
};

/* ---------------- 6. MCP parallel connect + incremental sync ---------------- */

const tmp = mkdtempSync(join(tmpdir(), "brosai-test-"));
const fakeMcp = join(tmp, "fake-mcp.js");
const startLog = join(tmp, "starts.log");
writeFileSync(fakeMcp, `
import { appendFileSync } from "node:fs";
const delay = Number(process.argv[2] || 0);
const tag = process.argv[3] || "";
const out = process.argv[4] || "";
if (tag && out) appendFileSync(out, tag + " " + Date.now() + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id == null) continue;
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    const later = (fn) => setTimeout(fn, delay);
    if (msg.method === "initialize") later(() => reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }));
    else if (msg.method === "tools/list") later(() => reply({ tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }] }));
    else reply({});
  }
});
`);

const cfgPath = join(tmp, "config.json");
const writeCfg = (servers: Record<string, unknown>) =>
  writeFileSync(cfgPath, JSON.stringify({ version: 1, providers: {}, mcpServers: servers }));

process.env.BROS_CONFIG_PATH = cfgPath;

const srv = (ms: number, tag: string) => ({ command: process.execPath, args: [fakeMcp, String(ms), tag, startLog] });
const BAD = { command: process.execPath, args: ["-e", "process.exit(1)"] };

const { connectMcpServers } = await import("../src/mcp.ts");

writeCfg({ alpha: srv(800, "alpha"), beta: srv(400, "beta"), gamma: BAD });
const warns: string[] = [];
const t0 = Date.now();
const mcp = await connectMcpServers((m) => warns.push(m));
const elapsed = Date.now() - t0;

// Parallel proof: both servers must have STARTED within a small window of each
// other — sequential connect would start beta ~800ms after alpha.
const starts = new Map<string, number>();
if (existsSync(startLog)) {
  for (const line of (await import("node:fs")).readFileSync(startLog, "utf8").trim().split("\n")) {
    const [tag, ts] = line.split(" ");
    starts.set(tag, Number(ts));
  }
}
const spread = starts.has("alpha") && starts.has("beta") ? Math.abs(starts.get("alpha")! - starts.get("beta")!) : Infinity;
check("parallel: servers started concurrently (start spread <500ms)", spread < 500, `spread=${spread}ms elapsed=${elapsed}ms`);
check("failure doesn't block: alpha+beta connected, gamma warned", mcp.servers.includes("alpha") && mcp.servers.includes("beta") && !mcp.servers.includes("gamma") && warns.some((w) => w.includes("gamma")));
check("MCP status exposes a safe startup failure summary", mcp.errors.gamma === "Process exited (code 1)" && !JSON.stringify(mcp.errors).includes("stderr"));
check("tool order stable = config order", mcp.toolDefs.map((d) => d.name).join(",") === "mcp__alpha__ping,mcp__beta__ping", mcp.toolDefs.map((d) => d.name).join(","));

// Incremental sync: drop beta, add delta — alpha must not reconnect.
const alphaStartsBefore = existsSync(startLog)
  ? (await import("node:fs")).readFileSync(startLog, "utf8").split("\n").filter((l) => l.startsWith("alpha ")).length
  : 0;
writeCfg({ alpha: srv(800, "alpha"), delta: srv(0, "delta") });
const syncRes = await mcp.sync();
check("sync: removed beta, added delta", syncRes.removed.includes("beta") && syncRes.added.includes("delta") && !syncRes.added.includes("alpha"), JSON.stringify(syncRes));
const alphaStartsAfter = (await import("node:fs")).readFileSync(startLog, "utf8").split("\n").filter((l) => l.startsWith("alpha ")).length;
check("sync: untouched server did not reconnect", alphaStartsAfter === alphaStartsBefore, `alpha starts ${alphaStartsBefore}->${alphaStartsAfter}`);
check("sync: tool order follows config (alpha before delta)", mcp.toolDefs.map((d) => d.name).join(",") === "mcp__alpha__ping,mcp__delta__ping", mcp.toolDefs.map((d) => d.name).join(","));
writeCfg({ alpha: srv(800, "alpha"), delta: srv(0, "delta"), failed: BAD });
const failedSync = await mcp.sync();
check("sync: failed connection exposes safe summary", failedSync.errors.failed === "Process exited (code 1)" && mcp.errors.failed === failedSync.errors.failed);
mcp.close();

/* ---------------- 7. fastModel for compaction + fallback ---------------- */

const modelsSeen: string[] = [];
const sse = (chunks: string[]) => chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n";
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const { model } = JSON.parse(body);
    modelsSeen.push(model);
    if (model.endsWith("-bad")) { res.writeHead(400).end("no"); return; } // non-retryable -> triggers fallback
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse([
      JSON.stringify({ choices: [{ delta: { content: "SUMMARY-TEXT" }, finish_reason: "stop" }] }),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    ]));
  });
});
await new Promise<void>((r) => llm.listen(0, () => r()));
const llmPort = (llm.address() as any).port;
const mkProv = (model: string): any => ({
  apiKey: "t", baseUrl: `http://localhost:${llmPort}/v1`, model,
  def: { id: "custom", name: "mock", api: "openai-compat", apiKeyEnv: [], models: [] },
});

const { compactHistory, estimateTokens } = await import("../src/compact.ts");
const history: { role: "user" | "assistant"; content: string }[] = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `msg ${i} `.repeat(20) }));

modelsSeen.length = 0;
const r1 = await compactHistory(mkProv("fast-ok"), history, 1_000_000, true, mkProv("main-ok"));
check("fastModel: summary request used fast model", modelsSeen[0] === "fast-ok", modelsSeen.join(","));
check("fastModel: history compacted", r1.action === "summarized" && r1.messages.length < history.length && JSON.stringify(r1.messages).includes("SUMMARY-TEXT"));

modelsSeen.length = 0;
const r2 = await compactHistory(mkProv("fast-bad"), history, 1_000_000, true, mkProv("main-ok"));
check("fallback: fast failure retried on main model", modelsSeen.includes("main-ok"), modelsSeen.join(","));
check("fallback: still compacted", r2.action === "summarized" && r2.messages.length < history.length);

// Both providers fail -> deterministic truncation fallback, not silent no-op.
const r3 = await compactHistory(mkProv("fail-a-bad"), history, 500, true, mkProv("fail-b-bad"));
check("failure: falls back to truncation", r3.action === "truncated", `action=${r3.action}`);
check("failure: truncated history fits budget", estimateTokens(r3.messages) <= 400, `est=${estimateTokens(r3.messages)}`);
check("failure: truncation note present", JSON.stringify(r3.messages[0]).includes("truncated"));
llm.close();

/* ---------------- 9a. web_fetch cache ---------------- */

let fetchHits = 0;
const web = createServer((req, res) => {
  fetchHits++;
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("hello world page");
});
await new Promise<void>((r) => web.listen(0, () => r()));
const webPort = (web.address() as any).port;
const { TOOLS } = await import("../src/tools/index.ts");
const webFetch = TOOLS.find((t) => t.name === "web_fetch")!;
const wsDir = mkdtempSync(join(tmpdir(), "brosai-ws-"));
const tctx: any = { cwd: wsDir };

// The SSRF guard blocks loopback by default, so the test server is reached
// through the explicit test-only escape hatch (needs both the env flag and an
// exact-origin allowlist entry). See netguard.ts.
process.env.BROS_NETGUARD_ALLOW_LOCAL = "1";
const allowLocalOrigins = [`http://localhost:${webPort}`];

fetchHits = 0;
await webFetch.execute({ url: `http://localhost:${webPort}/a`, max_chars: 100 }, { ...tctx, _netAllowLocal: allowLocalOrigins });
await webFetch.execute({ url: `http://localhost:${webPort}/a`, max_chars: 50 }, { ...tctx, _netAllowLocal: allowLocalOrigins }); // different clip, same URL
check("web_fetch: second call served from cache", fetchHits === 1, `hits=${fetchHits}`);
await webFetch.execute({ url: `http://localhost:${webPort}/b` }, { ...tctx, _netAllowLocal: allowLocalOrigins });
check("web_fetch: different URL refetches", fetchHits === 2, `hits=${fetchHits}`);
web.close();
delete process.env.BROS_NETGUARD_ALLOW_LOCAL;

/* ---------------- 9b. workspace file-list cache ---------------- */

const { listWorkspaceFiles, invalidateFileListCache } = await import("../src/tools/fast.ts");
const flDir = mkdtempSync(join(tmpdir(), "brosai-fl-"));
writeFileSync(join(flDir, "a.txt"), "a");
const l1 = await listWorkspaceFiles(flDir, flDir);
writeFileSync(join(flDir, "b.txt"), "b");
const l2 = await listWorkspaceFiles(flDir, flDir);
check("file list: cached (b.txt not yet visible)", l1.includes("a.txt") && !l2.includes("b.txt"));
invalidateFileListCache();
const l3 = await listWorkspaceFiles(flDir, flDir);
check("file list: invalidate picks up b.txt", l3.includes("b.txt"));

/* ---------------- run log ---------------- */

// One agent turn through runRuntimeTurn should produce a JSONL log with the
// prompt, tool calls/results, usage, and reply.
const { runRuntimeTurn } = await import("../src/runtime.ts");
const { readFileSync: rf, readdirSync: rd } = await import("node:fs");
const { join: j2 } = await import("node:path");
const { homedir: hd } = await import("node:os");

let agentHits = 0;
const logSrv = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    agentHits++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (agentHits === 1) {
      res.end(sse([
        JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"x"}' } }] }, finish_reason: "tool_calls" }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      ]));
    } else {
      res.end(sse([
        JSON.stringify({ choices: [{ delta: { content: "all done" }, finish_reason: "stop" }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      ]));
    }
  });
});
await new Promise<void>((r) => logSrv.listen(0, () => r()));
const logPort = (logSrv.address() as any).port;
const logProv: any = {
  apiKey: "t", baseUrl: `http://localhost:${logPort}/v1`, model: "log-test",
  def: { id: "custom", name: "mock", api: "openai-compat", apiKeyEnv: [], models: [] },
};
const logDir = j2(process.env.BROS_DIR ?? j2(hd(), ".brosai"), "logs");
const { existsSync: ex2 } = await import("node:fs");
const before = new Set(ex2(logDir) ? rd(logDir).filter((f) => f.endsWith(".jsonl")) : []);
const sess: any = {
  provider: logProv, cwd: wsDir, mode: "act", history: [],
  usage: { input: 0, output: 0 }, costUsd: null, steps: 0,
  approveState: { all: false, approved: new Set() }, todos: [],
};
await runRuntimeTurn(sess, "log me", { approve: () => true, maxSteps: 5, noCheckpoint: true });
logSrv.close();
// Incremental persistence appends via onNewMessage — the final history must
// contain each message exactly once (no double-append of result.messages).
check("turn history: single user prompt, no duplicated messages",
  sess.history.filter((m: any) => m.role === "user").length === 1 &&
  new Set(sess.history.map((m: any) => JSON.stringify(m))).size === sess.history.length,
  JSON.stringify(sess.history.map((m: any) => m.role)));
const newLogs = rd(logDir).filter((f) => f.endsWith(".jsonl") && !before.has(f));
check("run log: a new .jsonl was written", newLogs.length === 1, newLogs.join(","));
if (newLogs.length) {
  const lines = rf(j2(logDir, newLogs[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const types = lines.map((l) => l.type);
  check("run log: has run/tool_call/tool_result/usage/reply records",
    ["run", "tool_call", "tool_result", "usage", "reply"].every((t) => types.includes(t)), types.join(","));
  const tc = lines.find((l) => l.type === "tool_call");
  check("run log: tool_call has name+args", tc?.name === "read_file" && tc?.args?.includes("x"));
  const tr = lines.find((l) => l.type === "tool_result");
  check("run log: tool_result has ok flag", typeof tr?.ok === "boolean");
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll infra checks passed.");
process.exit(failures ? 1 : 0);
