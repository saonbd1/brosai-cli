// (1) the workspace file list must not be stale across turns; (2) run logs: redaction, permissions, rotation, retention.
import http from "node:http";
import { execSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, utimesSync, truncateSync } from "node:fs";
import { join } from "node:path";
const SRC = process.env.SRC ?? new URL("../../../src", import.meta.url).pathname;
const ROOT = "/tmp/t/cachelogs"; rmSync(ROOT, { recursive: true, force: true }); mkdirSync(ROOT + "/ws", { recursive: true });
process.env.BROS_DIR = ROOT + "/bros";
for (const k of ["BROSAI_LOG_RETENTION_DAYS", "BROSAI_LOG_MAX_MB"]) delete process.env[k];
let fail = 0; const ok = (n: string, c: boolean, x = "") => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : "  >> " + x)); if (!c) fail++; };
const DAY = 86_400_000;
const runlog = await import(`${SRC}/runlog.ts`);
const logs = runlog.logsDir();
const mk = (name: string, ageDays: number, bytes = 100) => {
  const p = join(logs, name); writeFileSync(p, "x".repeat(bytes));
  const t = (Date.now() - ageDays * DAY) / 1000; utimesSync(p, t, t); return p;
};

/* ---------- once-per-process housekeeping triggered by creating a logger ---------- */
for (let i = 0; i < 25; i++) mk(`recent-${i}.jsonl`, 1 + i * 0.01);
const ancient = mk("ancient.jsonl", 90);
const lg0 = runlog.createRunLogger({ prompt: "first logger" });
ok("creating the first logger prunes logs older than 30 days", !existsSync(ancient));
ok("housekeeping leaves a throttle marker (runs at most every 6h)", existsSync(join(logs, ".last-prune")));
ok("the new log file is created with mode 0600", (statSync(lg0.file).mode & 0o777) === 0o600, (statSync(lg0.file).mode & 0o777).toString(8));
rmSync(logs, { recursive: true, force: true });

/* ---------- redaction ---------- */
const secrets: Array<[string, string]> = [
  ["anthropic key", "key sk-ant-api03-abcdefghijklmnop1234567890 end"], ["openrouter key", "sk-or-v1-0123456789abcdef0123456789abcdef"],
  ["github token", "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789"], ["aws key id", "AKIAIOSFODNN7EXAMPLE"],
  ["bearer header", 'curl -H "Authorization: Bearer abcdefghijklmnop12345678" https://x'], ["url credentials", "git clone https://user:pa55w0rd@github.com/x/y.git"],
  ["password assignment", "password: hunter2hunter2"], ["telegram token", "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0"],
  ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop"], ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIabcdef\n-----END RSA PRIVATE KEY-----"],
];
for (const [name, text] of secrets) {
  const out = runlog.redactSecrets(text);
  const leaked = /sk-ant-api03-abcdef|0123456789abcdef0123|ghp_abcdef|AKIAIOSFODNN7|abcdefghijklmnop12345678|pa55w0rd|hunter2hunter2|AAHdqTcv|eyJzdWIi|MIIabcdef/.test(out);
  ok(`redacts ${name}`, !leaked && out.includes("REDACTED"), out);
}
// pathological input must stay linear-time (assistant text can be 200k chars per record)
const worst: Array<[string, string]> = [["200k base64-ish run", "ab-_.".repeat(40_000)], ["100k 'token' repeated", "token".repeat(20_000)], ["100k 'api_key' repeated", "api_key".repeat(14_000)]];
for (const [name, text] of worst) {
  const t0 = performance.now(); runlog.redactSecrets(text); const ms = performance.now() - t0;
  ok(`redaction is linear-time on ${name} (${ms.toFixed(0)} ms)`, ms < 400, `${ms.toFixed(0)} ms`);
}
const tail = "ab-_.".repeat(20_000) + "\nSTRIPE_SECRET_KEY=sk_live_abcdefghijklmnop";
ok("a secret after a huge run is still redacted", !runlog.redactSecrets(tail).includes("sk_live_abcdefghijklmnop"));
const benign = "max_tokens=4096 author=jane see https://example.com/docs?page=2 and the token count was fine";
ok("benign text is left alone", runlog.redactSecrets(benign) === benign, runlog.redactSecrets(benign));

