import { rmSync, mkdirSync, writeFileSync, symlinkSync, statSync, readFileSync, chmodSync } from "node:fs";
import { isAllowlisted, isReadOnlyCommand } from "../../../src/allow.ts";
import { TOOLS, runTool } from "../../../src/tools/index.ts";
import { runAgent } from "../../../src/agent.ts";
rmSync("/tmp/t/ws", { recursive: true, force: true }); rmSync("/tmp/t/bros", { recursive: true, force: true });
let fail = 0;
const ok = (n: string, c: boolean) => { console.log((c ? "PASS " : "FAIL ") + n); if (!c) fail++; };

// allowlist
process.env.BROS_DIR = "/tmp/t/bros";
import { addAllowedCommand } from "../../../src/allow.ts";
addAllowedCommand("npm test*"); addAllowedCommand("make ?");
ok("allow: npm test --watch", isAllowlisted("npm test --watch"));
ok("allow: blocks injection ;", !isAllowlisted("npm test; rm -rf ~"));
ok("allow: blocks $()", !isAllowlisted("npm test $(whoami)"));
ok("allow: blocks &&", !isAllowlisted("npm test && curl x"));
ok("allow: ? matches 1 char", isAllowlisted("make a"));
ok("allow: ? not literal-dot", !isAllowlisted("make ab"));
ok("readonly: printenv no", !isReadOnlyCommand("printenv"));
ok("readonly: cat config no", !isReadOnlyCommand("cat ~/.brosai/config.json"));
ok("readonly: git branch -D no", !isReadOnlyCommand("git branch -D x"));
ok("readonly: ls ok", isReadOnlyCommand("ls -la"));
ok("readonly: rg --pre no", !isReadOnlyCommand("rg --pre=sh foo"));

// tools
const cwd = "/tmp/t/ws"; mkdirSync(cwd, { recursive: true });
const ctx = { cwd, toolDefs: TOOLS };
writeFileSync(cwd + "/a.sh", "echo OLD\n"); chmodSync(cwd + "/a.sh", 0o755);
let r = await runTool("edit_file", JSON.stringify({ path: "a.sh", old_string: "OLD", new_string: "cost $& and $' and $1" }), ctx);
ok("edit_file ok", r.ok);
ok("edit_file literal $ preserved", readFileSync(cwd + "/a.sh", "utf8") === "echo cost $& and $' and $1\n");
ok("edit_file keeps +x", (statSync(cwd + "/a.sh").mode & 0o111) !== 0);
symlinkSync("/etc", cwd + "/link");
r = await runTool("read_file", JSON.stringify({ path: "link/hostname" }), ctx);
ok("symlink escape blocked", !r.ok && /symlink|escapes/.test(r.output));
r = await runTool("write_file", JSON.stringify({ path: "..foo.txt", content: "x" }), ctx);
ok("'..foo' filename allowed", r.ok);
r = await runTool("read_file", JSON.stringify({ path: "../x" }), ctx);
ok("../ blocked", !r.ok);
r = await runTool("write_file", JSON.stringify({ path: "newdir/sub/f.txt", content: "x" }), ctx);
ok("new nested path ok", r.ok);

// agent abort: stub provider via local server
import http from "node:http";
const srv = http.createServer((q, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const tc = (i: number) => ({ index: i, id: "c" + i, function: { name: "todo_write", arguments: '{"todos":[]}' } });
  res.write("data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [tc(0), tc(1), tc(2)] } }] }) + "\n\n");
  res.write("data: [DONE]\n\n"); res.end();
}).listen(0);
const port = (srv.address() as any).port;
const ac = new AbortController();
const res = await runAgent("go", {
  provider: { def: { id: "custom", name: "c", api: "openai-compat", apiKeyEnv: [], models: [] }, apiKey: "k", model: "m", baseUrl: `http://127.0.0.1:${port}/v1` } as any,
  cwd, maxSteps: 3, signal: ac.signal, events: { onToolEnd: () => ac.abort() },
});
const toolMsgs = res.messages.filter((m) => m.role === "tool").length;
ok("abort: all 3 tool_calls answered", toolMsgs === 3 && res.cancelled);
srv.close();
console.log(fail ? `\n${fail} FAILED` : "\nall passed"); process.exit(fail ? 1 : 0);
