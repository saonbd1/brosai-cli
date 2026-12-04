import http from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, readFileSync, statSync, rmSync } from "node:fs";
const SRC = process.env.SRC ?? new URL("../../../src", import.meta.url).pathname;
const ROOT = "/tmp/t/tgrun"; rmSync(ROOT, { recursive: true, force: true }); mkdirSync(ROOT + "/ws", { recursive: true });
let fail = 0;
const ok = (n: string, c: boolean, extra = "") => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : "  " + extra)); if (!c) fail++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await sleep(40); } return cond(); }

/* ---------- mock Telegram ---------- */
const TOKEN = "123456:TESTTOKEN";
const updates: any[] = []; let uid = 100; let mid = 1;
const sent: { method: string; body: any; raw?: string }[] = [];
const inject = (u: any) => { updates.push({ update_id: ++uid, ...u }); };
const msg = (chat: number, text: string, extra: any = {}) => ({ message: { message_id: mid++, chat: { id: chat, type: "private" }, from: { id: chat, username: "tester" }, text, ...extra } });
const cbq = (from: number, data: string) => ({ callback_query: { id: "cb" + uid, from: { id: from }, message: { chat: { id: from } }, data } });
const tgSrv = http.createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  const url = req.url ?? "";
  if (url.startsWith(`/file/bot${TOKEN}/`)) { res.writeHead(200); return void res.end(Buffer.from("fakejpegbytes")); }
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(url);
  const json = (r: any) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result: r })); };
  if (!m || m[1] !== TOKEN) { res.writeHead(401, { "content-type": "application/json" }); return void res.end(JSON.stringify({ ok: false, description: "Unauthorized" })); }
  const method = m[2];
  const isJson = (req.headers["content-type"] ?? "").includes("json");
  const body = isJson ? JSON.parse(raw.toString() || "{}") : {};
  if (method === "getMe") return json({ id: 1, username: "brosai_test_bot" });
  if (method === "getUpdates") {
    if (body.offset < 0) return json(updates.slice(-1));
    for (let i = 0; i < 25; i++) {
      const out = updates.filter((u) => u.update_id >= (body.offset ?? 0));
      if (out.length || (body.timeout ?? 0) === 0) return json(out);
      await sleep(40);
    }
    return json([]);
  }
  if (method === "getFile") return json({ file_path: "photos/p.jpg", file_size: 13 });
  sent.push({ method, body, raw: isJson ? undefined : raw.toString("latin1") });
  if (method === "sendMessage") return json({ message_id: mid++ });
  return json(true);
}).listen(0);
const TGPORT = (tgSrv.address() as any).port;
process.env.BROSAI_TELEGRAM_API = `http://127.0.0.1:${TGPORT}`;
process.env.BROS_DIR = ROOT + "/bros";
const texts = () => sent.filter((s) => s.method === "sendMessage").map((s) => String(s.body.text));
const has = (re: RegExp) => texts().some((t) => re.test(t));
const turns = () => texts().filter((x) => /— \d+ steps/.test(x)).length; // completed agent turns

/* ---------- mock LLM ---------- */
let llmSawImage = false;
const llm = http.createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const last = body.messages.at(-1);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const text = (t: string) => res.write("data: " + JSON.stringify({ choices: [{ delta: { content: t } }] }) + "\n\n");
  const tool = (name: string, args: object) => res.write("data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }] }) + "\n\n");
  if (last.role === "tool") text(`done (${String(last.content).split("\n")[0].slice(0, 50)})`);
  else {
    const parts = Array.isArray(last.content) ? last.content : [{ type: "text", text: last.content }];
    const t = parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join(" ");
    let x: RegExpExecArray | null;
    if (parts.some((p: any) => p.type === "image_url")) { llmSawImage = true; text("saw image"); }
    else if ((x = /touch (\S+)/.exec(t))) tool("run_command", { command: `touch ${x[1]}` });
    else if (/echo/.test(t)) tool("run_command", { command: "echo hi > s.txt" });
    else if (/notify/.test(t)) tool("telegram_send", { text: "ping from agent" });
    else if ((x = /sendfile (\S+)/.exec(t))) tool("telegram_send_file", { path: x[1] });
    else text("hi from mock");
  }
  res.write("data: [DONE]\n\n"); res.end();
}).listen(0);
const LLMPORT = (llm.address() as any).port;

