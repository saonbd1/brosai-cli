import http from "node:http";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, chmodSync, symlinkSync } from "node:fs";
import { execSync } from "node:child_process";
const SRC = process.env.SRC ?? new URL("../../../src", import.meta.url).pathname;
const ROOT = "/tmp/t/perf"; rmSync(ROOT, { recursive: true, force: true });
const W = (p: string, c: string) => { mkdirSync(ROOT + "/" + p.split("/").slice(0, -1).join("/"), { recursive: true }); writeFileSync(ROOT + "/" + p, c); };
let fail = 0; const ok = (n: string, c: boolean, x = "") => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : "  >> " + x)); if (!c) fail++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
process.env.BROS_DIR = ROOT + "/bros";
const { TOOLS, runTool } = await import(`${SRC}/tools/index.ts`);
const { runAgent } = await import(`${SRC}/agent.ts`);

/* ---------- git workspace ---------- */
W("repo/.gitignore", "node_modules/\n*.log\n");
W("repo/src/a.ts", "const Alpha = 1;\nfoo(Alpha)\nbar()\nbaz()\nqux()\nfoo(2)\n");
W("repo/src/b.js", "no match here\n");
W("repo/src/crlf.ts", "line1\r\nline2\r\nline3\r\n");
W("repo/src/noeol.ts", "first\nlast-without-newline");
W("repo/src/empty.ts", "");
W("repo/.github/ci.yml", "name: ci\n");
W("repo/node_modules/x/index.js", "foo(1)\n");
W("repo/debug.log", "foo(1)\n");
W("repo/src/img.bin", "\x00\x01\x02foo(3)\x00");
execSync("git init -q", { cwd: ROOT + "/repo" });
const ctx: any = { cwd: ROOT + "/repo", toolDefs: TOOLS };
const call = (n: string, a: object, c = ctx) => runTool(n, JSON.stringify(a), c);

let r = await call("glob", { pattern: "**/*.ts" });
ok("glob **/*.ts", r.output.split("\n").sort().join() === "src/a.ts,src/crlf.ts,src/empty.ts,src/noeol.ts");
r = await call("glob", { pattern: "*.ts" }); ok("glob '*.ts' matches basenames at any depth", r.output.includes("src/a.ts"), r.output);
r = await call("glob", { pattern: "**/*.yml" }); ok("glob finds dotfolders (.github)", r.output === ".github/ci.yml", r.output);
r = await call("glob", { pattern: "**/*.js" }); ok("glob respects .gitignore (no node_modules)", !r.output.includes("node_modules") && r.output.includes("src/b.js"), r.output);
r = await call("glob", { pattern: "**/*.log" }); ok("glob respects *.log ignore", r.output.startsWith("No matches"), r.output);

r = await call("grep", { pattern: "foo\\(" });
ok("grep finds matches, skips ignored+binary", r.output.includes("src/a.ts:2:foo(Alpha)") && !r.output.includes("node_modules") && !r.output.includes("debug.log") && !r.output.includes("img.bin"), r.output);
r = await call("grep", { pattern: "alpha", ignore_case: true }); ok("grep ignore_case", r.output.includes("src/a.ts:1:"), r.output);
r = await call("grep", { pattern: "alpha" }); ok("grep case-sensitive by default", r.output === "No matches", r.output);
r = await call("grep", { pattern: "foo\\(", files_only: true }); ok("grep files_only", r.output === "src/a.ts", r.output);
r = await call("grep", { pattern: "bar", context: 1 });
ok("grep context lines", r.output.split("\n").join("|") === "src/a.ts-2-foo(Alpha)|src/a.ts:3:bar()|src/a.ts-4-baz()", r.output);
r = await call("grep", { pattern: "^qux" }); ok("grep ^ anchors per line", r.output.includes("src/a.ts:5:qux()"), r.output);
r = await call("grep", { pattern: "foo(?=\\(2)" }); ok("grep lookahead works (JS engine fallback)", r.output.includes("src/a.ts:6:"), r.output);
r = await call("grep", { pattern: "foo\\(", glob: "*.js" }); ok("grep glob filter", r.output === "No matches", r.output);
r = await call("grep", { pattern: "foo\\(", path: "src" }); ok("grep path scope", r.output.includes("src/a.ts:2:"), r.output);
r = await call("grep", { pattern: "([" }); ok("grep bad regex reported", !r.ok && /Bad regex/.test(r.output), r.output);
r = await call("grep", { pattern: "x", path: "../.." }); ok("grep path escape blocked", !r.ok, r.output);

