import { createServer, type Server, type ServerResponse } from "node:http";
import { createReadStream, existsSync, statSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { DASHBOARD_HTML } from "./dashboard.ts";
import { VERSION } from "./update.ts";
import { loadSession } from "./session.ts";
import type { Checkpoint } from "./checkpoint.ts";
import { toolStats } from "./toolstats.ts";
import { OfficePreviewError, officePreviewErrorHtml, renderOfficePreview } from "./office-preview.ts";
import {
  adminAuthEnabled, validAdminToken, clearSessionCookie,
  handleGoogleStart, handleGoogleCallback, LOGIN_HTML,
  consumeLoginToken, adminSessionCookieValue,
} from "./adminauth.ts";

export interface WebApproval {
  id: number;
  cmd: string;
  resolve: (ok: boolean, all?: boolean) => void;
}

export interface WebQuestion {
  id: number;
  question: string;
  options?: string[];
  resolve: (answer: string | null) => void;
}

export interface WebTodo {
  text: string;
  done: boolean;
  active: boolean;
}

export interface McpServerInfo {
  /** Dashboard-safe summary; never includes configured headers, env values, or argv. */
  name: string;
  endpoint?: string;
  transport?: "stdio" | "http";
  disabled?: boolean;
  connected?: boolean;
  error?: string;
  tools?: number;
  toolNames?: string[];
  activated?: boolean;
}

export interface WebState {
  mode: "act" | "plan";
  provider: { id: string; name: string; model: string };
  providers: { id: string; name: string; model?: string; models?: string[]; baseUrl?: string; active: boolean; configured: boolean; keyRequired: boolean }[];
  mcp: McpServerInfo[];
  cwd?: string;
  sessionFile?: string | null;
  context?: { tokens: number; systemTokens: number; historyTokens: number; window: number; messages: number };
}

export interface McpAddInput {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface WebControl {
  getState(): WebState;
  setMode(mode: "act" | "plan"): void;
  setCwd?(path: string): Promise<{ ok: boolean; error?: string }>;
  setProvider(id: string, model?: string): Promise<{ ok: boolean; error?: string }>;
  configureProvider?(input: { id?: string; name?: string; baseUrl?: string; apiKey?: string; apiKeyCmd?: string; model?: string; contextWindow?: number }): Promise<{ ok: boolean; error?: string }>;
  listProviderModels?(baseUrl: string, apiKey?: string, providerId?: string): Promise<{ models: string[]; error?: string }>;
  addMcp(input: McpAddInput): Promise<{ ok: boolean; error?: string }>;
  removeMcp(name: string): Promise<{ ok: boolean; error?: string }>;
  toggleMcp?(name: string): Promise<{ ok: boolean; error?: string }>;
  getDiff?(): Promise<{ diff?: string; error?: string }>;
  undo?(): Promise<{ message?: string; error?: string }>;
  listCheckpoints?(): Checkpoint[];
  getUsage?(): { session: { input: number; output: number; costUsd: number | null; steps: number }; lifetime: { input: number; output: number; costUsd: number } | null };
  listSessions?(): { file: string; updatedAt: string; provider: string; model: string; cwd: string; turns: number; title?: string }[];
  newSession?(): void;
  loadSession?(file: string): Promise<{ ok: boolean; error?: string; history?: { role: string; content: string; images?: number }[] }>;
  deleteSession?(file: string): Promise<{ ok: boolean; error?: string }>;
  getHistory?(): { role: string; content: string; images?: number }[];
  addImage?(data: string, name: string): Promise<{ ok: boolean; count?: number; error?: string }>;
  compact?(): Promise<{ ok: boolean; before?: number; after?: number; error?: string }>;
  addTodo?(text: string): { todos: WebTodo[]; error?: string };
  toggleTodo?(index: number): { todos: WebTodo[]; error?: string };
  approveAll?(): void;
  listSkills?(): { name: string; scope: string; description: string; chars: number; selected?: boolean | null }[];
  setSkills?(names: string[]): { ok: boolean; selected?: string[]; skills?: { name: string; scope: string; description: string; chars: number; selected?: boolean | null }[]; error?: string };
  saveSkill?(input: { name: string; content: string; scope?: string }): Promise<{ ok: boolean; error?: string }>;
  removeSkill?(name: string): Promise<{ ok: boolean; error?: string }>;
  /** MiniMax H3 video generation (Colab). See src/video.ts. */
  videoJobs?(): import("./video.ts").VideoJob[];
  startVideo?(idea: string): Promise<{ job?: import("./video.ts").VideoJob; error?: string }>;
  videoServerStatus?(): Promise<import("./video.ts").H3ServerState>;
  startVideoServer?(): Promise<import("./video.ts").H3ServerState>;
  stopVideoServer?(): Promise<import("./video.ts").H3ServerState>;
}

export type WebEmit = (type: string, data: unknown) => void;

export interface WebBridge {
  server: Server;
  approvals: WebApproval[];
  /** Called for each user message; returns the agent's reply text.
   *  When the request asks for streaming, `emit` sends live agent events.
   *  `reasoning` is the per-message effort hint ("high"|"medium"|"low"|"none") from the chat composer. */
  onMessage: (text: string, emit?: WebEmit, signal?: AbortSignal, reasoning?: string) => Promise<{
    reply: string;
    error?: string;
    usage?: { input: number; output: number; cost: number | null };
    turnUsage?: { input: number; output: number; cost: number | null; steps: number; durationMs: number };
  }>;
  /** Push the current approval list to SSE subscribers — wire to makeWebApprover's onPending. */
  notifyApprovals?: () => void;
  close: () => void;
}


export function startWebServer(opts: {
  port: number;
  approvals: WebApproval[];
  questions?: WebQuestion[];
  onMessage: WebBridge["onMessage"];
  control?: WebControl;
}): WebBridge {
  const approvals = opts.approvals;
  const questions = opts.questions ?? [];
  const ctl = opts.control;
  // One agent turn at a time: concurrent turns would interleave writes to the shared session history.
  let busy = false;
  // SSE subscribers for live approval-list updates (replaces client-side polling).
  const approvalSubs = new Set<import("node:http").ServerResponse>();
  const approvalList = () => approvals.map((a) => ({ id: a.id, cmd: a.cmd }));
  const emitApprovals = () => {
    if (!approvalSubs.size) return;
    const data = `event: approvals\ndata: ${JSON.stringify(approvalList())}\n\n`;
    for (const s of approvalSubs) { try { s.write(data); } catch { approvalSubs.delete(s); } }
  };
  const dropApproval = (a: WebApproval) => {
    const i = approvals.indexOf(a);
    if (i >= 0) approvals.splice(i, 1);
    emitApprovals();
  };
  const denyAllApprovals = () => { for (const a of approvals.splice(0)) { emitApprovals(); a.resolve(false); } };
  const dropAllQuestions = () => { for (const q of questions.splice(0)) q.resolve(null); };
  // The in-flight turn's abort handle. A dropped SSE connection must NOT kill
  // the turn — only an explicit /api/stop does. Progress is persisted
  // incrementally, so a reconnecting client sees the finished work.
  let activeTurn: AbortController | null = null;
  // Turn re-attach: persistent /api/turn/stream watchers receive every frame of
  // the current turn; turnBuffer replays missed frames to clients that attach
  // mid-turn (e.g. after a browser refresh).
  const watchSinks = new Set<ServerResponse>();
  let turnBuffer: string[] = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // A path is inside the workspace only if BOTH the lexical path and the
    // symlink-resolved real path stay under the real workspace root —
    // otherwise a symlinked dir could expose files outside the workspace.
    const insideWorkspace = (abs: string, root: string): boolean => {
      if (!(abs === root || abs.startsWith(root + sep))) return false;
      try {
        const realRoot = realpathSync(root);
        const realAbs = realpathSync(abs);
        return realAbs === realRoot || realAbs.startsWith(realRoot + sep);
      } catch { return false; }
    };
    const readBody = async () => {
      try {
        let body = "";
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 8 * 1024 * 1024) { req.destroy(); return {}; }
          body += c;
        }
        return body ? JSON.parse(body) : {};
      } catch { return {}; }
    };
    const WEB_TOKEN = process.env.BROS_WEB_TOKEN;
    // Trust "local" only when ALL of: loopback socket peer, localhost-style Host,
    // and no proxy headers. A tunnel/proxy forwards from 127.0.0.1 but always
    // carries cf-*/x-forwarded-* headers and a public Host — those must auth.
    const hostHeader = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    const localHost = ["localhost", "127.0.0.1", "::1"].includes(hostHeader);
    const localSock = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
    const viaProxy = !!(req.headers["cf-ray"] || req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["forwarded"]);
    const cookieVal = (name: string) => {
      for (const part of (req.headers.cookie ?? "").split(";")) {
        const [k, ...rest] = part.trim().split("=");
        if (k === name) return decodeURIComponent(rest.join("="));
      }
      return undefined;
    };
    const googleAuth = adminAuthEnabled();

    // OAuth handshake + login page are reachable without auth.
    if (googleAuth && req.method === "GET" && url.pathname === "/auth/google") return handleGoogleStart(req, res);
    if (googleAuth && req.method === "GET" && url.pathname === "/auth/google/callback") return handleGoogleCallback(req, res, url);
    // OAuth completion: same-origin page exchanges the one-time token for the
    // session cookie via fetch — reliable where cross-site Set-Cookie is dropped.
    if (googleAuth && req.method === "GET" && url.pathname === "/auth/complete") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(`<!DOCTYPE html><html><body style="background:#080d1c;color:#eef2ff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div>Signing you in…</div><script>
const gt=new URLSearchParams(location.search).get('gt');
fetch('/api/admin-login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({gt})})
.then(r=>r.json()).then(d=>{location.href=d.ok?'/':'/login?error=session+failed'}).catch(()=>{location.href='/login?error=session+failed'});
</script></body></html>`);
    }
    if (googleAuth && req.method === "POST" && url.pathname === "/api/admin-login") {
      const body = await readBody();
      const gt = typeof body.gt === "string" ? body.gt : "";
      if (!consumeLoginToken(gt)) return json(403, { ok: false, error: "invalid or expired login token" });
      res.writeHead(200, { "content-type": "application/json", "set-cookie": adminSessionCookieValue() });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === "GET" && url.pathname === "/login") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(LOGIN_HTML);
    }

    let authorized = localSock && localHost && !viaProxy;
    if (!authorized) {
      const cookieToken = cookieVal("brosai_token") ?? "";
      const provided = req.headers["x-bros-token"] ?? url.searchParams.get("token") ?? cookieToken;
      if (WEB_TOKEN && provided === WEB_TOKEN) authorized = true;
      else if (googleAuth) {
        const ac = cookieVal("brosai_admin");
        if (ac && !validAdminToken(ac)) console.error("[web] brosai_admin cookie present but invalid");
        if (validAdminToken(ac)) authorized = true;
      }
    }
    if (!authorized) {
      // Browser page loads get the login screen; API calls get a JSON 401.
      if (googleAuth && req.method === "GET" && (url.pathname === "/" || url.pathname === "" )) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(LOGIN_HTML);
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    // CSRF defense-in-depth: mutating requests must be same-origin JSON.
    // SameSite=Strict cookies already block classic CSRF, but a state-changing
    // POST with a foreign Origin (or missing JSON content-type) is rejected.
    if (req.method !== "GET" && req.method !== "HEAD" && url.pathname.startsWith("/api/")) {
      const origin = req.headers.origin;
      if (origin) {
        try {
          // Compare full host:port on both sides — Origin includes the port.
          if (new URL(origin).host !== (req.headers.host ?? "")) {
            return json(403, { error: "cross-origin request rejected" });
          }
        } catch { return json(403, { error: "bad origin" }); }
      }
      // JSON content-type required only when a body is actually sent —
      // bodiless action POSTs (/api/stop, /api/compact, /api/undo) carry none.
      const hasBody = req.headers["transfer-encoding"] != null ||
        (req.headers["content-length"] != null && req.headers["content-length"] !== "0");
      const ct = String(req.headers["content-type"] ?? "");
      if (req.method === "POST" && hasBody && !ct.includes("application/json")) {
        return json(415, { error: "content-type must be application/json" });
      }
    }
    // Token via query param on a page load: persist as cookie and strip it from the URL.
    // Always redirect — a stale cookie must be overwritten, not kept.
    if (WEB_TOKEN && req.method === "GET" && url.pathname === "/" && url.searchParams.get("token") === WEB_TOKEN) {
      res.writeHead(302, {
        location: url.pathname,
        "set-cookie": `brosai_token=${encodeURIComponent(WEB_TOKEN)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
      });
      res.end();
      return;
    }
    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(DASHBOARD_HTML.replaceAll("__BROSAI_VERSION__", VERSION).replace("__BROSAI_HOME__", "false"));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/ping") return json(200, { ok: true });
      if (req.method === "POST" && url.pathname === "/api/logout") {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": [clearSessionCookie(), `brosai_token=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`] });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.method === "GET" && url.pathname === "/api/office-preview") {
        const rel = url.searchParams.get("path") ?? "";
        const cwd = ctl?.getState?.().cwd;
        const root = cwd ? resolve(cwd) : "";
        const abs = rel && root ? resolve(root, rel) : "";
        if (!abs || !root || !insideWorkspace(abs, root) || !existsSync(abs) || !statSync(abs).isFile()) {
          return json(404, { error: "not found" });
        }
        const filename = abs.split(/[\\/]/).pop() ?? "Office file";
        const headers = {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "private, no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
          "x-content-type-options": "nosniff",
        };
        try {
          const stat = statSync(abs);
          if (stat.size > 25 * 1024 * 1024) throw new OfficePreviewError("Office file is too large to preview.");
          res.writeHead(200, headers);
          return res.end(renderOfficePreview(filename, readFileSync(abs)));
        } catch (error) {
          const status = error instanceof OfficePreviewError ? 415 : 500;
          res.writeHead(status, headers);
          return res.end(officePreviewErrorHtml(filename, error instanceof Error ? error.message : "Could not preview Office file."));
        }
      }
      if (req.method === "GET" && url.pathname === "/api/file") {
        const rel = url.searchParams.get("path") ?? "";
        const cwd = ctl?.getState?.().cwd;
        const root = cwd ? resolve(cwd) : "";
        const abs = rel && root ? resolve(root, rel) : "";
        const inline: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".pdf": "application/pdf", ".avif": "image/avif", ".html": "text/html", ".htm": "text/html", ".mp4": "video/mp4", ".webm": "video/webm" };
        const download = url.searchParams.get("download") === "1";
        const mime = inline[extname(abs).toLowerCase()] ?? (download ? "application/octet-stream" : undefined);
        const inside = abs && root && insideWorkspace(abs, root);
        if (!inside || !mime || !existsSync(abs) || !statSync(abs).isFile()) return json(404, { error: "not found" });
        const headers: Record<string, string> = { "content-type": mime, "cache-control": "no-cache" };
        if (download) headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(abs.split(/[\\/]/).pop() ?? "file")}`;
        res.writeHead(200, headers);
        createReadStream(abs).pipe(res);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/filetext") {
        const rel = url.searchParams.get("path") ?? "";
        const cwd = ctl?.getState?.().cwd;
        const root = cwd ? resolve(cwd) : "";
        const abs = rel && root ? resolve(root, rel) : "";
        const inside = abs && root && insideWorkspace(abs, root);
        if (!inside || !existsSync(abs) || !statSync(abs).isFile()) return json(404, { error: "not found" });
        const st = statSync(abs);
        if (st.size > 2_000_000) return json(413, { error: "file too large to preview" });
        const buf = readFileSync(abs);
        if (buf.subarray(0, 8192).includes(0)) return json(415, { error: "binary file — use download" });
        const content = buf.toString("utf8");
        const truncated = content.length > 400_000;
        return json(200, { path: rel, content: truncated ? content.slice(0, 400_000) : content, truncated, size: st.size });
      }
      if (req.method === "GET" && url.pathname === "/api/files") {
        const cwd = ctl?.getState?.().cwd;
        const root = cwd ? resolve(cwd) : "";
        if (!root || !existsSync(root)) return json(200, { files: [] });
        const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", ".cache", ".turbo", "vendor", "target", "__pycache__", ".venv", "venv", ".idea", ".vscode", "out", "coverage"]);
        const IMG = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif", ".ico"]);
        const files: { p: string; s: number; m: number; k: string }[] = [];
        const walk = (dir: string, depth: number) => {
          if (depth > 10 || files.length >= 5000) return;
          let ents: import("node:fs").Dirent[];
          try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of ents) {
            if (files.length >= 5000) return;
            const abs = join(dir, e.name);
            if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".git")) walk(abs, depth + 1); continue; }
            if (!e.isFile()) continue;
            try {
              const st = statSync(abs);
              const ext = extname(e.name).toLowerCase();
              files.push({ p: relative(root, abs).split(sep).join("/"), s: st.size, m: Math.round(st.mtimeMs), k: IMG.has(ext) ? "img" : ext === ".pdf" ? "pdf" : "file" });
            } catch {}
          }
        };
        walk(root, 0);
        files.sort((a, b) => b.m - a.m);
        return json(200, { files });
      }
      if (req.method === "GET" && url.pathname === "/api/approvals") {
        return json(200, approvalList());
      }
      if (req.method === "GET" && url.pathname === "/api/approvals/stream") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
        approvalSubs.add(res);
        res.write(`event: approvals\ndata: ${JSON.stringify(approvalList())}\n\n`);
        const hb = setInterval(() => { try { res.write(": hb\n\n"); } catch {} }, 20_000);
        res.on("close", () => { clearInterval(hb); approvalSubs.delete(res); });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/questions") {
        return json(200, questions.map((q) => ({ id: q.id, question: q.question, options: q.options ?? [] })));
      }
      if (req.method === "POST" && url.pathname === "/api/question") {
        const { id, answer, skip } = await readBody();
        const q = questions.find((x) => x.id === id);
        if (q) { questions.splice(questions.indexOf(q), 1); q.resolve(skip ? null : String(answer ?? "").slice(0, 4000) || null); }
        return json(200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/toolstats") {
        return json(200, { tools: toolStats(20) });
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        const auth = localHost ? "local" : validAdminToken(cookieVal("brosai_admin")) ? "google" : "token";
        return json(200, { ...(ctl ? ctl.getState() : { mode: "act", provider: null, providers: [], mcp: [] }), auth });
      }
      if (req.method === "GET" && url.pathname === "/api/diff" && ctl?.getDiff) {
        return json(200, await ctl.getDiff());
      }
      if (req.method === "GET" && url.pathname === "/api/checkpoints" && ctl?.listCheckpoints) {
        return json(200, { checkpoints: ctl.listCheckpoints() });
      }
      if (req.method === "GET" && url.pathname === "/api/usage" && ctl?.getUsage) {
        return json(200, ctl.getUsage());
      }
      if (req.method === "POST" && url.pathname === "/api/undo" && ctl?.undo) {
        if (busy) return json(409, { error: "agent is busy; stop the current turn first" });
        return json(200, await ctl.undo());
      }
      if (req.method === "GET" && url.pathname === "/api/sessions" && ctl?.listSessions) {
        return json(200, { sessions: ctl.listSessions() });
      }
      if (req.method === "POST" && url.pathname === "/api/session" && ctl) {
        const { action, file } = await readBody();
        if (busy) return json(409, { error: "agent is busy; stop the current turn first" });
        if (action === "new") { ctl.newSession?.(); return json(200, { ok: true }); }
        if (action === "delete" && file && ctl.deleteSession) {
          return json(200, await ctl.deleteSession(String(file)));
        }
        if (action === "load" && file) {
          if (!ctl.loadSession) return json(400, { error: "session loading unavailable" });
          return json(200, await ctl.loadSession(String(file)));
        }
        return json(400, { error: "action must be new or load" });
      }
      if (req.method === "GET" && url.pathname === "/api/history" && ctl?.getHistory) {
        return json(200, { history: ctl.getHistory() });
      }
      // Read-only session preview — safe while the agent is busy (unlike
      // POST /api/session load, which swaps the active session's history).
      if (req.method === "GET" && url.pathname === "/api/session/history") {
        const file = url.searchParams.get("file") ?? "";
        if (!file || file.includes("..") || /[/\\]/.test(file)) return json(400, { error: "invalid file" });
        const saved = loadSession(file);
        if (!saved) return json(404, { error: "session not found" });
        const history = saved.history
          .filter((m) => m.role === "user" || (m.role === "assistant" && m.content))
          .map((m) => ({ role: m.role, content: m.content ?? "", images: m.images?.length ?? 0 }));
        return json(200, { ok: true, history, provider: saved.provider, model: saved.model });
      }
      if (req.method === "GET" && url.pathname === "/api/skills" && ctl?.listSkills) {
        return json(200, { skills: ctl.listSkills() });
      }
      if (req.method === "POST" && url.pathname === "/api/skills/activate" && ctl) {
        const { names } = await readBody();
        if (!Array.isArray(names)) return json(400, { error: "names array required (empty array clears the selection)" });
        return json(200, ctl.setSkills!(names.map((n) => String(n))));
      }
      if (req.method === "POST" && url.pathname === "/api/skill" && ctl?.saveSkill) {
        const { name, content, scope } = await readBody();
        if (!name || !content) return json(400, { error: "name and content required" });
        return json(200, await ctl.saveSkill({ name: String(name), content: String(content), scope: scope ? String(scope) : undefined }));
      }
      if (req.method === "POST" && url.pathname === "/api/skill/rm" && ctl?.removeSkill) {
        const { name } = await readBody();
        if (!name) return json(400, { error: "name required" });
        return json(200, await ctl.removeSkill(String(name)));
      }
      if (req.method === "POST" && url.pathname === "/api/image" && ctl?.addImage) {
        const { data, name } = await readBody();
        if (!data) return json(400, { error: "data required" });
        return json(200, await ctl.addImage(String(data), String(name ?? "image")));
      }
      if (req.method === "POST" && url.pathname === "/api/cwd" && ctl?.setCwd) {
        const { path } = await readBody();
        if (!path || typeof path !== "string") return json(400, { error: "path required" });
        return json(200, await ctl.setCwd(path.slice(0, 1000)));
      }
      if (req.method === "POST" && url.pathname === "/api/mode" && ctl) {
        const { mode } = await readBody();
        if (mode !== "act" && mode !== "plan") return json(400, { error: "mode must be act or plan" });
        ctl.setMode(mode);
        return json(200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/provider" && ctl) {
        const { id, model } = await readBody();
        if (!id) return json(400, { error: "id required" });
        return json(200, await ctl.setProvider(String(id), model ? String(model) : undefined));
      }
      if (req.method === "POST" && url.pathname === "/api/provider/configure" && ctl?.configureProvider) {
        return json(200, await ctl.configureProvider(await readBody()));
      }
      if (req.method === "POST" && url.pathname === "/api/provider/models" && ctl?.listProviderModels) {
        const { baseUrl, apiKey, providerId } = await readBody();
        if (!baseUrl || !String(baseUrl).trim()) return json(400, { error: "baseUrl required" });
        return json(200, await ctl.listProviderModels(String(baseUrl).trim(), apiKey ? String(apiKey) : undefined, providerId ? String(providerId) : undefined));
      }
      if (req.method === "POST" && url.pathname === "/api/mcp/add" && ctl) {
        const input = await readBody();
        if (!input?.name) return json(400, { error: "name required" });
        return json(200, await ctl.addMcp(input));
      }
      if (req.method === "POST" && url.pathname === "/api/mcp/remove" && ctl) {
        const { name } = await readBody();
        if (!name) return json(400, { error: "name required" });
        return json(200, await ctl.removeMcp(String(name)));
      }
      if (req.method === "POST" && url.pathname === "/api/mcp/toggle" && ctl?.toggleMcp) {
        const { name } = await readBody();
        if (!name) return json(400, { error: "name required" });
        return json(200, await ctl.toggleMcp(String(name)));
      }
      if (req.method === "POST" && url.pathname === "/api/compact" && ctl?.compact) {
        return json(200, await ctl.compact());
      }
      if (req.method === "GET" && url.pathname === "/api/video/jobs" && ctl?.videoJobs) {
        return json(200, { jobs: ctl.videoJobs() });
      }
      if (req.method === "POST" && url.pathname === "/api/video/generate" && ctl?.startVideo) {
        const { idea } = await readBody();
        if (!idea || typeof idea !== "string" || !idea.trim()) return json(400, { error: "idea required" });
        return json(200, await ctl.startVideo(idea.trim().slice(0, 2000)));
      }
      if (req.method === "GET" && url.pathname === "/api/video/server" && ctl?.videoServerStatus) {
        return json(200, await ctl.videoServerStatus());
      }
      if (req.method === "POST" && url.pathname === "/api/video/server/start" && ctl?.startVideoServer) {
        return json(200, await ctl.startVideoServer());
      }
      if (req.method === "POST" && url.pathname === "/api/video/server/stop" && ctl?.stopVideoServer) {
        return json(200, await ctl.stopVideoServer());
      }
      if (req.method === "GET" && url.pathname === "/api/video/stream") {
        // SSE: replay current jobs, then push updates as the job progresses.
        const { subscribeVideoJobs, listVideoJobs } = await import("./video.ts");
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        const send = (j: unknown) => { try { res.write(`event: job\ndata: ${JSON.stringify(j)}\n\n`); } catch {} };
        for (const j of listVideoJobs()) send(j);
        const unsub = subscribeVideoJobs(send);
        res.on("close", unsub);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/todo/add" && ctl?.addTodo) {
        const { text } = await readBody();
        if (!text?.trim()) return json(400, { error: "text required" });
        return json(200, ctl.addTodo(String(text).slice(0, 300)));
      }
      if (req.method === "POST" && url.pathname === "/api/todo/toggle" && ctl?.toggleTodo) {
        const { index } = await readBody();
        return json(200, ctl.toggleTodo(Number(index)));
      }
      if (req.method === "GET" && url.pathname === "/api/turn/stream") {
        // Persistent turn watcher: replays the in-flight turn's buffered frames,
        // then receives every subsequent turn's frames live. Survives refreshes.
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.on("close", () => watchSinks.delete(res));
        if (activeTurn) for (const f of turnBuffer) { try { res.write(f); } catch { return; } }
        watchSinks.add(res);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/stop") {
        activeTurn?.abort();
        return json(200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/approve-all" && ctl?.approveAll) {
        ctl.approveAll();
        for (const a of approvals.splice(0)) a.resolve(true);
        emitApprovals();
        return json(200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/approve") {
        const { id, ok, all } = await readBody();
        const a = approvals.find((x) => x.id === id);
        if (a) { dropApproval(a); a.resolve(Boolean(ok), Boolean(all)); }
        return json(200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/message") {
        const { text, stream, reasoning } = await readBody();
        if (!text?.trim()) return json(400, { error: "empty message" });
        const effort = ["high", "medium", "low", "none"].includes(String(reasoning)) ? String(reasoning) : undefined;
        if (busy) {
          if (!stream) return json(409, { reply: "", error: "Agent is busy with another request" });
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          res.write(`event: error\ndata: ${JSON.stringify({ error: "Agent is busy with another request" })}\n\n`);
          res.end();
          return;
        }
        if (stream) {
          const ac = new AbortController();
          // Abort (via /api/stop) must release any approval/question the agent
          // is waiting on, or the turn hangs forever.
          ac.signal.addEventListener("abort", () => { denyAllApprovals(); dropAllQuestions(); }, { once: true });
          activeTurn = ac;
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          // Frames are buffered (for mid-turn reattach) and fanned out to the
          // POST sender plus every /api/turn/stream watcher.
          turnBuffer = [];
          const histStart = (() => { try { return (ctl?.getHistory?.() ?? []).length + 1; } catch { return undefined; } })();
          const emit: WebEmit = (type, data) => {
            const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
            turnBuffer.push(frame);
            if (turnBuffer.length > 4000) turnBuffer.splice(0, turnBuffer.length - 4000);
            for (const s of watchSinks) { try { s.write(frame); } catch { watchSinks.delete(s); } }
            try { res.write(frame); } catch {}
          };
          emit("start", { ts: Date.now(), ...(histStart != null ? { historyStart: histStart } : {}) });
          // SSE comment heartbeat: keeps bytes flowing during long model prefills so
          // reverse proxies (e.g. Cloudflare's ~100s read timeout) don't kill the stream.
          const hb = setInterval(() => { try { res.write(": hb\n\n"); } catch {} }, 20_000);
          busy = true;
          try {
            const r = await opts.onMessage(String(text).slice(0, 20_000), emit, ac.signal, effort);
            emit(r.error ? "error" : "done", r.error ? { error: r.error, turnUsage: r.turnUsage } : { reply: r.reply, aborted: ac.signal.aborted, usage: r.usage, turnUsage: r.turnUsage });
          } catch (e) {
            emit("error", { error: e instanceof Error ? e.message : String(e) });
          } finally {
            busy = false;
            if (activeTurn === ac) activeTurn = null;
            clearInterval(hb);
            turnBuffer = []; // turn over — late attachers see idle, not a replay
          }
          res.end();
          return;
        }
        busy = true;
        try {
          const r = await opts.onMessage(String(text).slice(0, 20_000), undefined, undefined, effort);
          return json(200, r);
        } catch (e) {
          return json(200, { reply: "", error: e instanceof Error ? e.message : String(e) });
        } finally {
          busy = false;
        }
      }
      json(404, { error: "not found" });
    } catch (e) {
      json(500, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  server.listen(opts.port, "127.0.0.1");
  return {
    server,
    approvals,
    onMessage: opts.onMessage,
    /** Push the current approval list to SSE subscribers — wire to makeWebApprover's onPending. */
    notifyApprovals: emitApprovals,
    close: () => server.close(),
  };
}

/** Asker that queues questions for the web UI; resolves null when skipped or the stream aborts. */
export function makeWebAsker(questions: WebQuestion[]) {
  let nextId = 1;
  return (q: { question: string; options?: string[] }) =>
    new Promise<string | null>((resolve) => {
      const id = nextId++;
      const entry: WebQuestion = { id, question: q.question.slice(0, 1000), options: q.options?.slice(0, 8), resolve };
      questions.push(entry);
      // Auto-skip after 5 min — same as Telegram — so a turn can't hang on a
      // question whose client disconnected and never came back.
      setTimeout(() => {
        const i = questions.indexOf(entry);
        if (i >= 0) { questions.splice(i, 1); resolve(null); }
      }, 5 * 60_000).unref();
    });
}

/** Approver that queues requests for the web UI instead of prompting on a TTY. */
export function makeWebApprover(approvals: WebApproval[], state: { all: boolean }, autoApprove?: (cmd: string) => boolean, onPending?: () => void) {
  let nextId = 1; // monotonic: a stale click on an old id can never approve a newer command
  return (cmd: string) =>
    new Promise<{ ok: boolean; all?: boolean }>((resolve) => {
      if (state.all || autoApprove?.(cmd)) return resolve({ ok: true, all: !!state.all });
      const id = nextId++;
      const entry: WebApproval = {
        id,
        cmd,
        resolve: (ok, all) => {
          clearTimeout(timer);
          if (all) state.all = true;
          resolve({ ok, all });
        },
      };
      approvals.push(entry);
      // Auto-deny after 5 min — same as Telegram — so a turn can't hang on an
      // approval whose client disconnected and never came back.
      const timer = setTimeout(() => {
        const i = approvals.indexOf(entry);
        if (i >= 0) { approvals.splice(i, 1); onPending?.(); entry.resolve(false); }
      }, 5 * 60_000);
      timer.unref();
      onPending?.();
    }).then((r) => r.ok);
}
