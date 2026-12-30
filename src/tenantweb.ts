/**
 * Tenant dashboard server (`brosai public` companion, default port 8422).
 *
 * Each registered user gets a full agent dashboard at app.<host>/ with their
 * own workspace, sessions, memory (user-scope), skills (project-scope) and
 * HTTP-only MCP servers — all under ~/.brosai-tenants/<uid>/.
 *
 * Isolation model (phase 1): logical separation inside one process. File tools
 * are jailed to the tenant workspace by safePath; run_command, spawn_agent,
 * stdio MCP and global skills/rules are excluded. Phase 2 moves tenants to
 * per-user OS accounts for kernel-level isolation.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, chmodSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { DASHBOARD_HTML } from "./dashboard.ts";
import { VERSION } from "./update.ts";
import {
  userFromSessionToken, userFromHandoffToken, makeSessionToken, checkQuota, consumeQuota, refundMessage,
  setByok, clearByok, encryptSecret, decryptSecret,
  type UserAccount,
} from "./accounts.ts";
import { readConfig } from "./config.ts";
import { resolveProvider, PROVIDERS, getProvider, isProviderConfigured, type ResolvedProvider } from "./secrets.ts";
import { runRuntimeTurn, fetchModelList, type SessionState, type TurnOptions } from "./runtime.ts";
import { TOOLS, type TodoItem, type ToolContext } from "./tools/index.ts";
import { saveSession, loadSession, listSessions as listSessionFiles, deleteSession as deleteSessionFile } from "./session.ts";
import { connectMcpServers, type McpBridge, type McpServerConfig } from "./mcp.ts";
import { makeWebAsker, type WebApproval, type WebQuestion } from "./web.ts";
import { estimateTokens } from "./compact.ts";
import { sanitizeUserId } from "./memory.ts";
import { byokUrlError } from "./publicweb.ts";
import type { AgentEvents } from "./agent.ts";
import { guessContextWindow } from "./modelctx.ts";
import { OfficePreviewError, officePreviewErrorHtml, renderOfficePreview } from "./office-preview.ts";

/* ---------------- tenant tool whitelist ---------------- */

/** Tools a tenant agent may use. Anything that executes code on the host
 *  (run_command), spawns children (spawn_agent — they'd get unfiltered TOOLS),
 *  touches external accounts (connect_service) or needs host credentials
 *  (generate_image) is excluded. File tools are cwd-jailed by safePath. */
const TENANT_TOOL_NAMES = new Set([
  "read_file", "write_file", "edit_file", "move_file", "apply_patch",
  "glob", "list_dir", "grep",
  "web_fetch", "web_search",
  "todo_write", "memory", "load_skill", "ask_question", "load_tools",
]);
const TENANT_TOOLS = TOOLS.filter((d) => TENANT_TOOL_NAMES.has(d.name));

const TENANT_ROOT = () => join(homedir(), ".brosai-tenants");
const MAX_MSG_CHARS = 20_000;
const PUBLIC_URL = (process.env.BROS_PUBLIC_URL?.trim() || "http://localhost:8421").replace(/\/$/, "");
/** Cookie scope matching publicweb — BROS_COOKIE_DOMAIN / BROS_COOKIE_SECURE. */
const COOKIE_DOMAIN = process.env.BROS_COOKIE_DOMAIN?.trim();
const COOKIE_SECURE = process.env.BROS_COOKIE_SECURE === "1" || PUBLIC_URL.startsWith("https://");
const tenantSessionCookie = (token: string) =>
  `pb_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 24 * 3600}` +
  (COOKIE_DOMAIN ? `; Domain=${COOKIE_DOMAIN}` : "") +
  (COOKIE_SECURE ? "; Secure" : "");
/** Tenant agent quota — separate caps from the public chat widget.
 *  BROS_TENANT_DAILY (default 100), BROS_TENANT_HOURLY (default 30). */
const tenantQuotaLimits = () => {
  const d = Number(process.env.BROS_TENANT_DAILY);
  const h = Number(process.env.BROS_TENANT_HOURLY);
  return {
    daily: Number.isFinite(d) && d > 0 ? Math.floor(d) : 100,
    hourly: Number.isFinite(h) && h > 0 ? Math.floor(h) : 30,
  };
};

/* ---------------- per-tenant state ---------------- */

interface TenantConfig {
  providerId?: string;
  model?: string;
  baseUrl?: string;
  contextWindow?: number;
  mcpServers?: Record<string, McpServerConfig>;
}

interface Tenant {
  user: UserAccount;
  dir: string;
  ws: string;
  cfg: TenantConfig;
  state: SessionState;
  provider: ResolvedProvider | null;
  providerKey: string; // cache-buster for BYOK/model changes
  mcp?: McpBridge;
  approvals: WebApproval[];
  questions: WebQuestion[];
  approvalSubs: Set<ServerResponse>;
  busy: boolean;
  activeTurn: AbortController | null;
  watchSinks: Set<ServerResponse>;
  turnBuffer: string[];
  pendingImages: string[];
}

const tenants = new Map<string, Tenant>();

function tenantDir(user: UserAccount): string {
  const id = sanitizeUserId(user.id || user.username);
  const d = join(TENANT_ROOT(), id);
  if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
  try { chmodSync(d, 0o700); } catch {}
  return d;
}