/* ---------- non-git fallback walk ---------- */
W("plain/code/a.py", "needle = 1\n"); W("plain/node_modules/z/b.py", "needle = 2\n"); W("plain/.hidden/c.py", "needle = 3\n");
const pctx: any = { cwd: ROOT + "/plain", toolDefs: TOOLS };
r = await call("grep", { pattern: "needle" }, pctx);
ok("non-git: walk finds code + hidden, skips node_modules", r.output.includes("code/a.py:1:") && r.output.includes(".hidden/c.py:1:") && !r.output.includes("node_modules"), r.output);

/* ---------- read_file ---------- */
const lines = Array.from({ length: 5000 }, (_, i) => `row ${i + 1}`).join("\n") + "\n"; W("repo/big.txt", lines);
r = await call("read_file", { path: "big.txt" });
ok("read_file default caps + continuation hint", /continue with offset=\d+/.test(r.output) && r.output.startsWith("1\trow 1\n"), r.output.slice(-80));
r = await call("read_file", { path: "big.txt", offset: 4998, limit: 5 });
ok("read_file range at end, no hint", r.output === "4998\trow 4998\n4999\trow 4999\n5000\trow 5000", JSON.stringify(r.output));
r = await call("read_file", { path: "src/noeol.ts" }); ok("read_file last line w/o newline", r.output === "1\tfirst\n2\tlast-without-newline", JSON.stringify(r.output));
r = await call("read_file", { path: "src/empty.ts" }); ok("read_file empty", r.output === "(empty file)", r.output);
r = await call("read_file", { path: "src/img.bin" }); ok("read_file binary rejected", !r.ok && /binary/.test(r.output), r.output);
r = await call("read_file", { path: "big.txt", offset: 99999 }); ok("read_file offset past EOF", /no lines in range/.test(r.output), r.output);
W("repo/utf8.txt", "é".repeat(70000) + "\nnext\n"); // multibyte across 64KB chunk boundaries, one huge line
r = await call("read_file", { path: "utf8.txt" }); ok("read_file multibyte + long line truncated", r.output.includes("[line truncated]") && !r.output.includes("\uFFFD") && r.output.includes("2\tnext"), r.output.slice(0, 40));

/* ---------- edit_file ---------- */
r = await call("edit_file", { path: "src/crlf.ts", old_string: "line1\nline2", new_string: "A\nB" });
ok("edit_file matches LF input against CRLF file and keeps CRLF", r.ok && readFileSync(ROOT + "/repo/src/crlf.ts", "utf8") === "A\r\nB\r\nline3\r\n", JSON.stringify(readFileSync(ROOT + "/repo/src/crlf.ts", "utf8")));
r = await call("edit_file", { path: "src/a.ts", old_string: "foo(", new_string: "x" }); ok("edit_file ambiguous reports count", !r.ok && /2 times/.test(r.output), r.output);
r = await call("edit_file", { path: "src/a.ts", old_string: "qux()", new_string: "$&-$1-$'" });
ok("edit_file literal $ replacement", r.ok && readFileSync(ROOT + "/repo/src/a.ts", "utf8").includes("$&-$1-$'"));

