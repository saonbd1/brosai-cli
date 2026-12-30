// Security regression tests for the audit findings:
//  - session file path traversal (load/delete must not escape sessions dir)
//  - dashboard /api/file* symlink escape (realpath containment)
//  - Host-header auth bypass (proxy headers must force auth)
//  - public BYOK SSRF (private/loopback base URLs rejected)
// Run: bun test/security.test.ts
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BROS_DIR = mkdtempSync(join(tmpdir(), "brosai-sec-"));

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!ok) failures++;
};

/* ---------- 1. session traversal ---------- */
{
  const { deleteSession, loadSession, saveSession, sessionDir } = await import("../src/session.ts");
  const outside = join(process.env.BROS_DIR!, "..", "evil-target.json");
  writeFileSync(outside, JSON.stringify({ version: 1, history: [] }));
  check("deleteSession traversal rejected", deleteSession("../evil-target") === false);
  check("outside file still exists", existsSync(outside));
  check("loadSession traversal returns null", loadSession("../evil-target") === null);
  check("deleteSession nested path rejected", deleteSession("sub/dir/x") === false);
  rmSync(outside, { force: true });
  // legit session still works
  const f = saveSession({ provider: "p", model: "m", cwd: "/tmp", history: [] });
  check("saveSession basename ok", f.endsWith(".json") && !f.includes("/"));
  check("deleteSession own file ok", deleteSession(f) === true);
  void sessionDir;
}