function readTenantConfig(dir: string): TenantConfig {
  try {
    const v = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    return v && typeof v === "object" ? v as TenantConfig : {};
  } catch { return {}; }
}

function writeTenantConfig(dir: string, cfg: TenantConfig): void {
  const p = join(dir, "config.json");
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, p);
}

function tenantMcpServers(cfg: TenantConfig): Record<string, McpServerConfig> {
  // Tenants may only configure remote (HTTP) servers — stdio would be code
  // execution on the host. `manual` defaults on: activation asks the user.
  const out: Record<string, McpServerConfig> = {};
  for (const [name, s] of Object.entries(cfg.mcpServers ?? {})) {
    if (!s.url || s.disabled) continue;
    out[name] = { ...s, url: s.url, headers: s.headers, tools: s.tools, manual: true };
  }
  return out;
}

let defaultProvider: ResolvedProvider | null = null;
function instanceProvider(): ResolvedProvider {
  if (!defaultProvider) defaultProvider = resolveProvider({});
  return defaultProvider;
}

/** BYOK provider for a user, else the instance default (honoring tenant overrides). */
function providerFor(t: Tenant): ResolvedProvider {
  const key = `${t.user.byok?.provider ?? ""}|${t.user.byok?.model ?? ""}|${t.cfg.providerId ?? ""}|${t.cfg.model ?? ""}|${t.cfg.baseUrl ?? ""}`;
  if (key === t.providerKey && t.provider) return t.provider;
  let p: ResolvedProvider;
  const byok = t.user.byok;
  const byokSelected = byok && (!t.cfg.providerId || t.cfg.providerId === byok.provider);
  if (byokSelected) {
    const key2 = decryptSecret(byok.apiKeyEnc);
    const def = PROVIDERS.find((d) => d.id === byok.provider);
    const baseUrl = byok.baseUrl || t.cfg.baseUrl || def?.baseUrl;
    const model = byok.model || t.cfg.model || def?.models[0];
    if (!key2 || !def || !baseUrl || !model) throw new Error("your saved provider key is incomplete — reconfigure it in Connections");
    p = { def, apiKey: key2, model, baseUrl, fastModel: undefined, contextWindow: t.cfg.contextWindow };
  } else {
    p = resolveProvider({ providerId: t.cfg.providerId, model: t.cfg.model, baseUrl: t.cfg.baseUrl });
    if (t.cfg.contextWindow) p = { ...p, contextWindow: t.cfg.contextWindow };
  }
  t.provider = p;
  t.providerKey = key;
  return p;
}

async function ensureTenant(user: UserAccount): Promise<Tenant> {
  const id = sanitizeUserId(user.id || user.username);
  let t = tenants.get(id);
  if (t) return t;
  const dir = tenantDir(user);
  const ws = join(dir, "workspace");
  if (!existsSync(ws)) mkdirSync(ws, { recursive: true, mode: 0o700 });
  const cfg = readTenantConfig(dir);
  t = {
    user, dir, ws, cfg,
    state: {
      provider: null, cwd: ws, mode: "act",
      history: [], usage: { input: 0, output: 0 }, costUsd: null, steps: 0,
      approveState: { all: false, approved: new Set() },
      todos: [],
      mcpActivated: new Set(), loadedTools: new Set(),
      includeGlobalContext: false, noGlobalSkills: true, memoryUserOnly: true,
      sessionDir: dir,
    },
    provider: null, providerKey: "",
    approvals: [], questions: [], approvalSubs: new Set(),
    busy: false, activeTurn: null,
    watchSinks: new Set(), turnBuffer: [], pendingImages: [],
  };
  tenants.set(id, t);
  // Resume the newest saved session, if any.
  const saved = loadSession(undefined, dir);
  if (saved) {
    t.state.history = saved.history;
    t.state.usage = saved.usage ?? t.state.usage;
    t.state.costUsd = saved.costUsd ?? null;
    t.state.steps = saved.steps ?? 0;
    t.state.loadedTools = saved.loadedTools?.length ? new Set(saved.loadedTools) : new Set();
    const files = listSessionFiles(dir);
    t.state.sessionFile = files[0]?.file;
    if (saved.provider && !t.user.byok && !t.cfg.providerId) {
      try { t.cfg.providerId = saved.provider === t.cfg.providerId ? t.cfg.providerId : saved.provider; } catch {}
    }
    if (saved.model && !t.cfg.model && (!t.cfg.providerId || t.cfg.providerId === saved.provider)) {
      t.cfg.model = saved.model;
    }
  }
  // Connect the tenant's HTTP MCP servers (lazy — first dashboard visit).
  connectTenantMcp(t).catch(() => {});
  return t;
}

async function connectTenantMcp(t: Tenant): Promise<void> {
  t.mcp?.close();
  const servers = tenantMcpServers(t.cfg);
  if (!Object.keys(servers).length) { t.mcp = undefined; syncTenantMcpDefs(t); return; }
  t.mcp = await connectMcpServers(() => {}, () => tenantMcpServers(t.cfg));
  syncTenantMcpDefs(t);
}

/** Only activated servers' defs reach the model — every tenant MCP is manual. */
function syncTenantMcpDefs(t: Tenant): void {
  const act = t.state.mcpActivated ?? new Set<string>();
  t.state.mcpDefs = (t.mcp?.toolDefs ?? []).filter((d) => act.has(d.mcpServer ?? ""));
}