/* ---------- A. real CLI pairing flow ---------- */
{
  const p = spawn("node", [`${SRC}/cli.ts`, "telegram", "setup", TOKEN], { env: { ...process.env } });
  let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
  await waitFor(() => /\/start [A-Z0-9]{8}/.test(out));
  const code = /\/start ([A-Z0-9]{8})/.exec(out)?.[1] ?? "";
  ok("setup prints an 8-char pairing code", code.length === 8, out);
  const closed: Promise<number> = new Promise((r) => p.on("close", r));
  inject(msg(555, "/start AAAAAAAA"));                     // stranger guessing a code
  inject(msg(111, "/start WRONGCODE"));                    // right person, wrong code
  await sleep(500);
  ok("wrong code does not pair", !/paired with/.test(out));
  inject(msg(111, `/start ${code.toLowerCase()}`));        // correct code (case-insensitive)
  const exit: number = await closed;
  const cfgPath = ROOT + "/bros/config.json";
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  ok("setup exits 0", exit === 0, out);
  ok("config has token and the right chat id (guessers ignored)", cfg.telegram?.botToken === TOKEN && cfg.telegram?.chatId === 111);
  ok("config file is 0600", (statSync(cfgPath).mode & 0o777) === 0o600);
  ok("welcome message sent after pairing", has(/connected/i));
  ok("token not echoed to stdout", !out.includes(TOKEN));
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, telegram: { ...cfg.telegram, chatId: 111 } })); // normalise for bot tests
}
process.env.TELEGRAM_CHAT_ID = ""; // use config

/* ---------- B. bot mode ---------- */
const { runTelegramBot, telegramToolDefs } = await import(`${SRC}/telegram.ts`);
const { TOOLS, runTool } = await import(`${SRC}/tools/index.ts`);
const WS = ROOT + "/ws"; writeFileSync(WS + "/f.txt", "file body");
inject(msg(111, "stale touch stale.txt")); // sent while bot was 'offline' -> must be skipped
const session: any = {
  provider: { def: { id: "custom", name: "Mock", api: "openai-compat", apiKeyEnv: [], models: [] }, apiKey: "k", model: "m", baseUrl: `http://127.0.0.1:${LLMPORT}/v1` },
  cwd: WS, mode: "act", history: [], usage: { input: 0, output: 0 }, costUsd: null, steps: 0,
  approveState: { all: false, approved: new Set() }, todos: [], mcpDefs: telegramToolDefs(),
};
ok("telegram tools registered when paired", session.mcpDefs.map((d: any) => d.name).join() === "telegram_send,telegram_send_file");
const ac = new AbortController(); const logs: string[] = [];
const bot = runTelegramBot({ session, yes: false, maxSteps: 10, contextWindow: 32768, noCheckpoint: true, log: (m: string) => logs.push(m), signal: ac.signal });
ok("bot announces itself", await waitFor(() => has(/BrosAi online/)));
await sleep(300);
ok("stale backlog message not executed", !existsSync(WS + "/stale.txt"));

inject(msg(999, "hello from stranger"));
await sleep(500);
ok("stranger ignored (no reply to 999)", !sent.some((s) => s.body?.chat_id === 999) && logs.some((l) => /unauthorized/.test(l)));

inject(msg(111, "hello there"));
ok("plain prompt -> agent reply", await waitFor(() => has(/hi from mock/)));
ok("reply has steps footer", has(/— 1 steps/));

