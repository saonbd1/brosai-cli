import { spawn, execSync, type ChildProcess } from "node:child_process";
import { readConfig, writeConfig } from "./config.ts";
import type { ToolDef, ToolResult } from "./tools/index.ts";
import { invalidateFileListCache } from "./tools/fast.ts";

export interface McpServerConfig {
  /** stdio transport */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Streamable HTTP transport */
  url?: string;
  headers?: Record<string, string>;
  /** Optional allowlist of MCP tool names (unprefixed, e.g. "start_integration").
   *  Servers with hundreds of tools can cost ~90K tokens of schemas per request —
   *  list only the ones you need. Empty/absent = all tools. */
  tools?: string[];
  /** Keep the config but don't connect — no process, no tool schemas in prompts. */
  disabled?: boolean;
  /** Trust this server's readOnlyHint annotations for parallel scheduling.
   *  Stdio servers and localhost HTTP endpoints are trusted implicitly; remote
   *  servers need this flag or their tools always run sequentially. */
  trusted?: boolean;
  /** Manual-activation server: tool schemas stay hidden until mcp_activate,
   *  and activation asks the user for approval first. Use for servers with
   *  side effects the user wants to invoke deliberately (e.g. browser control). */
  manual?: boolean;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

const PROTOCOL_VERSION = "2025-06-18";
const START_TIMEOUT = 15_000;
const CALL_TIMEOUT = 120_000;

class McpClient {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private buf = "";
  private stderrTail = "";
  readonly name: string;

  private cfg: McpServerConfig;

  constructor(name: string, cfg: McpServerConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  get connected(): boolean {
    return !!this.proc && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  async start(): Promise<void> {
    if (!this.cfg.command) throw new Error(`MCP server "${this.name}" has no command`);
    // env values of the form "$(cmd)" are evaluated at spawn time (e.g. "$(gh auth token)")
    const resolvedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.cfg.env ?? {})) {
      const m = /^\$\((.+)\)$/.exec(v.trim());
      if (m) {
        try { resolvedEnv[k] = execSync(m[1], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim(); }
        catch { resolvedEnv[k] = v; }
      } else resolvedEnv[k] = v;
    }
    this.proc = spawn(this.cfg.command, this.cfg.args ?? [], {
      env: { ...process.env, ...resolvedEnv },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc.stdout!.on("data", (d) => this.onData(d));
    this.proc.stderr!.on("data", (d) => {
      this.stderrTail = (this.stderrTail + String(d)).slice(-4000);
    });
    this.proc.on("exit", (code) => {
      for (const [, p] of this.pending) p.reject(new Error(`MCP server "${this.name}" exited (code ${code})`));
      this.pending.clear();
    });
    this.proc.on("error", (e) => {
      for (const [, p] of this.pending) p.reject(e);
      this.pending.clear();
    });

    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "brosai", version: "0.1.0" },
    }, START_TIMEOUT);
    this.notify("notifications/initialized");
  }

  private onData(d: Buffer): void {
    this.buf += d.toString("utf8");
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      this.handle(msg);
    }
  }

  private handle(msg: any): void {
    if (msg.id != null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    // Server->client request (e.g. sampling, roots/list): reply method-not-found
    if (msg.id != null && msg.method) {
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not supported by brosai" } });
    }
    // notifications are ignored
  }

  private send(msg: object): void {
    try { this.proc?.stdin?.write(JSON.stringify(msg) + "\n"); } catch {}
  }

  private notify(method: string): void {
    this.send({ jsonrpc: "2.0", method });
  }

  private request(method: string, params?: unknown, timeoutMs = CALL_TIMEOUT): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${this.name}: ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ jsonrpc: "2.0", id, method, params } as JsonRpcRequest);
    });
  }

  async listTools(): Promise<{ name: string; description?: string; inputSchema?: any; annotations?: { readOnlyHint?: boolean } }[]> {
    const res = await this.request("tools/list");
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }> {
    const res = await this.request("tools/call", { name, arguments: args });
    const parts: string[] = [];
    if (Array.isArray(res?.content)) {
      for (const c of res.content) {
        if (c?.type === "text" && typeof c.text === "string") parts.push(c.text);
        else if (c?.type === "resource" && c.resource?.text) parts.push(String(c.resource.text));
        else parts.push(JSON.stringify(c));
      }
    }
    if (res?.structuredContent != null) parts.push(JSON.stringify(res.structuredContent));
    if (!parts.length && res != null) parts.push(JSON.stringify(res));
    return { content: parts.join("\n") || "(empty result)", isError: Boolean(res?.isError) };
  }

  get stderr(): string { return this.stderrTail; }

  close(): void {
    try { this.proc?.stdin?.end(); } catch {}
    try { this.proc?.kill(); } catch {}
    this.proc = null;
  }
}