/* ---------- 2. dashboard symlink escape + host auth ---------- */
{
  const ws = mkdtempSync(join(tmpdir(), "brosai-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "brosai-out-"));
  writeFileSync(join(outside, "secret.txt"), "TOPSECRET");
  writeFileSync(join(ws, "pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  let linked = false;
  try { symlinkSync(outside, join(ws, "link"), "junction"); linked = true; } catch {}

  const { startWebServer } = await import("../src/web.ts");
  const bridge = startWebServer({
    port: 0, approvals: [],
    onMessage: async () => ({ reply: "ok" }),
    control: { getState: () => ({ cwd: ws }), setMode: () => {}, setProvider: async () => ({ ok: true }), configureProvider: async () => ({ ok: true }), listProviderModels: async () => [], close: () => {} } as any,
  });
  // find actual port — server.listen(0) picks ephemeral; reach via bridge? WebBridge may not expose port.
  // startWebServer listens on opts.port; port 0 -> need server.address(). Not exposed; use fixed port.
  bridge.close();

  const port = 18777;
  const b2 = startWebServer({
    port, approvals: [],
    onMessage: async () => ({ reply: "ok" }),
    control: { getState: () => ({ cwd: ws }), setMode: () => {}, setProvider: async () => ({ ok: true }), configureProvider: async () => ({ ok: true }), listProviderModels: async () => [], close: () => {} } as any,
  });
  await new Promise(r => setTimeout(r, 400));

  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, { headers }).then(r => r);

  // baseline: ping works with plain local request
  check("api/ping local ok", (await get("/api/ping")).status === 200);

  // host-header + proxy-header spoof must NOT bypass auth
  const spoof = await get("/api/ping", { host: "localhost", "cf-ray": "abc", "x-forwarded-for": "1.2.3.4" });
  check("proxy headers force auth", spoof.status === 401, `got ${spoof.status}`);
  const spoof2 = await get("/api/ping", { host: "admin.example.com", "cf-ray": "abc" });
  check("public host requires auth", spoof2.status === 401, `got ${spoof2.status}`);

  // file endpoints: real file ok, traversal 404, symlink escape 404
  const real = await get("/api/file?path=pixel.png");
  check("real file served", real.status === 200, `got ${real.status}`);
  const trav = await get("/api/file?path=../outside/secret.txt");
  check("lexical traversal 404", trav.status === 404, `got ${trav.status}`);
  if (linked) {
    const sym = await get("/api/file?path=link/secret.txt");
    check("symlink escape 404", sym.status === 404, `got ${sym.status}`);
    const symt = await get("/api/filetext?path=link/secret.txt");
    check("symlink filetext 404", symt.status === 404, `got ${symt.status}`);
  } else {
    console.log("skip symlink tests — cannot create junction on this machine");
  }
  b2.close();
  rmSync(ws, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
}

/* ---------- 3. BYOK SSRF ---------- */
{
  const { byokUrlError } = await import("../src/publicweb.ts");
  check("localhost rejected", (await byokUrlError("http://localhost:8080/v1")) !== null);
  check("127.0.0.1 rejected", (await byokUrlError("http://127.0.0.1/v1")) !== null);
  check("metadata IP rejected", (await byokUrlError("http://169.254.169.254/latest")) !== null);
  check("private 10.x rejected", (await byokUrlError("http://10.0.0.5/v1")) !== null);
  check("private 192.168 rejected", (await byokUrlError("http://192.168.1.1/v1")) !== null);
  check("ipv6 loopback rejected", (await byokUrlError("http://[::1]:8080/v1")) !== null);
  check("non-http rejected", (await byokUrlError("ftp://example.com")) !== null);
  check("bad url rejected", (await byokUrlError("not a url")) !== null);
  check(".local rejected", (await byokUrlError("http://printer.local/v1")) !== null);
  // IPv6 bypass attempts — v4-mapped, NAT64, hex forms
  check("ipv6 v4-mapped loopback rejected", (await byokUrlError("http://[::ffff:127.0.0.1]/v1")) !== null);
  check("ipv6 v4-mapped hex rejected", (await byokUrlError("http://[::ffff:7f00:1]/v1")) !== null);
  check("ipv6 v4-mapped metadata rejected", (await byokUrlError("http://[::ffff:169.254.169.254]/v1")) !== null);
  check("nat64 private rejected", (await byokUrlError("http://[64:ff9b::a00:1]/v1")) !== null);
  check("ipv6 unique-local rejected", (await byokUrlError("http://[fd00::1]/v1")) !== null);
  check("ipv6 link-local rejected", (await byokUrlError("http://[fe80::1]/v1")) !== null);
  // public https hostname should pass DNS check (needs network; tolerate failure as skip)
  try {
    const r = await byokUrlError("https://api.openai.com/v1");
    check("public https allowed", r === null, r ?? "");
  } catch { console.log("skip public DNS check — offline"); }
}

/* ---------- 4. web_fetch SSRF (direct fetch + redirects + private address classifier) ---------- */
{
  const { isPrivateAddress } = await import("../src/tools/netguard.ts");
  const { TOOLS } = await import("../src/tools/index.ts");
  const webFetch = TOOLS.find((t) => t.name === "web_fetch")!;
  const { createServer } = await import("node:http");

  // address classifier — v4, v4-mapped, NAT64, 6to4, unique-local, link-local, multicast
  const priv: [string, boolean][] = [
    ["127.0.0.1", true], ["10.1.2.3", true], ["172.16.0.1", true], ["192.168.1.1", true],
    ["169.254.169.254", true], ["100.64.0.1", true], ["0.0.0.0", true], ["224.0.0.1", true],
    ["::1", true], ["::", true], ["fd00::1", true], ["fe80::1", true], ["ff02::1", true],
    ["::ffff:127.0.0.1", true], ["::ffff:7f00:1", true], ["64:ff9b::a00:1", true], ["2002:7f00:1::", true],
    ["104.20.23.154", false], ["2606:4700:10::6814:179a", false], ["8.8.8.8", false],
  ];
  for (const [ip, want] of priv) check(`isPrivateAddress(${ip}) = ${want}`, isPrivateAddress(ip) === want);

  // live loopback + redirect servers: the tool must refuse to connect to either
  const internal = createServer((res2, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("INTERNAL-TOKEN"); });
  await new Promise<void>((r) => internal.listen(0, "127.0.0.1", () => r()));
  const p = (internal.address() as any).port;
  const edge = createServer((_q, res) => { res.writeHead(302, { location: `http://127.0.0.1:${p}/secret` }); res.end(); });
  await new Promise<void>((r) => edge.listen(0, "127.0.0.1", () => r()));
  const ePort = (edge.address() as any).port;

  const ctx: any = { cwd: process.cwd() };
  for (const url of [
    `http://127.0.0.1:${p}/admin`,
    `http://localhost:${p}/admin`,
    `http://0.0.0.0:${p}/admin`,
    `http://[::1]:${p}/admin`,
    `http://[::ffff:127.0.0.1]:${p}/admin`,
    "http://169.254.169.254/latest/meta-data/",
    `http://127.0.0.1:${ePort}/start`,
  ]) {
    const r = await webFetch.execute({ url, max_chars: 200 }, ctx);
    check(`web_fetch blocks ${url}`, r.ok === false && /blocked/.test(r.output), r.output.slice(0, 80));
  }
  internal.close();
  edge.close();

  // the escape hatch must stay inert without the explicit env flag
  const off = await webFetch.execute({ url: `http://127.0.0.1:${p}/x`, max_chars: 100 }, { ...ctx, _netAllowLocal: [`http://127.0.0.1:${p}`] });
  check("escape hatch inert without env flag", off.ok === false, off.output.slice(0, 80));
}

console.log(failures ? `\n${failures} FAILURES` : "\nAll security checks passed.");
process.exit(failures ? 1 : 0);