const approvals = () => sent.filter((s) => s.method === "sendMessage" && s.body.reply_markup);
let n0 = approvals().length;
inject(msg(111, "please touch made.txt"));
ok("non-readonly command asks for approval with buttons", await waitFor(() => approvals().length > n0));
const idOf = (a: any) => /ap:([0-9a-f]+):y/.exec(JSON.stringify(a.body.reply_markup))![1];
let id = idOf(approvals().at(-1)!);
inject(cbq(999, `ap:${id}:y`));                         // stranger tries to approve
await sleep(400);
ok("approval from other user ignored", !existsSync(WS + "/made.txt"));
inject(cbq(111, `ap:${id}:y`));
ok("approve once -> command ran", await waitFor(() => existsSync(WS + "/made.txt")));
ok("final answer after approval", await waitFor(() => has(/done \(\$ touch made\.txt/)));
ok("approval message edited to show decision", sent.some((s) => s.method === "editMessageText" && /approved/.test(String(s.body.text))));

n0 = approvals().length;
inject(msg(111, "please touch denied.txt"));
await waitFor(() => approvals().length > n0);
inject(cbq(111, `ap:${idOf(approvals().at(-1)!)}:n`));
ok("deny -> command did not run", await waitFor(() => has(/done \(Command denied/)) && !existsSync(WS + "/denied.txt"));

// "all session" approval then no more prompts
n0 = approvals().length;
const tn = turns();
inject(msg(111, "please touch s1.txt")); await waitFor(() => approvals().length > n0);
inject(cbq(111, `ap:${idOf(approvals().at(-1)!)}:a`));
await waitFor(() => existsSync(WS + "/s1.txt"));
await waitFor(() => turns() > tn); // let that turn fully finish before the next prompt
n0 = approvals().length;
inject(msg(111, "please touch s2.txt"));
ok("'all session' skips later prompts", await waitFor(() => existsSync(WS + "/s2.txt")) && approvals().length === n0);
await waitFor(() => turns() > tn + 1);
session.approveState = { all: false, approved: new Set() };

inject(msg(111, "/status"));
ok("/status", await waitFor(() => has(/mode=act · idle/)));
inject(msg(111, "/mode plan")); ok("/mode plan", await waitFor(() => has(/mode = plan/)) && session.mode === "plan");
inject(msg(111, "/mode act")); await waitFor(() => session.mode === "act");

inject(msg(111, "check this", { photo: [{ file_id: "small" }, { file_id: "big" }], caption: "what is in this image" }));
ok("photo is downloaded and sent to the model as an image", await waitFor(() => llmSawImage) && await waitFor(() => has(/saw image/)));

// /stop while waiting for approval
n0 = approvals().length;
inject(msg(111, "echo something"));
await waitFor(() => approvals().length > n0);
inject(msg(111, "/stop"));
ok("/stop cancels a task waiting on approval", await waitFor(() => has(/^Cancelled\.$/)) && !existsSync(WS + "/s.txt"));
inject(msg(111, "hello again"));
ok("bot usable after /stop", await waitFor(() => texts().filter((t) => /hi from mock/.test(t)).length >= 2));

// agent -> telegram tools
inject(msg(111, "notify me when done"));
ok("telegram_send tool delivers a message", await waitFor(() => has(/^ping from agent$/)));
n0 = approvals().length;
inject(msg(111, "sendfile f.txt"));
ok("telegram_send_file asks approval", await waitFor(() => approvals().length > n0) && /upload file f\.txt/.test(approvals().at(-1)!.body.text));
inject(cbq(111, `ap:${idOf(approvals().at(-1)!)}:y`));
ok("file uploaded as multipart document", await waitFor(() => sent.some((s) => s.method === "sendDocument" && /filename="f\.txt"/.test(s.raw ?? "") && (s.raw ?? "").includes("file body"))));

inject(msg(111, "/diff")); inject(msg(111, "/nonsense"));
ok("unknown command handled", await waitFor(() => has(/Unknown command \/nonsense/)));
inject(msg(111, "/clear")); ok("/clear resets history", await waitFor(() => has(/fresh conversation/)) && session.history.length === 0);

// tool-level checks
const ctx = { cwd: WS, toolDefs: [...TOOLS, ...session.mcpDefs] };
const esc = await runTool("telegram_send_file", JSON.stringify({ path: "../../etc/passwd" }), ctx);
ok("telegram_send_file refuses paths outside workspace", !esc.ok && /escapes/.test(esc.output));
const ctxDeny = { ...ctx, approve: () => false };
const den = await runTool("telegram_send_file", JSON.stringify({ path: "f.txt" }), ctxDeny);
ok("telegram_send_file honours denial", !den.ok && /denied/.test(den.output));

ac.abort(); await bot;
ok("bot says offline on shutdown", has(/BrosAi offline/));
ok("token never appears in sent message bodies/logs", !JSON.stringify(sent.map((s) => s.body)).includes(TOKEN) && !logs.join().includes(TOKEN));
tgSrv.close(); llm.close();
console.log(fail ? `\n${fail} FAILED` : "\nall passed"); process.exit(fail ? 1 : 0);
