// web_fetch must never forward private or credential-bearing URLs to the r.jina.ai reader proxy.
import { mkdirSync, rmSync } from "node:fs";
const SRC = process.env.SRC ?? new URL("../../../src", import.meta.url).pathname;
const ROOT = "/tmp/t/privacy"; rmSync(ROOT, { recursive: true, force: true }); mkdirSync(ROOT, { recursive: true });
process.env.BROS_DIR = ROOT + "/bros";
delete process.env.BROSAI_NO_READER_PROXY;
let fail = 0; const ok = (n: string, c: boolean, x = "") => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : "  >> " + x)); if (!c) fail++; };
const { TOOLS, runTool } = await import(`${SRC}/tools/index.ts`);
const { canUseReaderProxy, isPrivateHost } = await import(`${SRC}/tools/netguard.ts`);

/* ---------- guard unit table ---------- */
const allow: Record<string, boolean> = {
  "https://example.com/a": true, "https://example.com/search?q=hello": true, "https://example.com/?keyword=cats": true, "http://93.184.216.34/": true,
  "http://127.0.0.1:3000/x": false, "http://localhost/x": false, "http://app.localhost/x": false, "http://169.254.169.254/latest/meta-data": false,
  "http://10.0.0.5/": false, "http://172.20.1.1/": false, "http://192.168.1.10/": false, "http://100.64.0.1/": false, "http://0.0.0.0/": false,
  "http://2130706433/": false, "http://0x7f000001/": false, "http://[::1]/x": false, "http://[::ffff:127.0.0.1]/x": false, "http://[fd00::1]/": false,
  "http://nas/share": false, "https://printer.local/": false, "https://foo.internal/x": false, "https://wiki.corp/": false,
  "https://u:p@example.com/": false, "https://example.com/a?token=abc": false, "https://example.com/a?api_key=abc": false, "https://example.com/?access_token=1": false,
  "https://example.com/?X-Amz-Signature=abc": false, "https://example.com/cb?code=123": false, "https://example.com/p#access_token=zzz": false,
  "https://example.com/p#section-2": true, "ftp://example.com/x": false, "file:///etc/passwd": false,
};
const bad = Object.entries(allow).filter(([u, want]) => canUseReaderProxy(new URL(u)) !== want).map(([u]) => u);
ok(`guard decisions correct for ${Object.keys(allow).length} URLs`, bad.length === 0, bad.join(" | "));
ok("isPrivateHost: public names are not private", !isPrivateHost("example.com") && !isPrivateHost("sub.example.co.uk"));
ok("env opt-out disables proxy for public URLs", !canUseReaderProxy(new URL("https://example.com/a"), { BROSAI_NO_READER_PROXY: "1" }));

/* ---------- web_fetch integration with a mocked network ---------- */
const realFetch = globalThis.fetch;
const toJina: string[] = [];
const direct: Record<string, () => Response> = {};
globalThis.fetch = (async (u: any) => {
  const url = String(u?.url ?? u);
  if (url.startsWith("https://r.jina.ai/")) { toJina.push(url); return new Response("# Rendered by reader proxy\n" + "lorem ipsum ".repeat(30), { status: 200, headers: { "content-type": "text/plain" } }); }
  const h = direct[url]; if (h) return h();
  return new Response("not mocked: " + url, { status: 599 });
}) as any;
const ctx: any = { cwd: ROOT, toolDefs: TOOLS };
const fetchTool = (url: string) => runTool("web_fetch", JSON.stringify({ url }), ctx);
const json = (body: string) => () => new Response(body, { status: 200, headers: { "content-type": "application/json" } });
const html = (body: string) => () => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
const status = (n: number) => () => new Response("blocked", { status: n, headers: { "content-type": "text/html" } });
const THIN = "<html><body><div id=root></div></body></html>";

let before = toJina.length;
direct["http://127.0.0.1:4000/internal/api?token=SECRET123"] = json('{"ok":true}');
let r = await fetchTool("http://127.0.0.1:4000/internal/api?token=SECRET123");
ok("private URL with token + short JSON: answered directly, nothing sent to proxy", r.ok && r.output.includes('"ok":true') && toJina.length === before, JSON.stringify(toJina));

before = toJina.length; direct["https://example.test/data1.json"] = json('{"a":1}');
r = await fetchTool("https://example.test/data1.json");
ok("public short JSON is NOT re-fetched through the proxy", r.ok && toJina.length === before, JSON.stringify(toJina));

before = toJina.length; direct["https://example.test/spa"] = html(THIN);
r = await fetchTool("https://example.test/spa");
ok("public thin HTML (JS-only page) still uses the proxy once", toJina.length === before + 1 && r.output.includes("Rendered by reader proxy"), r.output.slice(0, 80));

before = toJina.length; direct["https://example.test/blocked"] = status(403);
r = await fetchTool("https://example.test/blocked");
ok("403 on a public page still falls back to the proxy", toJina.length === before + 1 && r.ok && r.output.includes("Rendered by reader proxy"), r.output.slice(0, 80));

before = toJina.length; direct["https://example.test/blocked2?api_key=abc123"] = status(403);
r = await fetchTool("https://example.test/blocked2?api_key=abc123");
ok("403 + api_key in query: proxy NOT used, plain HTTP error", !r.ok && /HTTP 403/.test(r.output) && toJina.length === before, JSON.stringify(toJina));

before = toJina.length; direct["http://intranet/page"] = status(403);
r = await fetchTool("http://intranet/page");
ok("403 on single-label intranet host: proxy NOT used", !r.ok && toJina.length === before);

before = toJina.length; direct["https://u:p@example.test/secret"] = html(THIN);
r = await fetchTool("https://u:p@example.test/secret");
ok("credentials in URL: proxy NOT used even for thin HTML", toJina.length === before);

before = toJina.length; direct["https://example.test/spa2#access_token=zzz"] = html(THIN);
r = await fetchTool("https://example.test/spa2#access_token=zzz");
ok("token in URL fragment: proxy NOT used", toJina.length === before);

before = toJina.length; direct["https://example.test/spa3#intro"] = html(THIN); direct["https://example.test/spa3"] = html(THIN);
r = await fetchTool("https://example.test/spa3#intro");
const sent = toJina[toJina.length - 1] ?? "";
ok("harmless fragment is stripped before the URL leaves the machine", toJina.length === before + 1 && !sent.includes("#") && sent.endsWith("/spa3"), sent);

process.env.BROSAI_NO_READER_PROXY = "1"; before = toJina.length; direct["https://example.test/spa4"] = html(THIN);
r = await fetchTool("https://example.test/spa4");
ok("BROSAI_NO_READER_PROXY=1 disables every proxy call", toJina.length === before);
delete process.env.BROSAI_NO_READER_PROXY;

globalThis.fetch = realFetch;
console.log(fail ? `\n${fail} FAILED` : "\nall passed"); process.exit(fail ? 1 : 0);
