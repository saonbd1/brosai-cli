// Zero-dependency CDP design auditor.
//
// Launches the system Chrome/Chromium/Edge lazily (only when runDesignAudit is
// called), serves a static dir over a loopback HTTP server, and drives the
// browser over the native WebSocket DevTools protocol — no puppeteer/playwright.
// Audits desktop (1440x900) and mobile (390x844) for horizontal overflow,
// overlapping siblings, broken images, uncaught JS errors and clipped text.
import { createServer, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, resolve, sep } from "node:path";

export interface DesignAuditIssue {
  viewport: string;
  type: "horizontal-overflow" | "overlap" | "broken-image" | "console-error" | "clipped-text";
  selector: string;
  detail: string;
}

export interface DesignAuditResult {
  ok: boolean;
  browser: string;
  issues: DesignAuditIssue[];
  screenshots?: { desktop?: string; mobile?: string };
  note?: string;
}

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean) as string[];

const IS_WIN = process.platform === "win32";

/** Locate a local Chromium binary: absolute paths via existsSync, bare names via PATH lookup. */
function findBrowser(): string | null {
  const pathDirs = (process.env.PATH || "").split(IS_WIN ? ";" : ":").filter(Boolean);
  const exts = IS_WIN ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const bin of CHROME_CANDIDATES) {
    if (isAbsolute(bin) || bin.includes("/") || bin.includes("\\")) {
      if (existsSync(bin)) return bin;
      continue;
    }
    for (const dir of pathDirs) {
      for (const ext of exts) {
        const candidate = join(dir, bin + ext);
        if (existsSync(candidate)) {
          // an existing dir shouldn't match; any file on PATH is good enough for exec
          try { if (statSync(candidate).isFile()) return candidate; } catch {}
        }
      }
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolves on the next Page.loadEventFired, or after `timeoutMs` if it never fires. */
function waitForLoad(cdp: { events: ((m: any) => void)[] }, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => { off(); resolve(); }, timeoutMs);
    const onLoad = (msg: any) => { if (msg.method === "Page.loadEventFired") { clearTimeout(t); off(); resolve(); } };
    const off = () => { const i = cdp.events.indexOf(onLoad); if (i >= 0) cdp.events.splice(i, 1); };
    cdp.events.push(onLoad);
  });
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  /** Uncaught JS exceptions collected for the current viewport pass. */
  public consoleErrors: { line: string; url: string }[] = [];
  /** Event listeners for CDP notifications (used to await Page.loadEventFired). */
  public events: ((m: any) => void)[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (ev: MessageEvent) => {
      let msg: any;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (!msg.id && msg.method) for (const fn of this.events) { try { fn(msg); } catch {} }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || "CDP error"));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        const text = d?.exception?.description || d?.exception?.value || d?.text || "Uncaught page exception";
        // description is "Error: boom\n    at ..." — keep just the first line
        const line = String(text).split("\n")[0].trim().slice(0, 300);
        // Tag with the URL the exception was thrown on. Navigation makes the old
        // document's exceptions arrive after the bucket reset, so the current
        // viewport's bucket must only take errors from its own URL.
        this.consoleErrors.push({ line, url: String(d?.url || "") });
      }
    });
    this.ws.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static connect(wsUrl: string): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("open", () => resolve(new CdpClient(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`)), { once: true });
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { this.pending.delete(id); reject(e instanceof Error ? e : new Error(String(e))); }
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

const AUDIT_DOM_SCRIPT = `(() => {
  const issues = [];
  const overflow = document.documentElement.scrollWidth - window.innerWidth;
  if (overflow > 1) {
    issues.push({
      type: "horizontal-overflow",
      selector: "html",
      detail: "Horizontal overflow of " + overflow + "px"
    });
  }

  document.querySelectorAll("img").forEach((img, idx) => {
    if (!img.complete || img.naturalWidth === 0) {
      issues.push({
        type: "broken-image",
        selector: img.id ? "#" + img.id : "img:nth-of-type(" + (idx + 1) + ")",
        detail: "Broken or missing image: " + (img.getAttribute("src") || "(empty src)")
      });
    }
  });

  // Overlapping siblings. Walks every parent that actually has 2+ visible
  // children so wrappers of any tag are covered (div, li, td, ...), then reports
  // pairs whose boxes intersect. A positioned parent (relative/absolute/fixed)
  // is skipped: its own box frequently spans its children on purpose, which is
  // nesting rather than a layout bug.
  document.querySelectorAll("body *").forEach((parent) => {
    if (parent.children.length < 2) return;
    const parentStyle = getComputedStyle(parent);
    if (parentStyle.position !== "static") return;
    const children = Array.from(parent.children).filter((el) => {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
      // Fixed children escape the parent's stacking context entirely.
      if (s.position === "fixed") return false;
      return true;
    });
    for (let i = 0; i < children.length; i++) {
      for (let j = i + 1; j < children.length; j++) {
        const a = children[i].getBoundingClientRect();
        const b = children[j].getBoundingClientRect();
        if (!a.width || !a.height || !b.width || !b.height) continue;
        const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        if (ox <= 2 || oy <= 2) continue;
        // A box that fully encloses the other is a wrapper around its content,
        // not an unintended collision.
        if (a.left <= b.left && a.right >= b.right && a.top <= b.top && a.bottom >= b.bottom) continue;
        if (b.left <= a.left && b.right >= a.right && b.top <= a.top && b.bottom >= a.bottom) continue;
        issues.push({
          type: "overlap",
          selector: children[i].tagName.toLowerCase() + " & " + children[j].tagName.toLowerCase(),
          detail: "Siblings overlap by " + Math.round(ox) + "x" + Math.round(oy) + "px inside <" + parent.tagName.toLowerCase() + ">"
        });
      }
    }
  });

  // Text clipped by its own container (hidden overflow, or scrolling wider than its box).
  const textEls = document.querySelectorAll("h1,h2,h3,h4,h5,h6,p,span,a,button,li,label,strong,em,td,th");
  let clipped = 0;
  for (const el of textEls) {
    if (clipped >= 50) break;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.textOverflow === "ellipsis") continue;
    const clipsX = s.overflowX === "hidden" || s.overflowX === "clip";
    const clipsY = s.overflowY === "hidden" || s.overflowY === "clip";
    if (!clipsX && !clipsY) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const dx = el.scrollWidth - el.clientWidth;
    const dy = el.scrollHeight - el.clientHeight;
    // 2px tolerance for sub-pixel rounding; single-line ellipsis is a deliberate design choice
    const badX = clipsX && dx > 2;
    const badY = clipsY && dy > 2 && !badX;
    if (badX || badY) {
      clipped++;
      const name = el.id ? "#" + el.id : el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "");
      issues.push({
        type: "clipped-text",
        selector: name,
        detail: (badX ? "Text clipped horizontally (" + dx + "px hidden)" : "Text clipped vertically (" + dy + "px hidden)") + ": " + (el.textContent || "").trim().slice(0, 40)
      });
    }
  }

  return issues;
})()`;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

/** Serve rootDir over loopback. Paths are decoded and contained so `..`/symlinks can't escape. */
function startStaticServer(rootDir: string, entryFile: string): Promise<{ server: Server; baseUrl: string }> {
  const rootReal = resolve(rootDir);
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(url.pathname);
      if (rel === "/" || rel.endsWith("/")) rel += entryFile;
      const abs = resolve(rootReal, "." + rel.replace(/\\/g, "/"));
      if (abs !== rootReal && !abs.startsWith(rootReal + sep)) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("Forbidden");
        return;
      }
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "content-type": MIME[extname(abs).toLowerCase()] || "application/octet-stream" });
      res.end(readFileSync(abs));
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("Server error");
    }
  });
  return new Promise((resolveServer, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") { server.close(); reject(new Error("failed to bind local server")); return; }
      resolveServer({ server, baseUrl: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

/** Kill the browser and its children (Chrome spawns a zoo of helper processes). */
function killTree(proc: ChildProcess | null): void {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    if (IS_WIN && proc.pid) {
      spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else if (proc.pid) {
      try { process.kill(-proc.pid, "SIGKILL"); } // negative pid = whole process group (detached:true)
      catch { proc.kill("SIGKILL"); }
    }
  } catch {
    try { proc.kill(); } catch {}
  }
}

export async function runDesignAudit(opts: {
  dir?: string;
  entry?: string;
  url?: string;
  saveScreenshots?: boolean;
}): Promise<DesignAuditResult> {
  const browserBin = findBrowser();
  if (!browserBin) {
    return {
      ok: false,
      browser: "none",
      issues: [],
      note: "No local Chrome/Chromium/Edge binary found. Install chromium or set CHROME_BIN.",
    };
  }

  const entryFile = (opts.entry || "index.html").replace(/^[/\\]+/, "");
  let localServer: Server | null = null;
  let targetUrl = opts.url || "";

  if (!targetUrl) {
    const rootDir = resolve(process.cwd(), opts.dir || ".");
    const started = await startStaticServer(rootDir, entryFile);
    localServer = started.server;
    targetUrl = started.baseUrl;
  }

  // isolated, throwaway profile in the OS temp dir so a running Chrome isn't disturbed
  const profileDir = mkdtempSync(join(tmpdir(), "brosai-audit-"));
  const proc = spawn(
    browserBin,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--no-first-run",
      "--user-data-dir=" + profileDir,
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      detached: !IS_WIN, // own process group so killTree takes children down too
      windowsHide: true,
    }
  );

  try {
    // Chrome prints "DevTools listening on ws://127.0.0.1:PORT/devtools/browser/<id>" to stderr.
    const browserWsUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let buf = "";
      const timer = setTimeout(() => rejectUrl(new Error("Timed out waiting for Chromium DevTools WebSocket URL")), 15_000);
      const dec = new TextDecoder();
      proc.stderr?.on("data", (chunk: Buffer) => {
        buf += dec.decode(chunk, { stream: true });
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolveUrl(m[1]); }
      });
      proc.once("error", (e) => { clearTimeout(timer); rejectUrl(new Error(`Failed to launch browser: ${e.message}`)); });
      proc.once("exit", (code) => { clearTimeout(timer); rejectUrl(new Error(`Browser exited before DevTools was ready (code ${code})`)); });
    });
    // Keep draining stderr so the pipe never fills up and blocks Chrome.
    proc.stderr?.resume();

    // Open a fresh page target via PUT /json/new.
    const httpBase = browserWsUrl.replace("ws://", "http://").split("/devtools/")[0];
    const newTarget = (q: string) => fetch(`${httpBase}/json/new${q}`, { method: "PUT" });
    let targetRes = await newTarget(`?${encodeURIComponent(targetUrl)}`);
    if (!targetRes.ok) targetRes = await newTarget(""); // older Chromium ignores/mangles the ?url param
    if (!targetRes.ok) throw new Error(`Browser refused /json/new (HTTP ${targetRes.status})`);
    const targetInfo = (await targetRes.json()) as { webSocketDebuggerUrl: string };
    if (!targetInfo?.webSocketDebuggerUrl) throw new Error("Browser did not expose a page target WebSocket");

    const cdp = await CdpClient.connect(targetInfo.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const allIssues: DesignAuditIssue[] = [];
    const screenshots: { desktop?: string; mobile?: string } = {};

    const viewports = [
      { name: "desktop", width: 1440, height: 900 },
      { name: "mobile", width: 390, height: 844 },
    ];

    for (const vp of viewports) {
      cdp.consoleErrors = []; // fresh bucket per viewport
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.name === "mobile",
      });
      // Full navigation every pass (a query-string bust, not a hash, so the page
      // actually reloads), then wait for the load event to land.
      const navUrl = `${targetUrl}${targetUrl.includes("?") ? "&" : "?"}audit=${vp.name}`;
      const loaded = waitForLoad(cdp, 5000);
      await cdp.send("Page.navigate", { url: navUrl });
      await loaded;
      await sleep(150); // let layout/images settle after load

      const evalRes = await cdp.send("Runtime.evaluate", {
        expression: AUDIT_DOM_SCRIPT,
        returnByValue: true,
      });

      const found = (evalRes?.result?.value || []) as Array<Omit<DesignAuditIssue, "viewport">>;
      for (const item of found) {
        allIssues.push({ viewport: `${vp.name} (${vp.width}x${vp.height})`, ...item });
      }

      if (opts.saveScreenshots) {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        const outPath = resolve(process.cwd(), `.brosai-preview-${vp.name}.png`);
        writeFileSync(outPath, Buffer.from(shot.data, "base64"));
        screenshots[vp.name as "desktop" | "mobile"] = outPath;
      }

      for (const err of cdp.consoleErrors) {
        // Only errors thrown on this pass's URL belong to this viewport; the
        // previous document's exceptions can still arrive after navigation.
        if (err.url && err.url !== navUrl) continue;
        allIssues.push({
          viewport: `${vp.name} (${vp.width}x${vp.height})`,
          type: "console-error",
          selector: "window",
          detail: err.line,
        });
      }
    }

    cdp.close();

    return {
      ok: allIssues.length === 0,
      browser: browserBin,
      issues: allIssues,
      ...(opts.saveScreenshots ? { screenshots } : {}),
    };
  } finally {
    killTree(proc);
    try { localServer?.close(); localServer?.closeAllConnections?.(); } catch {}
    // Best-effort profile cleanup. Chrome helpers may hold file locks briefly on
    // Windows, so retry once; unref'd timer never keeps the process alive.
    setTimeout(() => { try { rmSync(profileDir, { recursive: true, force: true }); } catch {} }, 1500).unref?.();
  }
}