function tenantMcpCtl(t: Tenant): NonNullable<ToolContext["mcp"]> {
  return {
    list: () => Object.entries(t.cfg.mcpServers ?? {}).map(([name, s]) => ({
      name,
      endpoint: s.url,
      transport: "http" as const,
      disabled: !!s.disabled || !s.url,
      connected: !!s.url && !s.disabled && !!t.mcp?.servers.includes(name),
      error: t.mcp?.errors?.[name],
      tools: (t.mcp?.toolDefs ?? []).filter((d) => d.mcpServer === name).length,
      activated: !!t.state.mcpActivated?.has(name),
      manual: true,
    })),
    activate: (name) => {
      const defs = (t.mcp?.toolDefs ?? []).filter((d) => d.mcpServer === name);
      if (!defs.length) return { ok: false, error: `no connected MCP server named "${name}"` };
      t.state.mcpActivated ??= new Set();
      t.state.mcpActivated.add(name);
      syncTenantMcpDefs(t);
      return { ok: true, tools: defs.map((d) => ({ name: d.name, description: d.description.replace(/^\[MCP:[^\]]+\]\s*/, "") })) };
    },
    deactivate: (name) => {
      t.state.mcpActivated?.delete(name);
      syncTenantMcpDefs(t);
      return { ok: true };
    },
    add: async (name, cfg) => {
      // HTTP-only: stdio would execute arbitrary commands on the host.
      if (!cfg.url) return { ok: false, error: "tenant MCP servers must be remote (http/sse URL) — stdio is not allowed" };
      if (cfg.command || cfg.args) return { ok: false, error: "stdio MCP servers are not allowed for tenant accounts" };
      const urlErr = await byokUrlError(cfg.url);
      if (urlErr) return { ok: false, error: `URL rejected: ${urlErr}` };
      t.cfg.mcpServers = { ...(t.cfg.mcpServers ?? {}), [name]: { url: cfg.url, headers: cfg.headers, manual: true } };
      writeTenantConfig(t.dir, t.cfg);
      await connectTenantMcp(t);
      return { ok: true, tools: (t.mcp?.toolDefs ?? []).filter((d) => d.mcpServer === name).length };
    },
    remove: async (name) => {
      if (!t.cfg.mcpServers?.[name]) return { ok: false, error: `no MCP server named "${name}"` };
      delete t.cfg.mcpServers[name];
      writeTenantConfig(t.dir, t.cfg);
      await connectTenantMcp(t);
      return { ok: true };
    },
  };
}

/* ---------------- HTTP helpers ---------------- */

function json(res: ServerResponse, code: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let size = 0, body = "";
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) { req.destroy(); resolve({}); return; }
      body += c.toString("utf8");
    });
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}

