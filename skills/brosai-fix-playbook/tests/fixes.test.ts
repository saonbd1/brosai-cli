import { mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
const SRC = (process.env.SRC ?? new URL("../../../src", import.meta.url).pathname);
const ROOT = "/tmp/t/fixes"; rmSync(ROOT, { recursive: true, force: true }); mkdirSync(ROOT + "/bin", { recursive: true });
process.env.BROS_DIR = ROOT + "/bros";
let fail = 0; const ok = (n: string, c: boolean, x = "") => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : "  >> " + x)); if (!c) fail++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------- update.ts ---------- */
const upd = await import(`${SRC}/update.ts`);
ok("updateTarget: node/bun are never replaced", upd.updateTarget("/usr/bin/node") === null && upd.updateTarget("/home/u/.bun/bin/bun") === null && upd.updateTarget("C:\\Program Files\\nodejs\\node.exe") === null);
ok("updateTarget: compiled binary is replaceable", upd.updateTarget("/usr/local/bin/brosai") === "/usr/local/bin/brosai" && upd.updateTarget("C:\\x\\brosai.exe") === "C:\\x\\brosai.exe");
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string) => String(url).endsWith("/releases/latest")
  ? new Response(null, { status: 302, headers: { location: "https://github.com/x/y/releases/tag/v9.9.9" } })
  : new Response(Buffer.from("NEW-BINARY"))) as any;
writeFileSync(ROOT + "/cli.ts", "REAL SOURCE"); process.argv[1] = ROOT + "/cli.ts";
let msg = await upd.selfUpdate();
ok("update from source: refuses and leaves cli.ts intact", /from source/.test(msg) && readFileSync(ROOT + "/cli.ts", "utf8") === "REAL SOURCE", msg);
writeFileSync(ROOT + "/bin/brosai", "OLD-BINARY");
Object.defineProperty(process, "execPath", { value: ROOT + "/bin/brosai" });
msg = await upd.selfUpdate();
ok("update as compiled binary: replaces it atomically, executable", /updated to v9\.9\.9/.test(msg) && readFileSync(ROOT + "/bin/brosai", "utf8") === "NEW-BINARY" && (statSync(ROOT + "/bin/brosai").mode & 0o111) !== 0, msg);
globalThis.fetch = realFetch;

/* ---------- web.ts ---------- */
const { startWebServer, makeWebApprover } = await import(`${SRC}/web.ts`);
const approvals: any[] = [];
const approve = makeWebApprover(approvals, { all: false }, (c: string) => /^(ls|git status)\b/.test(c));
ok("web approver auto-approves read-only commands (no queue)", (await approve("ls -la")) === true && approvals.length === 0);
const p1 = approve("rm -rf build");
ok("unknown command is queued with id 1", approvals.length === 1 && approvals[0].id === 1);
approvals[0].resolve(true); approvals.splice(0); await p1;
const p2 = approve("rm -rf other");
ok("ids are monotonic after the queue empties (no reuse)", approvals[0].id === 2, String(approvals[0]?.id));
approvals[0].resolve(false); approvals.splice(0); await p2;

let release: () => void = () => {};
let started = 0;
const bridge = startWebServer({
  port: 0, approvals,
  control: { getState: () => ({} as any), setMode() {}, setProvider: async () => ({ ok: true }), addMcp: async () => ({ ok: true }), removeMcp: async () => ({ ok: true }), newSession() {} } as any,
  onMessage: async (text: string, emit: any, signal: AbortSignal) => {
    started++;
    if (text === "approval") { const okk = await approve("deploy --prod"); return { reply: okk ? "approved" : "denied" }; }
    await new Promise<void>((r) => { release = r; signal?.addEventListener("abort", () => r()); });
    return { reply: "done " + text };
  },
});
await sleep(100);
const base = `http://127.0.0.1:${(bridge.server.address() as any).port}`;
const post = (path: string, body: object, signal?: AbortSignal) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });

const first = post("/api/message", { text: "one", stream: true }).then((r) => r.text());
await sleep(200);
const second = await (await post("/api/message", { text: "two", stream: true })).text();
ok("2nd concurrent stream request is rejected as busy (SSE error event)", /event: error/.test(second) && /busy/i.test(second), second);
const third = await post("/api/message", { text: "three" });
ok("2nd concurrent plain request -> HTTP 409", third.status === 409);
const sess = await post("/api/session", { action: "new" });
ok("session reset blocked while a turn runs", sess.status === 409);
ok("only one turn actually started", started === 1, String(started));
release(); const firstOut = await first;
ok("first request completes normally", /done one/.test(firstOut), firstOut);
const after = post("/api/message", { text: "four", stream: true }).then((r) => r.text()); await sleep(150); release();
ok("server accepts work again after the turn ends", /done four/.test(await after));
const sess2 = await post("/api/session", { action: "new" }); ok("session reset allowed when idle", sess2.status === 200);

// Since v0.6.30 a dropped SSE connection must NOT abort the turn (turns survive
// disconnects); only an explicit POST /api/stop does.
// 1) client disconnect while waiting for an approval: approval stays pending
const ac = new AbortController();
const dropped = post("/api/message", { text: "approval", stream: true }, ac.signal).then((r) => r.text()).catch(() => "aborted");
await sleep(300);
ok("approval is pending", approvals.length === 1, String(approvals.length));
ac.abort(); await dropped; await sleep(300);
ok("client disconnect keeps the turn and its approval alive", approvals.length === 1, String(approvals.length));
// 2) Stop button: denies the pending approval and ends the turn
const stopRes = await post("/api/stop", {});
ok("POST /api/stop accepted", stopRes.status === 200);
await sleep(300);
ok("stop denies the pending approval (queue empty)", approvals.length === 0, String(approvals.length));
const recover = post("/api/message", { text: "five", stream: true }).then((r) => r.text()); await sleep(150); release();
ok("server not stuck busy after stopped approval", /done five/.test(await recover));
bridge.close();

/* ---------- guessContextWindow ---------- */
const cliSrc = readFileSync(`${SRC}/cli.ts`, "utf8");
const fnSrc = /function guessContextWindow[\s\S]*?\n}\n/.exec(cliSrc)![0];
const guess = new Function(stripTypeScriptTypes(fnSrc) + "; return guessContextWindow;")();
ok("context window: claude 200k, gpt-oss 131072, gpt-5 128k, qwen 65536, deepseek 64k, gemma 262144, unknown 32768",
  guess("anthropic", "claude-sonnet-4-5") === 200000 && guess("openrouter", "anthropic/claude-3.5") === 200000 && guess("openai", "gpt-5") === 128000 &&
  guess("ollama", "gpt-oss:20b") === 131072 && guess("ollama", "qwen3:8b") === 65536 && guess("x", "deepseek-v3") === 64000 &&
  guess("ollama", "gemma3:12b") === 262144 && guess("ollama", "llama3:8b") === 32768);
console.log(fail ? `\n${fail} FAILED` : "\nall passed"); process.exit(fail ? 1 : 0);
