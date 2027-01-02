import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { C, type CliOpts } from "./ui.ts";
import { runTurn, syncContextWindow, type Session } from "./session-ui.ts";
import { SYSTEM_PROMPT, loadContextFiles } from "./prompt.ts";
import { loadMemoryPrompt, resolveUserId } from "./memory.ts";
import { isProviderConfigured, resolveProvider, safeProviderBaseUrl, storeKey, getProvider, PROVIDERS, execApiKeyCmd, resolveApiKey, type ResolvedProvider } from "./secrets.ts";
import { brosDir, readConfig, writeConfig, saveProviderSettings, setLastUsedProvider, lifetimeUsage, securityMode } from "./config.ts";
import { formatCost } from "./pricing.ts";
import { VERSION } from "./update.ts";
import type { WebApproval, WebQuestion } from "./web.ts";
import { compactHistory, estimateTokens } from "./compact.ts";
import { saveSession, loadSession, listSessions, deleteSession as deleteSessionFile } from "./session.ts";
import { undoCheckpoint, listCheckpoints, workspaceDiff } from "./checkpoint.ts";
import { isAllowlisted, isReadOnlyCommand, addAllowedCommand, removeAllowedCommand, allowedCommands } from "./allow.ts";
import { cachedContextWindow, guessContextWindow, warmContextWindow } from "./modelctx.ts";
import { runRuntimeTurn, sideProvider, PLAN_PROMPT, MCP_LAZY_MIN_TOOLS } from "./runtime.ts";
import { listSkills, getSkill, saveSkill, removeSkill, readSkillFile, projectSkillsDir, globalSkillsDir, getSelectedSkills, setSelectedSkills, resolveActiveSkills } from "./skills.ts";
import { startVideoJob, listVideoJobs, h3ServerStatus, startH3Server, stopH3Server } from "./video.ts";
import type { AgentEvents } from "./agent.ts";
import type { TodoItem, ToolDef, ToolContext } from "./tools/index.ts";
import { connectMcpServers, listMcpServers, addMcpServer, removeMcpServer, setMcpServerDisabled } from "./mcp.ts";
import { fetchModelList } from "./commands.ts";

export interface WebModeState {
  port: number;
  opts: CliOpts;
  session: Session;
  provider: ResolvedProvider;
  mcp: Awaited<ReturnType<typeof connectMcpServers>>;
  reconnectMcp: () => Promise<{ errors: Record<string, string> }>;
}