const lg = runlog.createRunLogger({ prompt: "deploy with GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
lg.events.onToolStart!("run_command", JSON.stringify({ command: "curl -u admin:pa55w0rd https://x" }));
lg.events.onToolEnd!("read_file", { ok: true, output: '{"password":"hunter2hunter2","db":"prod"}\nOPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx' });
lg.close();
const body = readFileSync(lg.file, "utf8");
ok("log file contains no secrets (prompt, tool args, tool output, nested JSON)", !/ghp_abcdef|hunter2hunter2|sk-proj-abcdefghijklmnopqrstuvwx/.test(body) && body.includes("REDACTED"), body.slice(0, 300));
ok("log lines are still valid JSONL", body.trim().split("\n").every((l: string) => { try { JSON.parse(l); return true; } catch { return false; } }));

/* ---------- rotation of oversized session logs ---------- */
const big = join(logs, "session.log.jsonl"); writeFileSync(big, ""); truncateSync(big, 26 * 1024 * 1024);
runlog.createRunLogger({ file: big, prompt: "after rotation" });
const rotated = readdirSync(logs).filter((n: string) => n.endsWith(".rotated.jsonl"));
ok("a >25MB log is rotated aside and a fresh file started", rotated.length === 1 && statSync(big).size < 10_000, `${rotated} ${statSync(big).size}`);

/* ---------- retention policy ---------- */
const reset = () => { rmSync(logs, { recursive: true, force: true }); mkdirSync(logs, { recursive: true }); };
reset(); for (let i = 0; i < 10; i++) mk(`new-${i}.jsonl`, 1 + i * 0.1); for (let i = 0; i < 30; i++) mk(`old-${i}.jsonl`, 40 + i);
let res = runlog.pruneLogs({ keepNewest: 5, maxTotalMB: 0 });
ok("age policy: 30 files older than 30 days deleted, 10 recent kept", res.deleted === 30 && res.kept === 10, JSON.stringify(res));

reset(); for (let i = 0; i < 12; i++) mk(`m-${i}.jsonl`, 1 + i * 0.1, 1024 * 1024);
res = runlog.pruneLogs({ keepNewest: 3, maxTotalMB: 5, maxAgeDays: 0 });
const left = readdirSync(logs).filter((n: string) => n.endsWith(".jsonl")).sort();
ok("size cap: oldest removed until under 5 MB, newest kept", res.deleted === 7 && left.length === 5 && left.includes("m-0.jsonl") && !left.includes("m-11.jsonl"), JSON.stringify(res) + left);

reset(); const cur = mk("current.jsonl", 200); for (let i = 0; i < 5; i++) mk(`n-${i}.jsonl`, 1 + i * 0.1);
runlog.pruneLogs({ keepNewest: 2, protect: cur });
ok("the protected (current) log survives even when it is the oldest", existsSync(cur));

reset(); for (let i = 0; i < 5; i++) mk(`a-${i}.jsonl`, 100 + i);
res = runlog.pruneLogs({ keepNewest: 0, maxAgeDays: 0, maxTotalMB: 0 });
ok("0 disables both policies", res.deleted === 0 && res.kept === 5, JSON.stringify(res));

reset(); mk("keep.txt", 400); mkdirSync(join(logs, "subdir.jsonl")); mk("old.jsonl", 400);
runlog.pruneLogs({ keepNewest: 0 });
ok("only regular *.jsonl files are touched", existsSync(join(logs, "keep.txt")) && existsSync(join(logs, "subdir.jsonl")) && !existsSync(join(logs, "old.jsonl")));

reset(); mk("e1.jsonl", 3); mk("e2.jsonl", 0.1); process.env.BROSAI_LOG_RETENTION_DAYS = "1";
res = runlog.pruneLogs({ keepNewest: 0, maxTotalMB: 0 });
ok("BROSAI_LOG_RETENTION_DAYS overrides the default", res.deleted === 1 && existsSync(join(logs, "e2.jsonl")) && !existsSync(join(logs, "e1.jsonl")), JSON.stringify(res));
delete process.env.BROSAI_LOG_RETENTION_DAYS;
rmSync(logs, { recursive: true, force: true });
ok("pruning a missing folder never throws", (() => { try { runlog.pruneLogs(); return true; } catch { return false; } })());

/* ---------- file list freshness across turns (end to end through runRuntimeTurn) ---------- */
const WS = ROOT + "/ws"; execSync("git init -q", { cwd: WS }); writeFileSync(WS + "/a.txt", "a");
const llm = http.createServer(async (q, res) => {
  const ch: Buffer[] = []; for await (const c of q) ch.push(c as Buffer);
  const last = JSON.parse(Buffer.concat(ch).toString()).messages.at(-1);
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (last.role === "tool") res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "listed" } }] }) + "\n\n");
  else res.write("data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "glob", arguments: '{"pattern":"**/*.txt"}' } }] } }] }) + "\n\n");
  res.write("data: [DONE]\n\n"); res.end();
}).listen(0);
const { runRuntimeTurn } = await import(`${SRC}/runtime.ts`);
const session: any = {
  provider: { def: { id: "custom", name: "Mock", api: "openai-compat", apiKeyEnv: [], models: [] }, apiKey: "k", model: "m", baseUrl: `http://127.0.0.1:${(llm.address() as any).port}/v1` },
  cwd: WS, mode: "act", history: [], usage: { input: 0, output: 0 }, costUsd: null, steps: 0, approveState: { all: false, approved: new Set() }, todos: [], mcpDefs: [],
};
const lastGlob = () => (session.history.filter((m: any) => m.role === "tool").at(-1)?.content ?? "").split("\n").sort().join(",");
const turn = () => runRuntimeTurn(session, "list the txt files", { noCheckpoint: true, approve: () => true });
await turn();
ok("turn 1 sees a.txt", lastGlob() === "a.txt", lastGlob());
writeFileSync(WS + "/b.txt", "b"); // created OUTSIDE the agent (editor / git / another process)
await turn();
ok("turn 2 sees the file created out-of-band (cache dropped at turn start)", lastGlob() === "a.txt,b.txt", lastGlob());
llm.close();

console.log(fail ? `\n${fail} FAILED` : "\nall passed"); process.exit(fail ? 1 : 0);