/* ---------------- Streamable HTTP transport ---------------- */

class McpHttpClient {
  private nextId = 1;
  private sessionId = "";
  readonly name: string;
  private cfg: McpServerConfig;

  constructor(name: string, cfg: McpServerConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
      ...(this.cfg.headers ?? {}),
      ...extra,
    };
  }

  /** POST a JSON-RPC message; returns the response message matching `id` (or null for notifications). */
  private async post(msg: object, expectReply: boolean, timeoutMs = CALL_TIMEOUT): Promise<any> {
    const res = await fetch(this.cfg.url!, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    if (res.status === 202 || res.status === 204) return null;
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const ctype = res.headers.get("content-type") ?? "";
    if (ctype.includes("text/event-stream")) {
      const text = await res.text();
      // SSE: collect JSON-RPC messages from data: lines; return the one matching msg.id
      const wantId = (msg as any).id;
      for (const block of text.split("\n\n")) {
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          try {
            const m = JSON.parse(line.slice(5).trim());
            if (!expectReply || m.id === wantId) return m;
          } catch {}
        }
      }
      return null;
    }
    return res.json();
  }

  async start(): Promise<void> {
    if (!this.cfg.url) throw new Error(`MCP server "${this.name}" has no url`);
    const init = await this.post({
      jsonrpc: "2.0", id: this.nextId++, method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "brosai", version: "0.1.0" } },
    }, true, START_TIMEOUT);
    if (init?.error) throw new Error(init.error.message ?? "initialize failed");
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, false, START_TIMEOUT);
  }

  private request(method: string, params?: unknown, timeoutMs = CALL_TIMEOUT): Promise<any> {
    const id = this.nextId++;
    return this.post({ jsonrpc: "2.0", id, method, params }, true, timeoutMs).then((m) => {
      if (m?.error) throw new Error(m.error.message ?? JSON.stringify(m.error));
      return m?.result;
    });
  }

  async listTools(): Promise<{ name: string; description?: string; inputSchema?: any; annotations?: { readOnlyHint?: boolean } }[]> {
    const res = await this.request("tools/list");
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }> {
    const res = await this.request("tools/call", { name, arguments: args });
    const parts: string[] = [];
    if (Array.isArray(res?.content)) {
      for (const c of res.content) {
        if (c?.type === "text" && typeof c.text === "string") parts.push(c.text);
        else if (c?.type === "resource" && c.resource?.text) parts.push(String(c.resource.text));
        else parts.push(JSON.stringify(c));
      }
    }
    if (res?.structuredContent != null) parts.push(JSON.stringify(res.structuredContent));
    if (!parts.length && res != null) parts.push(JSON.stringify(res));
    return { content: parts.join("\n") || "(empty result)", isError: Boolean(res?.isError) };
  }

  get stderr(): string { return ""; }
  close(): void { if (this.sessionId) { /* best-effort terminate */ } }
}

function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
}

export interface McpBridge {
  /** All bridged tool defs, ordered by config order (stable across syncs — helps prompt caching). */
  readonly toolDefs: ToolDef[];
  readonly servers: string[];
  /** Safe connection-failure summaries; raw server output stays in local CLI logs. */
  readonly errors: Record<string, string>;
  close: () => void;
  /**
   * Reconcile connections with the on-disk config: connect new/changed servers,
   * drop removed ones. Only touched servers reconnect — the rest keep running.
   */
  sync: () => Promise<{ added: string[]; removed: string[]; errors: Record<string, string> }>;
}