/** `brosai web`: serve the dashboard against the live session. */
export async function runWebMode(state: WebModeState): Promise<void> {
  const { port, opts, session } = state;
  let provider = state.provider;
  const mcp = state.mcp;
  const reconnectMcp = state.reconnectMcp;

  const { startWebServer, makeWebApprover, makeWebAsker } = await import("./web.ts");
  const approvals: WebApproval[] = [];
  const questions: WebQuestion[] = [];
  const webApproveState = { all: false };
  let approvalNotify: (() => void) | undefined;
  opts.approveFn = makeWebApprover(approvals, webApproveState, (cmd) => opts.yes || securityMode() === "trusted" || isReadOnlyCommand(cmd) || isAllowlisted(cmd), () => approvalNotify?.());
  opts.askFn = makeWebAsker(questions);
  const control = {
  setCwd: async (path: string) => {
    const abs = resolve(opts.cwd, path);
    try {
      if (!statSync(abs).isDirectory()) return { ok: false, error: "not a directory" };
    } catch {
      return { ok: false, error: `directory not found: ${path}` };
    }
    opts.cwd = abs;
    session.cwd = abs;
    // Selection is per workspace: re-hydrate for the new cwd.
    const sel = getSelectedSkills(abs);
    session.activeSkills = sel.length ? sel : undefined;
    try { const c = readConfig(); c.workspace = abs; writeConfig(c); } catch {}
    return { ok: true };
  },
  getState: () => ({
    mode: opts.mode,
    cwd: opts.cwd,
    sessionFile: session.sessionFile ?? null,
    provider: { id: provider.def.id, name: provider.def.name, model: provider.model },
    providers: PROVIDERS.map((d) => {
      const s = readConfig().providers[d.id]?.settings;
      const active = d.id === provider.def.id;
      const configured = active || isProviderConfigured(d.id, s);
      const baseUrl = s?.baseUrl ?? (active ? provider.baseUrl : d.baseUrl);
      // Available models: the last fetched list (persisted in config) wins over the
      // built-in defaults, so the dashboard dropdown survives page/state refreshes.
      const models = Array.isArray(s?.models) && s.models.length ? s.models : d.models;
      return { id: d.id, name: s?.name ?? d.name, model: s?.model ?? d.models[0], models, baseUrl: safeProviderBaseUrl(baseUrl), active, configured, keyRequired: !d.noKey };
    }),
    mcp: Object.entries(listMcpServers()).map(([name, s]) => {
      const defs = (session.mcpDefs ?? []).filter((d) => d.mcpServer === name);
      let endpoint = "local process";
      if (s.url) {
        try { endpoint = new URL(s.url).origin; }
        catch { endpoint = "HTTP endpoint"; }
      }
      return {
        name, endpoint, disabled: !!s.disabled,
        transport: s.url ? ("http" as const) : ("stdio" as const),
        connected: !s.disabled && mcp.servers.includes(name),
        error: mcp.errors[name],
        tools: defs.length,
        toolNames: defs.map((d) => d.name),
        activated: defs.length > 0 && ((session.mcpActivated?.has(name) ?? false) || defs.length <= MCP_LAZY_MIN_TOOLS),
        manual: !!s.manual,
      };
    }),
    context: (() => {
      const systemTokens = estimateTokens([{ role: "system", content: (opts.mode === "plan" ? PLAN_PROMPT : SYSTEM_PROMPT) + loadContextFiles(opts.cwd) + loadMemoryPrompt(resolveUserId()) }]);
      const historyTokens = estimateTokens(session.history);
      return { tokens: systemTokens + historyTokens, systemTokens, historyTokens, window: opts.contextWindow, messages: session.history.length };
    })(),
  }),
  setMode: (mode: "act" | "plan") => { opts.mode = mode; },
  setProvider: async (id: string, model?: string) => {
    try {
      // Switching model must not clobber the stored model for a different provider:
      // only persist `model` when it's given, and only for this provider.
      const m = model?.trim();
      if (m) {
        const prev = readConfig().providers[id]?.settings ?? {};
        if (prev.model !== m) saveProviderSettings(id, { ...prev, model: m }, { setLastUsed: false });
      }
      provider = resolveProvider({ providerId: id, model: m || undefined });
      session.provider = provider;
      syncContextWindow(opts, provider);
      setLastUsedProvider(id);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  configureProvider: async (input: any) => {
    const id = String(input?.id ?? "custom").trim() || "custom";
    if (!getProvider(id)) return { ok: false, error: `unknown provider: ${id}` };
    const merged = { ...(readConfig().providers[id]?.settings ?? {}) };
    if (input.name != null) { const v = String(input.name).trim().slice(0, 60); if (v) merged.name = v; }
    if (input.baseUrl != null) { const v = String(input.baseUrl).trim().replace(/\/+$/, "").slice(0, 300); if (v) merged.baseUrl = v; }
    if (input.model != null) { const v = String(input.model).trim().slice(0, 200); if (v) merged.model = v; }
    if (input.apiKey != null && String(input.apiKey).trim()) merged.apiKey = String(input.apiKey).trim().slice(0, 500);
    if (input.apiKeyCmd != null) { const v = String(input.apiKeyCmd).trim().slice(0, 500); if (v && !/[\r\n]/.test(v)) merged.apiKeyCmd = v; }
    if (input.contextWindow != null) { const n = Number(input.contextWindow); if (Number.isFinite(n) && n > 0) merged.contextWindow = Math.floor(n); }
    try {
      saveProviderSettings(id, merged, { setLastUsed: false });
      provider = resolveProvider({ providerId: id });
      session.provider = provider;
      syncContextWindow(opts, provider);
      setLastUsedProvider(id);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  listProviderModels: async (baseUrl: string, apiKey?: string, providerId?: string) => {
    // Prefer the explicit provider (the model picker passes it); fall back to a
    // baseUrl match in saved config, then the active provider.
    let id: string | undefined = providerId && getProvider(providerId) ? providerId : undefined;
    if (!id) {
      try {
        const cfg = readConfig();
        id = Object.keys(cfg.providers).find((pid) => cfg.providers[pid]?.settings?.baseUrl?.replace(/\/+$/, "") === baseUrl.replace(/\/+$/, ""));
      } catch {}
    }
    id ??= provider.def.id;
    // The client often has no key on hand (stored keys never leave the server).
    // Resolve the provider's own key so keyed endpoints can actually be listed.
    const key = apiKey?.trim() || (id ? resolveApiKey(id, readConfig().providers[id]?.settings ?? {}).apiKey : undefined);
    const models = await fetchModelList(baseUrl, key);
    if (models.length) {
      // Persist the fetched list so /api/state — and the dashboard dropdown — keeps
      // it across refreshes instead of dropping it once the fetch response returns.
      try {
        const prev = readConfig().providers[id]?.settings ?? {};
        saveProviderSettings(id, { ...prev, models }, { setLastUsed: false });
      } catch {}
    }
    return models.length ? { models } : { models, error: "no models found — check base URL and key" };
  },
  addMcp: async (input: any) => {
    const name = String(input?.name ?? "").trim();
    if (!name) return { ok: false, error: "name required" };
    try {
      const trusted = input.trusted === true ? { trusted: true } : {};
      if (input.transport === "http") {
        if (!input.url) return { ok: false, error: "url required" };
        addMcpServer(name, { url: String(input.url), headers: input.headers, ...trusted });
      } else {
        if (!input.command) return { ok: false, error: "command required" };
        addMcpServer(name, { command: String(input.command), args: input.args, env: input.env, ...trusted });
      }
      await reconnectMcp();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  removeMcp: async (name: string) => {
    try {
      if (!listMcpServers()[String(name)]) return { ok: false, error: `no MCP server named "${name}"` };
      removeMcpServer(String(name));
      await reconnectMcp();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  toggleMcp: async (name: string) => {
    try {
      const cur = listMcpServers()[String(name)];
      if (!cur) return { ok: false, error: `no MCP server named "${name}"` };
      setMcpServerDisabled(String(name), !cur.disabled);
      await reconnectMcp();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  videoJobs: () => listVideoJobs(),
  startVideo: async (idea: string) => {
    try {
      const job = await startVideoJob(idea, { cwd: opts.cwd });
      return { job };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  },
  videoServerStatus: () => h3ServerStatus(),
  startVideoServer: () => startH3Server(),
  stopVideoServer: () => stopH3Server(),
  getDiff: async () => {
    try {
      const diff = await workspaceDiff(opts.cwd);
      return { diff: diff ?? "no changes since last checkpoint" };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  },
  undo: async () => {
    try {
      const cp = await undoCheckpoint(opts.cwd, 1);
      return cp ? { message: `undid: ${cp.label}` } : { error: "nothing to undo" };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  },
  listSessions: () => listSessions(),
  listCheckpoints: () => listCheckpoints(opts.cwd),
  getUsage: () => ({
    session: { ...session.usage, costUsd: session.costUsd, steps: session.steps },
    lifetime: lifetimeUsage(),
  }),
  getHistory: () => session.history
    .filter((m) => m.role === "user" || (m.role === "assistant" && m.content))
    .map((m) => ({ role: m.role, content: m.content ?? "", images: m.images?.length ?? 0 })),
  newSession: () => {
    session.history = [];
    session.sessionFile = undefined;
    session.todos = [];
    session.usage = { input: 0, output: 0 };
    session.costUsd = null;
    session.steps = 0;
    session.mcpActivated = new Set();
  },
  approveAll: () => { webApproveState.all = true; },
  addTodo: (text: string) => {
    session.todos.push({ content: text.slice(0, 300), status: "pending" });
    return { todos: session.todos.map((t) => ({ text: t.content, done: t.status === "completed", active: t.status === "in_progress" })) };
  },
  toggleTodo: (index: number) => {
    const t = session.todos[index];
    if (!t) return { todos: [], error: "no such todo" };
    t.status = t.status === "completed" ? "pending" : "completed";
    return { todos: session.todos.map((x) => ({ text: x.content, done: x.status === "completed", active: x.status === "in_progress" })) };
  },
  loadSession: async (file: string) => {
    const saved = loadSession(file);
    if (!saved) return { ok: false, error: "session not found" };
    session.history = saved.history;
    session.sessionFile = file;
    session.loadedTools = saved.loadedTools?.length ? new Set(saved.loadedTools) : undefined;
    session.activeSkills = saved.activeSkills?.length ? saved.activeSkills : undefined;
    session.usage = saved.usage ?? { input: 0, output: 0 };
    session.costUsd = saved.costUsd ?? null;
    session.steps = saved.steps ?? 0;
    // Restore the session's model only when staying on the same provider —
    // model IDs aren't portable (qwen3.6-colibri means nothing to OpenRouter).
    if (!saved.provider || saved.provider === session.provider.def.id) {
      try { session.provider = { ...session.provider, model: saved.model }; provider = session.provider; syncContextWindow(opts, provider); } catch {}
    }
    const history = saved.history
      .filter((m) => m.role === "user" || (m.role === "assistant" && m.content))
      .map((m) => ({ role: m.role, content: m.content ?? "", images: m.images?.length ?? 0 }));
    return { ok: true, history };
  },
  deleteSession: async (file: string) => {
    try {
      if (!deleteSessionFile(String(file))) return { ok: false, error: "session not found" };
      if (session.sessionFile === file) {
        session.history = [];
        session.sessionFile = undefined;
        session.todos = [];
        session.usage = { input: 0, output: 0 };
        session.costUsd = null;
        session.steps = 0;
        session.mcpActivated = new Set();
        session.loadedTools = undefined;
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  addImage: async (data: string, name: string) => {
    if (!/^data:image\/(png|jpeg|gif|webp|bmp);base64,/.test(data)) {
      return { ok: false, error: `unsupported image type (png/jpg/gif/webp/bmp): ${name}` };
    }
    if (data.length > 11_500_000) return { ok: false, error: `${name}: over 8MB` };
    session.pendingImages = [...(session.pendingImages ?? []), data];
    return { ok: true, count: session.pendingImages.length };
  },
  listSkills: () => {
    const selected = new Set(getSelectedSkills(opts.cwd));
    return listSkills(opts.cwd).map((sk) => ({ name: sk.name, scope: sk.scope, description: sk.description, chars: sk.chars, selected: selected.size ? selected.has(sk.name) : null }));
  },
  setSkills: (names: string[]) => {
    // Empty array clears the filter (all skills indexed again).
    const clean = setSelectedSkills(opts.cwd, Array.isArray(names) ? names : []);
    session.activeSkills = clean.length ? clean : undefined;
    return { ok: true, selected: clean, skills: control.listSkills() };
  },
  saveSkill: async (input) => {
    try {
      const scope = input.scope === "project" ? "project" : "global";
      const info = saveSkill(opts.cwd, input.name, input.content, scope);
      return { ok: true };
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  },
  compact: async () => {
    const before = session.history.length;
    try {
      const res = await compactHistory(sideProvider(session.provider), session.history, opts.contextWindow, true, session.provider);
      session.history = res.messages;
      session.sessionFile = saveSession({
        file: session.sessionFile,
        provider: session.provider.def.id,
        model: session.provider.model,
        cwd: opts.cwd,
        history: session.history,
        usage: session.usage,
        costUsd: session.costUsd,
        steps: session.steps,
        loadedTools: session.loadedTools ? [...session.loadedTools] : undefined,
        activeSkills: session.activeSkills,
      });
      return { ok: true, before, after: session.history.length };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  removeSkill: async (name) => {
    try {
      if (!removeSkill(opts.cwd, name)) return { ok: false, error: `no skill named "${name}"` };
      return { ok: true };
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  },
};
const bridge = startWebServer({
  port,
  approvals,
  questions,
  control,
  onMessage: async (text, emit, signal, reasoning) => {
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
            if (name === "todo_write") {
              emit("todos", { todos: session.todos.map((t) => ({ text: t.content, done: t.status === "completed", active: t.status === "in_progress" })) });
            }
          },
          onUsage: (i, o) => {
            emit("usage", { input: i, output: o });
          },
          onStatus: (s) => emit("status", { text: s }),
        }
      : undefined;
    const startedAt = performance.now();
    const before = { input: session.usage.input, output: session.usage.output, cost: session.costUsd, steps: session.steps };
    const turnUsage = () => ({
      input: session.usage.input - before.input,
      output: session.usage.output - before.output,
      cost: session.costUsd == null ? null : session.costUsd - (before.cost ?? 0),
      steps: session.steps - before.steps,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    });
    try {
      const imgs = session.pendingImages?.splice(0) ?? [];
      const reply = await runTurn(session, text, opts, imgs, { events, signal, reasoning });
      return {
        reply,
        usage: { input: session.usage.input, output: session.usage.output, cost: session.costUsd },
        turnUsage: turnUsage(),
      };
    } catch (e) {
      return {
        reply: "",
        error: e instanceof Error ? e.message : String(e),
        usage: { input: session.usage.input, output: session.usage.output, cost: session.costUsd },
        turnUsage: turnUsage(),
      };
    }
  },
});
approvalNotify = bridge.notifyApprovals;
const webUrl = `http://localhost:${port}`;
const tokenQ = process.env.BROS_WEB_TOKEN ? `?token=${encodeURIComponent(process.env.BROS_WEB_TOKEN)}` : "";
console.log(C.green(`BrosAi web UI → ${webUrl}${tokenQ}  (${provider.def.name}/${provider.model}, cwd ${opts.cwd})`));
if (process.env.BROS_WEB_TOKEN) console.log(C.dim("auth: BROS_WEB_TOKEN enabled — open the URL above once to set the session cookie"));
console.log(C.dim("Ctrl+C to stop. Approvals appear as buttons in the page."));
if (!process.env.BROS_NO_BROWSER) {
  try {
    const openUrl = `${webUrl}${tokenQ}`;
    const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", openUrl]]
      : process.platform === "darwin" ? ["open", [openUrl]]
      : ["xdg-open", [openUrl]];
    spawn(cmd, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
  } catch {}
}
  await new Promise<void>((r) => { process.on("SIGINT", () => { bridge.close(); r(); }); bridge.server.on("close", () => r()); });
  bridge.close();
  mcp.close();
}