/* ---------- run_command ---------- */
let t0 = Date.now(); r = await call("run_command", { command: "cat; echo done" });
ok("stdin closed (cat returns immediately)", Date.now() - t0 < 3000 && r.output.includes("done") && r.ok, r.output);
t0 = Date.now(); r = await call("run_command", { command: "sleep 40 & echo started" });
ok("background child doesn't hang the tool", Date.now() - t0 < 5000 && r.output.includes("started"), `${Date.now() - t0}ms`);
r = await call("run_command", { command: "yes abcdefghij | head -c 20000000" });
ok("20MB output stays bounded with head+tail", r.output.length < 32000 && /omitted/.test(r.output) && r.ok, `${r.output.length}`);
r = await call("run_command", { command: "echo err >&2; exit 3" }); ok("exit code + stderr", !r.ok && r.output.includes("[stderr]") && r.output.includes("[exit 3]"), r.output);
r = await call("run_command", { command: "echo $PATH" }); ok("PATH available", r.output.split("\n")[1].includes("/usr/bin"));
r = await call("run_command", { command: "echo $$ > pid.txt; sleep 300 & echo $! > child.txt; wait", timeout_ms: 1200 });
await sleep(300);
const alive = (f: string) => {
  const pid = Number(readFileSync(ROOT + "/repo/" + f, "utf8"));
  try { process.kill(pid, 0); } catch { return false; }
  // A killed child nobody has reaped yet (zombie, common in containers without an init) is not alive.
  try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return true; }
};
ok("timeout reported", !r.ok && /timed out/.test(r.output), r.output);
ok("timeout kills the whole process tree", !alive("pid.txt") && !alive("child.txt"));
const ac = new AbortController(); setTimeout(() => ac.abort(), 600); t0 = Date.now();
r = await call("run_command", { command: "echo $! ; sleep 300 & echo $! > child2.txt; wait" }, { ...ctx, signal: ac.signal });
await sleep(300);
ok("Ctrl+C aborts a running command quickly and kills children", Date.now() - t0 < 4000 && /cancelled/.test(r.output) && !alive("child2.txt"), `${Date.now() - t0}ms ${r.output}`);

/* ---------- agent: parallel read-only tool calls ---------- */
let delay = 0;
const slow = http.createServer((q, res) => setTimeout(() => { res.writeHead(200, { "content-type": "text/plain" }); res.end("page " + q.url); }, 300)).listen(0);
const SP = (slow.address() as any).port;
const llm = http.createServer(async (q, res) => {
  const ch: Buffer[] = []; for await (const c of q) ch.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(ch).toString()); const last = body.messages.at(-1);
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (last.role === "tool") res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "all done" } }] }) + "\n\n");
  else {
    const mk = (i: number, name: string, args: object) => ({ index: i, id: "c" + i, function: { name, arguments: JSON.stringify(args) } });
    const calls = [0, 1, 2, 3].map((i) => mk(i, "web_fetch", { url: `http://127.0.0.1:${SP}/p${i}` }));
    calls.splice(2, 0, mk(4, "write_file", { path: "order.txt", content: "x" })); // a mutating call in the middle splits the batch
    calls.forEach((c, i) => { c.index = i; c.id = "c" + i; });
    res.write("data: " + JSON.stringify({ choices: [{ delta: { tool_calls: calls } }] }) + "\n\n");
  }
  res.write("data: [DONE]\n\n"); res.end();
}).listen(0);
const prov: any = { def: { id: "custom", name: "m", api: "openai-compat", apiKeyEnv: [], models: [] }, apiKey: "k", model: "m", baseUrl: `http://127.0.0.1:${(llm.address() as any).port}/v1` };
const starts: string[] = []; const ends: string[] = [];
t0 = Date.now();
const out = await runAgent("go", { provider: prov, cwd: ROOT + "/repo", maxSteps: 3, events: { onToolStart: (n: string) => starts.push(n), onToolEnd: (n: string) => ends.push(n) }, ctx: { approve: () => true } });
const dt = Date.now() - t0;
const toolMsgs = out.messages.filter((m: any) => m.role === "tool");
ok(`fetch,fetch | write | fetch,fetch -> two concurrent batches (${dt}ms vs ~1200ms sequential)`, dt < 1050 && dt > 500, `${dt}ms`);
console.log(`   agent turn with 4 slow fetches: ${dt} ms`);
ok("tool results keep the model's original order + all answered", toolMsgs.map((m: any) => m.name).join() === "web_fetch,web_fetch,write_file,web_fetch,web_fetch" && toolMsgs.length === 5, toolMsgs.map((m: any) => m.name).join());
ok("fetched content matches the right call", toolMsgs[0].content.includes("page /p0") && toolMsgs[4].content.includes("page /p3"));
slow.close(); llm.close();
console.log(fail ? `\n${fail} FAILED` : "\nall passed"); process.exit(fail ? 1 : 0);