/** Connect to all configured MCP servers (in parallel) and return bridged tool definitions.
 *  `loadServers` overrides where the config comes from — tenants pass their own
 *  per-user config instead of the shared ~/.brosai/config.json. */
export async function connectMcpServers(onWarn?: (msg: string) => void, loadServers?: () => Record<string, McpServerConfig>): Promise<McpBridge> {
  const warn = onWarn ?? (() => {});
  const servers = () => (loadServers ? loadServers() : readConfig().mcpServers) ?? {};
  const clients = new Map<string, McpClient | McpHttpClient>();
  const defsByServer = new Map<string, ToolDef[]>();
  const errors = new Map<string, string>();
  let lastCfg: Record<string, McpServerConfig> = {};

  const makeClient = (name: string, cfg: McpServerConfig) =>
    cfg.url ? new McpHttpClient(name, cfg) : new McpClient(name, cfg as McpServerConfig & { command: string });

  const isLocalHttp = (url?: string) => {
    if (!url) return false;
    try {
      const h = new URL(url).hostname.toLowerCase();
      return h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "::1" || h === "[::1]";
    } catch { return false; }
  };
  // readOnlyHint is only honored for servers we trust: stdio (user-launched
  // local process), localhost HTTP, or explicitly flagged `trusted: true`.
  // A remote server could otherwise mark mutating tools read-only and get
  // them scheduled concurrently.
  const hintTrusted = (cfg: McpServerConfig) => cfg.trusted === true || !cfg.url || isLocalHttp(cfg.url);

  const buildDefs = (name: string, c: McpClient | McpHttpClient, tools: { name: string; description?: string; inputSchema?: any; annotations?: { readOnlyHint?: boolean } }[], trusted: boolean): ToolDef[] =>
    tools.map((t) => {
      const toolName = `mcp__${sanitize(name)}__${sanitize(t.name)}`;
      return {
        name: toolName,
        description: `[MCP:${name}] ${t.description ?? t.name}`,
        parameters: t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} },
        mcpServer: name,
        readOnly: trusted && t.annotations?.readOnlyHint === true,
        execute: async (args: any, ctx: any): Promise<ToolResult> => {
          const argObj = args && typeof args === "object" ? args : {};
          if (ctx.approve) {
            const ok = await ctx.approve(`mcp:${name}/${t.name} ${JSON.stringify(argObj).slice(0, 200)}`);
            if (!ok) return { ok: false, output: `MCP tool ${name}/${t.name} denied by user` };
          }
          try {
            const r = await c.callTool(t.name, argObj);
            errors.delete(name);
            invalidateFileListCache(); // MCP tools can mutate the workspace
            const out = r.content.length > 30_000 ? r.content.slice(0, 30_000) + "\n…[truncated]" : r.content;
            return { ok: !r.isError, output: out };
          } catch (e) {
            errors.set(name, safeFailure(e));
            return { ok: false, output: `MCP error (${name}/${t.name}): ${e instanceof Error ? e.message : String(e)}` };
          }
        },
      };
    });

  const connectOne = async (name: string, cfg: McpServerConfig) => {
    const c = makeClient(name, cfg);
    try {
      await c.start();
      let tools = await c.listTools();
      if (cfg.tools?.length) {
        const allow = new Set(cfg.tools);
        tools = tools.filter((t) => allow.has(t.name));
      }
      return { client: c, defs: buildDefs(name, c, tools, hintTrusted(cfg)) };
    } catch (e) {
      c.close();
      throw e;
    }
  };

  const failMsg = (name: string, e: unknown, c?: { stderr: string }) =>
    `MCP server "${name}" failed to start: ${e instanceof Error ? e.message : String(e)}${c?.stderr ? ` — stderr: ${c.stderr.slice(-300)}` : ""}`;
  const safeFailure = (e: unknown): string => {
    const error = e instanceof Error ? e as Error & { code?: string } : undefined;
    if (error?.code === "ENOENT") return "Command not found";
    if (error?.code === "EACCES") return "Command could not be launched";
    const message = error?.message ?? "";
    const status = /\bHTTP\s+(\d{3})\b/i.exec(message)?.[1];
    if (status) return `HTTP endpoint returned ${status}`;
    if (/timed?\s*out|timeout|aborted/i.test(message)) return "Connection timed out";
    if (/connection refused/i.test(message)) return "Connection refused";
    const exitCode = /exited \(code (-?\d+)\)/i.exec(message)?.[1];
    if (exitCode) return `Process exited (code ${exitCode})`;
    return "Connection failed; see local CLI logs for details";
  };

  // Disabled servers stay in config but never connect — treated as absent here.
  const enabledOnly = (cfg: Record<string, McpServerConfig>) =>
    Object.fromEntries(Object.entries(cfg).filter(([, c]) => !c.disabled)) as Record<string, McpServerConfig>;

  // Parallel connect: startup takes about as long as the slowest server, and one
  // failure doesn't block the rest. allSettled preserves config order.
  const boot = async () => {
    const cfg = enabledOnly(servers());
    lastCfg = cfg;
    const names = Object.keys(cfg);
    const results = await Promise.allSettled(names.map((n) => connectOne(n, cfg[n])));
    results.forEach((r, i) => {
      const name = names[i];
      if (r.status === "fulfilled") {
        clients.set(name, r.value.client);
        defsByServer.set(name, r.value.defs);
        errors.delete(name);
      } else {
        errors.set(name, safeFailure(r.reason));
        warn(failMsg(name, r.reason));
      }
    });
  };
  await boot();

  return {
    get toolDefs() {
      const out: ToolDef[] = [];
      for (const n of Object.keys(lastCfg)) {
        const d = defsByServer.get(n);
        if (d) out.push(...d);
      }
      return out;
    },
    get servers() {
      const connected: string[] = [];
      for (const [name, client] of clients) {
        if (client instanceof McpClient && !client.connected) {
          errors.set(name, "Process exited; reconnect MCP server");
          continue;
        }
        connected.push(name);
      }
      return connected;
    },
    get errors() { return Object.fromEntries(errors); },
    close() { for (const c of clients.values()) c.close(); clients.clear(); defsByServer.clear(); },
    async sync() {
      const cfg = enabledOnly(servers());
      const added: string[] = [], removed: string[] = [];
      const syncErrors: Record<string, string> = {};
      const same = (a?: McpServerConfig, b?: McpServerConfig) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
      for (const name of errors.keys()) if (!cfg[name]) errors.delete(name);
      // Drop removed or reconfigured servers — only those connections change.
      for (const name of [...clients.keys()]) {
        if (!cfg[name] || !same(cfg[name], lastCfg[name])) {
          clients.get(name)!.close();
          clients.delete(name);
          defsByServer.delete(name);
          errors.delete(name);
          if (!cfg[name]) removed.push(name);
        }
      }
      // Connect added or reconfigured servers.
      for (const name of Object.keys(cfg)) {
        if (clients.has(name)) continue;
        try {
          const r = await connectOne(name, cfg[name]);
          clients.set(name, r.client);
          defsByServer.set(name, r.defs);
          errors.delete(name);
          added.push(name);
        } catch (e) {
          const msg = failMsg(name, e);
          warn(msg);
          const safe = safeFailure(e);
          errors.set(name, safe);
          syncErrors[name] = safe;
        }
      }
      lastCfg = cfg;
      return { added, removed, errors: syncErrors };
    },
  };
}

/* ---------------- config helpers ---------------- */

export function listMcpServers(): Record<string, McpServerConfig> {
  return readConfig().mcpServers ?? {};
}

export function addMcpServer(name: string, cfg: McpServerConfig): void {
  const c = readConfig();
  c.mcpServers = { ...(c.mcpServers ?? {}), [name]: cfg };
  writeConfig(c);
}

export function removeMcpServer(name: string): void {
  const c = readConfig();
  if (c.mcpServers) {
    delete c.mcpServers[name];
    writeConfig(c);
  }
}

export function setMcpServerDisabled(name: string, disabled: boolean): void {
  const c = readConfig();
  const s = c.mcpServers?.[name];
  if (!s) throw new Error(`no MCP server named "${name}"`);
  if (disabled) s.disabled = true; else delete s.disabled;
  writeConfig(c);
}