function cookieVal(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

function insideWorkspace(abs: string, root: string): boolean {
  if (!(abs === root || abs.startsWith(root + sep))) return false;
  try {
    const realRoot = realpathSync(root);
    const realAbs = realpathSync(abs);
    return realAbs === realRoot || realAbs.startsWith(realRoot + sep);
  } catch { return false; }
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", ".cache", ".turbo", "vendor", "target", "__pycache__", ".venv", "venv", ".idea", ".vscode", "out", "coverage"]);
const IMG_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif", ".ico"]);

/* ---------------- server ---------------- */

export function startTenantServer(port: number): Server {
  const server = createServer((req, res) => { void handle(req, res); });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    try {
      const user = userFromSessionToken(cookieVal(req, "pb_session"));

      // Public health check — no auth.
      if (req.method === "GET" && path === "/api/ping") {
        return json(res, 200, { ok: true, ...(user ? { user: user.username } : {}) });
      }

      // Session handoff from the public host (OAuth/password login on
      // chat.<domain> → app.<domain>). One-time 60s token, sets our own cookie.
      if (req.method === "GET" && path === "/auth/handoff") {
        const hu = userFromHandoffToken(url.searchParams.get("t") ?? undefined);
        if (!hu) {
          res.writeHead(302, { location: `${PUBLIC_URL}/?auth_error=${encodeURIComponent("handoff expired - sign in again")}`, "cache-control": "no-store" });
          res.end(); return;
        }
        res.writeHead(302, { location: "/", "cache-control": "no-store", "set-cookie": tenantSessionCookie(makeSessionToken(hu)) });
        res.end(); return;
      }

      // Unauthenticated: page loads bounce to the public login, API gets 401.
      if (!user) {
        if (req.method === "GET" && !path.startsWith("/api/")) {
          res.writeHead(302, { location: `${PUBLIC_URL}/`, "cache-control": "no-store" });
          res.end(); return;
        }
        return json(res, 401, { error: "login required" });
      }

      // CSRF: mutating API calls must be same-origin JSON.
      if (req.method !== "GET" && req.method !== "HEAD" && path.startsWith("/api/")) {
        const origin = req.headers.origin;
        if (origin) {
          try {
            if (new URL(origin).host !== (req.headers.host ?? "")) return json(res, 403, { error: "cross-origin request rejected" });
          } catch { return json(res, 403, { error: "bad origin" }); }
        }
        const hasBody = req.headers["transfer-encoding"] != null ||
          (req.headers["content-length"] != null && req.headers["content-length"] !== "0");
        const ct = String(req.headers["content-type"] ?? "");
        if (req.method === "POST" && hasBody && !ct.includes("application/json")) {
          return json(res, 415, { error: "content-type must be application/json" });
        }
      }

      const t = await ensureTenant(user);
      const s = t.state;

      /* ---------- pages & static ---------- */
      if (req.method === "GET" && (path === "/" || path === "/index.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(DASHBOARD_HTML.replaceAll("__BROSAI_VERSION__", VERSION).replace("__BROSAI_HOME__", "true")); return;
      }
      if (req.method === "POST" && path === "/api/logout") {
        // Must repeat the exact Domain/Secure attrs the cookie was set with —
        // a host-only clear can't delete a Domain=.saonbd.bond cookie.
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": `pb_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${COOKIE_DOMAIN ? `; Domain=${COOKIE_DOMAIN}` : ""}${COOKIE_SECURE ? "; Secure" : ""}`,
        });
        res.end(JSON.stringify({ ok: true })); return;
      }

      /* ---------- workspace file browsing (jailed to tenant ws) ---------- */
      const wsRoot = resolve(t.ws);
      if (req.method === "GET" && path === "/api/files") {
        if (!existsSync(wsRoot)) return json(res, 200, { files: [] });
        const files: { p: string; s: number; m: number; k: string }[] = [];
        const walk = (dir: string, depth: number) => {
          if (depth > 10 || files.length >= 5000) return;
          let ents: import("node:fs").Dirent[];
          try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of ents) {
            if (files.length >= 5000) return;
            const abs = join(dir, e.name);
            if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".git") && e.name !== ".brosai") walk(abs, depth + 1); continue; }
            if (!e.isFile()) continue;
            try {
              const st = statSync(abs);
              const ext = extname(e.name).toLowerCase();
              files.push({ p: relative(wsRoot, abs).split(sep).join("/"), s: st.size, m: Math.round(st.mtimeMs), k: IMG_EXT.has(ext) ? "img" : ext === ".pdf" ? "pdf" : "file" });
            } catch {}
          }
        };
        walk(wsRoot, 0);
        files.sort((a, b) => b.m - a.m);
        return json(res, 200, { files });
      }
      if (req.method === "GET" && path === "/api/office-preview") {
        const rel = url.searchParams.get("path") ?? "";
        const abs = rel ? resolve(wsRoot, rel) : "";
        if (!abs || !insideWorkspace(abs, wsRoot) || !existsSync(abs) || !statSync(abs).isFile()) {
          return json(res, 404, { error: "not found" });
        }
        const filename = abs.split(/[\\/]/).pop() ?? "Office file";
        const headers = {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "private, no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
          "x-content-type-options": "nosniff",
        };
        try {
          if (statSync(abs).size > 25 * 1024 * 1024) throw new OfficePreviewError("Office file is too large to preview.");
          res.writeHead(200, headers);
          res.end(renderOfficePreview(filename, readFileSync(abs))); return;
        } catch (error) {
          const status = error instanceof OfficePreviewError ? 415 : 500;
          res.writeHead(status, headers);
          res.end(officePreviewErrorHtml(filename, error instanceof Error ? error.message : "Could not preview Office file.")); return;
        }
      }
      if (req.method === "GET" && (path === "/api/file" || path === "/api/filetext")) {
        const rel = url.searchParams.get("path") ?? "";
        const abs = rel ? resolve(wsRoot, rel) : "";
        const inside = abs && insideWorkspace(abs, wsRoot);
        if (!inside || !existsSync(abs) || !statSync(abs).isFile()) return json(res, 404, { error: "not found" });
        if (path === "/api/file") {
          const inline: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".pdf": "application/pdf", ".avif": "image/avif", ".html": "text/html", ".htm": "text/html" };
          const download = url.searchParams.get("download") === "1";
          const mime = inline[extname(abs).toLowerCase()] ?? (download ? "application/octet-stream" : undefined);
          if (!mime) return json(res, 404, { error: "not found" });
          const headers: Record<string, string> = { "content-type": mime, "cache-control": "no-cache" };
          if (download) headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(abs.split(/[\\/]/).pop() ?? "file")}`;
          res.writeHead(200, headers);
          createReadStream(abs).pipe(res); return;
        }
        const st = statSync(abs);
        if (st.size > 2_000_000) return json(res, 413, { error: "file too large to preview" });
        const buf = readFileSync(abs);
        if (buf.subarray(0, 8192).includes(0)) return json(res, 415, { error: "binary file — use download" });
        const content = buf.toString("utf8");
        const truncated = content.length > 400_000;
        return json(res, 200, { path: rel, content: truncated ? content.slice(0, 400_000) : content, truncated, size: st.size });
      }

      /* ---------- state & session ---------- */
      if (req.method === "GET" && path === "/api/state") {
        const prov = t.provider ?? safeProvider(t);
        const q = checkQuota(user, tenantQuotaLimits());
        const histTok = estimateTokens(s.history);
        return json(res, 200, {
          mode: s.mode,
          user: { name: user.username, email: user.email ?? null },
          provider: prov ? { id: prov.def.id, name: prov.def.name, model: prov.model } : null,
          providers: tenantProviders(t),
          mcp: tenantMcpCtl(t).list(),
          cwd: t.ws,
          sessionFile: s.sessionFile ?? null,
          auth: "account",
          quota: { remainingToday: q.remainingToday, remainingHour: q.remainingHour },
          context: {
            tokens: histTok, systemTokens: 0, historyTokens: histTok,
            window: prov?.contextWindow ?? (prov ? guessContextWindow(prov.def.id, prov.model) : 128_000), messages: s.history.length,
          },
        });
      }
      function safeProvider(tn: Tenant): ResolvedProvider | null {
        try { return providerFor(tn); } catch { return null; }
      }
      function tenantProviders(tn: Tenant): { id: string; name: string; model?: string; baseUrl?: string; active: boolean; configured: boolean; keyRequired: boolean }[] {
        const byok = tn.user.byok;
        const activeId = tn.cfg.providerId ?? byok?.provider ?? instanceProviderSafe()?.def.id;
        return PROVIDERS.filter((p) => !p.noKey).map((p) => {
          const selected = p.id === activeId;
          const providerByok = selected && byok?.provider === p.id ? byok : undefined;
          return {
            id: p.id, name: p.name,
            model: providerByok?.model ?? (selected ? tn.cfg.model : undefined) ?? p.models[0],
            baseUrl: providerByok?.baseUrl ?? (selected ? tn.cfg.baseUrl : undefined) ?? p.baseUrl,
            active: selected,
            configured: byok?.provider === p.id || isProviderConfigured(p.id) || p.id === instanceProviderSafe()?.def.id,
            keyRequired: true,
          };
        });
      }
      function instanceProviderSafe(): ResolvedProvider | null {
        try { return instanceProvider(); } catch { return null; }
      }

      if (req.method === "GET" && path === "/api/history") {
        return json(res, 200, {
          history: s.history
            .filter((m) => m.role === "user" || (m.role === "assistant" && m.content))
            .map((m) => ({ role: m.role, content: m.content ?? "", images: m.images?.length ?? 0 })),
        });
      }
      if (req.method === "GET" && path === "/api/session/history") {
        const file = url.searchParams.get("file") ?? "";
        if (!file || file.includes("..") || /[/\\]/.test(file)) return json(res, 400, { error: "invalid file" });
        const saved = loadSession(file, t.dir);
        if (!saved) return json(res, 404, { error: "session not found" });
        const history = saved.history
          .filter((m) => m.role === "user" || (m.role === "assistant" && m.content))
          .map((m) => ({ role: m.role, content: m.content ?? "", images: m.images?.length ?? 0 }));
        return json(res, 200, { ok: true, history, provider: saved.provider, model: saved.model });
      }
      if (req.method === "GET" && path === "/api/sessions") {
        return json(res, 200, { sessions: listSessionFiles(t.dir) });
      }
      if (req.method === "POST" && path === "/api/session") {
        if (t.busy) return json(res, 409, { error: "agent is busy; stop the current turn first" });
        const { action, file } = await readBody(req);
        if (action === "new") {
          s.history = []; s.sessionFile = undefined; s.todos = []; s.usage = { input: 0, output: 0 }; s.costUsd = null; s.steps = 0;
          s.mcpActivated = new Set(); s.loadedTools = new Set(); syncTenantMcpDefs(t);
          return json(res, 200, { ok: true });
        }
        if (action === "delete" && file) {
          if (!deleteSessionFile(String(file), t.dir)) return json(res, 200, { ok: false, error: "session not found" });
          if (s.sessionFile === file) { s.history = []; s.sessionFile = undefined; }
          return json(res, 200, { ok: true });
        }
        if (action === "load" && file) {
          const saved = loadSession(String(file), t.dir);
          if (!saved) return json(res, 200, { ok: false, error: "session not found" });
          s.history = saved.history;
          s.sessionFile = String(file);
          s.usage = saved.usage ?? { input: 0, output: 0 };
          s.costUsd = saved.costUsd ?? null;
          s.steps = saved.steps ?? 0;
          s.todos = [];
          s.loadedTools = saved.loadedTools?.length ? new Set(saved.loadedTools) : new Set();
          if (saved.provider && PROVIDERS.some((p) => p.id === saved.provider) && !user.byok && !t.cfg.providerId) {
            try { t.cfg.providerId = saved.provider; if (saved.model) t.cfg.model = saved.model; writeTenantConfig(t.dir, t.cfg); t.provider = null; t.providerKey = ""; } catch {}
          }
          const history = saved.history
            .filter((m) => m.role === "user" || (m.role === "assistant" && m.content))
            .map((m) => ({ role: m.role, content: m.content ?? "", images: m.images?.length ?? 0 }));
          return json(res, 200, { ok: true, history });
        }
        return json(res, 400, { error: "action must be new, load or delete" });
      }

      if (req.method === "GET" && path === "/api/usage") {
        return json(res, 200, {
          session: { input: s.usage.input, output: s.usage.output, costUsd: s.costUsd, steps: s.steps },
          lifetime: null,
        });
      }
      if (req.method === "POST" && path === "/api/compact") {
        const before = s.history.length;
        try {
          const { compactHistory } = await import("./compact.ts");
          const prov = providerFor(t);
          const res2 = await compactHistory(prov, s.history, prov.contextWindow ?? guessContextWindow(prov.def.id, prov.model), true, prov);
          s.history = res2.messages;
          s.sessionFile = saveSession({
            file: s.sessionFile, provider: prov.def.id, model: prov.model, cwd: t.ws,
            history: s.history, usage: s.usage, costUsd: s.costUsd, steps: s.steps,
            loadedTools: s.loadedTools ? [...s.loadedTools] : undefined,
          }, t.dir);
          return json(res, 200, { ok: true, before, after: s.history.length });
        } catch (e) {
          return json(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (req.method === "POST" && path === "/api/todo/add") {
        const { text } = await readBody(req);
        if (!text || typeof text !== "string" || !text.trim()) return json(res, 400, { error: "text required" });
        s.todos.push({ content: text.trim().slice(0, 300), status: "pending" } as TodoItem);
        return json(res, 200, { todos: todoList(s) });
      }
      if (req.method === "POST" && path === "/api/todo/toggle") {
        const { index } = await readBody(req);
        const todo = s.todos[Number(index)];
        if (todo) todo.status = todo.status === "completed" ? "pending" : "completed";
        return json(res, 200, { todos: todoList(s) });
      }
      function todoList(sn: SessionState) {
        return sn.todos.map((x) => ({ text: x.content, done: x.status === "completed", active: x.status === "in_progress" }));
      }

      /* ---------- skills (project scope only — tenant workspace) ---------- */
      if (req.method === "GET" && path === "/api/skills") {
        const { listSkills } = await import("./skills.ts");
        return json(res, 200, { skills: listSkills(t.ws, false) });
      }
      if (req.method === "POST" && path === "/api/skill") {
        const { name, content, scope } = await readBody(req);
        if (!name || !content) return json(res, 400, { error: "name and content required" });
        try {
          const { saveSkill } = await import("./skills.ts");
          const info = saveSkill(t.ws, String(name), String(content), "project");
          return json(res, 200, { ok: true, skill: info });
        } catch (e) { return json(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) }); }
      }
      if (req.method === "POST" && path === "/api/skill/rm") {
        const { name } = await readBody(req);
        const n = String(name ?? "").toLowerCase().trim();
        if (!/^[a-z0-9][a-z0-9._-]*$/.test(n)) return json(res, 400, { error: "invalid name" });
        const dir = join(t.ws, ".brosai", "skills", n);
        if (existsSync(dir)) { rmSync(dir, { recursive: true, force: true }); return json(res, 200, { ok: true }); }
        return json(res, 200, { ok: false, error: "skill not found" });
      }

      /* ---------- workspace is fixed; checkpoints/git are admin-only ---------- */
      if (req.method === "GET" && path === "/api/checkpoints") return json(res, 200, { checkpoints: [] });
      if (req.method === "GET" && path === "/api/diff") return json(res, 200, { diff: "Workspace checkpoints are not available on tenant dashboards." });
      if (req.method === "POST" && path === "/api/undo") return json(res, 200, { ok: false, error: "Undo is not available on tenant dashboards." });
      if (req.method === "POST" && path === "/api/cwd") return json(res, 200, { ok: false, error: "Tenant workspace is fixed to your private directory." });

      /* ---------- images ---------- */
      if (req.method === "POST" && path === "/api/image") {
        const { data, name } = await readBody(req, 16 * 1024 * 1024);
        if (!data || typeof data !== "string") return json(res, 400, { error: "data required" });
        if (!/^data:image\/(png|jpeg|gif|webp|bmp);base64,/.test(data)) return json(res, 400, { error: `unsupported image type: ${name ?? "image"}` });
        if (data.length > 11_500_000) return json(res, 400, { error: "image too large (max ~8MB)" });
        t.pendingImages.push(data);
        return json(res, 200, { ok: true, count: t.pendingImages.length });
      }

      /* ---------- mode / provider / mcp ---------- */
      if (req.method === "POST" && path === "/api/mode") {
        const { mode } = await readBody(req);
        if (mode !== "act" && mode !== "plan") return json(res, 400, { error: "mode must be act or plan" });
        s.mode = mode;
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/api/provider") {
        const { id } = await readBody(req);
        if (!id || typeof id !== "string") return json(res, 400, { error: "id required" });
        const def = PROVIDERS.find((p) => p.id === id && !p.noKey);
        if (!def) return json(res, 200, { ok: false, error: `unknown provider "${id}"` });
        const currentId = t.cfg.providerId ?? user.byok?.provider ?? instanceProviderSafe()?.def.id;
        if (currentId !== id) {
          delete t.cfg.model;
          delete t.cfg.baseUrl;
          delete t.cfg.contextWindow;
        }
        t.cfg.providerId = id;
        writeTenantConfig(t.dir, t.cfg);
        t.provider = null; t.providerKey = "";
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/api/provider/configure") {
        const body = await readBody(req);
        // Tenants may set model/baseUrl/contextWindow and store a BYOK key —
        // never arbitrary provider defs or apiKeyCmd.
        const providerId = typeof body.id === "string" ? body.id.trim() : "";
        const def = PROVIDERS.find((p) => p.id === providerId && !p.noKey);
        if (!def) return json(res, 200, { ok: false, error: "provider required for settings" });
        const currentId = t.cfg.providerId ?? user.byok?.provider ?? instanceProviderSafe()?.def.id;
        if (currentId !== providerId) {
          delete t.cfg.model;
          delete t.cfg.baseUrl;
          delete t.cfg.contextWindow;
        }
        if (typeof body.model === "string" && body.model.trim()) t.cfg.model = body.model.trim().slice(0, 200);
        if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
          const urlErr = await byokUrlError(body.baseUrl.trim());
          if (urlErr) return json(res, 200, { ok: false, error: `base URL rejected: ${urlErr}` });
          t.cfg.baseUrl = body.baseUrl.trim();
        }
        if (typeof body.contextWindow === "number" && body.contextWindow > 0) t.cfg.contextWindow = Math.min(body.contextWindow, 2_000_000);
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        if (apiKey) {
          if (!BYOK_PROVIDER_IDS.has(providerId)) return json(res, 200, { ok: false, error: "provider required for key setup" });
          if (apiKey.length > 500) return json(res, 200, { ok: false, error: "api key too long" });
          const byok = { provider: providerId, apiKeyEnc: encryptSecret(apiKey), model: t.cfg.model || undefined, baseUrl: t.cfg.baseUrl || def.baseUrl };
          if (!setByok(user, byok)) {
            return json(res, 200, { ok: false, error: "failed to save key" });
          }
          t.user.byok = byok;
          t.provider = null; t.providerKey = "";
        }
        t.cfg.providerId = providerId;
        t.provider = null; t.providerKey = "";
        writeTenantConfig(t.dir, t.cfg);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/api/provider/models") {
        const { baseUrl } = await readBody(req);
        if (!baseUrl || typeof baseUrl !== "string") return json(res, 400, { error: "baseUrl required" });
        try {
          return json(res, 200, { models: await fetchModelList(baseUrl) });
        } catch (e) {
          return json(res, 200, { models: [], error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (req.method === "POST" && path === "/api/mcp/add") {
        const input = await readBody(req);
        if (!input?.name || typeof input.name !== "string") return json(res, 400, { error: "name required" });
        if (input.command || input.args || input.env) {
          return json(res, 200, { ok: false, error: "stdio MCP servers are not allowed — provide a remote https:// URL only" });
        }
        return json(res, 200, await tenantMcpCtl(t).add(String(input.name).slice(0, 40), {
          url: typeof input.url === "string" ? input.url : undefined,
          headers: input.headers && typeof input.headers === "object" ? input.headers as Record<string, string> : undefined,
        }));
      }
      if (req.method === "POST" && path === "/api/mcp/remove") {
        const { name } = await readBody(req);
        if (!name) return json(res, 400, { error: "name required" });
        return json(res, 200, await tenantMcpCtl(t).remove(String(name)));
      }
      if (req.method === "POST" && path === "/api/mcp/toggle") {
        const { name } = await readBody(req);
        if (!name || typeof name !== "string") return json(res, 400, { error: "name required" });
        const cfg = t.cfg.mcpServers?.[name];
        if (!cfg) return json(res, 200, { ok: false, error: "no such server" });
        cfg.disabled = !cfg.disabled;
        writeTenantConfig(t.dir, t.cfg);
        await connectTenantMcp(t);
        return json(res, 200, { ok: true });
      }
      if (req.method === "GET" && path === "/api/toolstats") {
        const { toolStats } = await import("./toolstats.ts");
        return json(res, 200, { tools: toolStats(20) });
      }

      /* ---------- approvals / questions ---------- */
      if (req.method === "GET" && path === "/api/approvals") {
        return json(res, 200, t.approvals.map((a) => ({ id: a.id, cmd: a.cmd })));
      }
      if (req.method === "GET" && path === "/api/approvals/stream") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
        const sink = res;
        t.approvalSubs.add(sink);
        const send = () => {
          try { sink.write(`event: approvals\ndata: ${JSON.stringify(t.approvals.map((a) => ({ id: a.id, cmd: a.cmd })))}\n\n`); } catch {}
        };
        send();
        const hb = setInterval(() => { try { sink.write(": hb\n\n"); } catch {} }, 20_000);
        sink.on("close", () => { clearInterval(hb); t.approvalSubs.delete(sink); });
        return;
      }
      if (req.method === "GET" && path === "/api/questions") {
        return json(res, 200, t.questions.map((q) => ({ id: q.id, question: q.question, options: q.options ?? [] })));
      }
      if (req.method === "POST" && path === "/api/question") {
        const { id, answer, skip } = await readBody(req);
        const q = t.questions.find((x) => x.id === id);
        if (q) { t.questions.splice(t.questions.indexOf(q), 1); q.resolve(skip ? null : String(answer ?? "").slice(0, 4000) || null); }
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/api/approve") {
        const { id, ok, all } = await readBody(req);
        const a = t.approvals.find((x) => x.id === id);
        if (a) {
          const i = t.approvals.indexOf(a);
          if (i >= 0) t.approvals.splice(i, 1);
          emitTenantApprovals(t);
          a.resolve(Boolean(ok), Boolean(all));
        }
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/api/approve-all") {
        for (const a of t.approvals.splice(0)) a.resolve(true);
        emitTenantApprovals(t);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/api/stop") {
        t.activeTurn?.abort();
        return json(res, 200, { ok: true });
      }

      /* ---------- turn stream reattach ---------- */
      if (req.method === "GET" && path === "/api/turn/stream") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
        res.on("close", () => t.watchSinks.delete(res));
        if (t.activeTurn) for (const f of t.turnBuffer) { try { res.write(f); } catch { return; } }
        t.watchSinks.add(res);
        return;
      }

      /* ---------- the agent turn ---------- */
      if (req.method === "POST" && path === "/api/message") {
        const { text, stream } = await readBody(req);
        if (!text || typeof text !== "string" || !text.trim()) return json(res, 400, { error: "empty message" });
        if (text.length > MAX_MSG_CHARS) return json(res, 400, { error: `message too long (max ${MAX_MSG_CHARS} chars)` });

        const q = consumeQuota(user, tenantQuotaLimits());
        if (!q || !q.allowed) {
          return json(res, 429, { error: "daily or hourly message limit reached — try again later", remainingToday: q?.remainingToday ?? 0, remainingHour: q?.remainingHour ?? 0 });
        }

        if (t.busy) {
          if (!stream) return json(res, 409, { reply: "", error: "Agent is busy with another request" });
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          res.write(`event: error\ndata: ${JSON.stringify({ error: "Agent is busy with another request" })}\n\n`);
          res.end();
          return;
        }

        const runTurn = async (emit?: (type: string, data: unknown) => void, signal?: AbortSignal) => {
          const events: AgentEvents | undefined = emit
            ? {
                onText: (d) => emit("text", { delta: d }),
                onToolStart: (name, args, callId) => {
                  let parsed: unknown = args;
                  try { parsed = JSON.parse(args); } catch {}
                  emit("tool_start", { name, args: parsed, callId });
                },
                onToolEnd: (name, result, callId) => {
                  emit("tool_end", { name, callId, ok: result.ok, output: String(result.output ?? "").slice(0, 4000) });
                  if (name === "todo_write") emit("todos", { todos: todoList(s) });
                },
                onUsage: (i, o) => emit("usage", { input: i, output: o }),
                onStatus: (st) => emit("status", { text: st }),
              }
            : undefined;
          const startedAt = performance.now();
          const before = { input: s.usage.input, output: s.usage.output, cost: s.costUsd, steps: s.steps };
          const turnUsage = () => ({
            input: s.usage.input - before.input,
            output: s.usage.output - before.output,
            cost: s.costUsd == null ? null : s.costUsd - (before.cost ?? 0),
            steps: s.steps - before.steps,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          });
          try {
            const prov = providerFor(t);
            const imgs = t.pendingImages.splice(0);
            const opts: TurnOptions = {
              maxSteps: 60,
              contextWindow: prov.contextWindow,
              noCheckpoint: true,
              images: imgs.length ? imgs : undefined,
              signal,
              events,
              approve: () => true, // whitelisted tools only; MCP calls were gated at activation
              ask: makeWebAsker(t.questions),
              userId: sanitizeUserId(user.id || user.username),
            };
            // Inject tenant ctx flags + MCP defs by wrapping the session state.
            s.provider = prov;
            s.mcpCtl = tenantMcpCtl(t);
            const reply = await runRuntimeTurn(s, text.trim(), opts);
            return { reply, turnUsage: turnUsage() };
          } catch (e) {
            refundMessage(user);
            throw e;
          }
        };

        if (stream) {
          const ac = new AbortController();
          ac.signal.addEventListener("abort", () => { for (const a of t.approvals.splice(0)) a.resolve(false); for (const qq of t.questions.splice(0)) qq.resolve(null); }, { once: true });
          t.activeTurn = ac;
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
          t.turnBuffer = [];
          const histStart = s.history.length + 1;
          const emit = (type: string, data: unknown) => {
            const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
            t.turnBuffer.push(frame);
            if (t.turnBuffer.length > 4000) t.turnBuffer.splice(0, t.turnBuffer.length - 4000);
            for (const sk of t.watchSinks) { try { sk.write(frame); } catch { t.watchSinks.delete(sk); } }
            try { res.write(frame); } catch {}
          };
          emit("start", { ts: Date.now(), historyStart: histStart });
          const hb = setInterval(() => { try { res.write(": hb\n\n"); } catch {} }, 20_000);
          t.busy = true;
          try {
            const r = await runTurn(emit, ac.signal);
            emit("done", { reply: r.reply, aborted: ac.signal.aborted, turnUsage: r.turnUsage });
          } catch (e) {
            emit("error", { error: e instanceof Error ? e.message : String(e) });
          } finally {
            t.busy = false;
            if (t.activeTurn === ac) t.activeTurn = null;
            clearInterval(hb);
            t.turnBuffer = [];
          }
          res.end();
          return;
        }

        t.busy = true;
        try {
          const r = await runTurn();
          return json(res, 200, { reply: r.reply, turnUsage: r.turnUsage });
        } catch (e) {
          return json(res, 200, { reply: "", error: e instanceof Error ? e.message : String(e) });
        } finally {
          t.busy = false;
        }
      }

      return json(res, 404, { error: "not found" });
    } catch (e) {
      return json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  server.listen(port, "127.0.0.1", () => {
    console.log(`brosai tenant dashboards on http://127.0.0.1:${port} (point a public hostname here — auth via pb_session cookie)`);
  });
  return server;
}

const BYOK_PROVIDER_IDS = new Set(PROVIDERS.filter((p) => !p.noKey).map((p) => p.id));

function emitTenantApprovals(t: Tenant): void {
  const subs = t.approvalSubs;
  if (!subs.size) return;
  const data = `event: approvals\ndata: ${JSON.stringify(t.approvals.map((a) => ({ id: a.id, cmd: a.cmd })))}\n\n`;
  for (const s of subs) { try { s.write(data); } catch { subs.delete(s); } }
}
