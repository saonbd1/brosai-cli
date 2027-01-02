import { runAgent, type AgentEvents } from "./agent.ts";
import { SYSTEM_PROMPT, loadContextFiles } from "./prompt.ts";
import { loadMemoryPrompt, resolveUserId } from "./memory.ts";
import { TOOLS, MCP_MANAGE_TOOLS, type TodoItem, type ToolDef, type ToolContext } from "./tools/index.ts";
import { readConfig } from "./config.ts";
import { getProvider, type ResolvedProvider } from "./secrets.ts";
import { guessContextWindow } from "./modelctx.ts";
import { recordUsage } from "./config.ts";
import { estimateCost } from "./pricing.ts";
import { compactHistory } from "./compact.ts";
import { saveSession } from "./session.ts";
import { createCheckpoint } from "./checkpoint.ts";
import { invalidateFileListCache } from "./tools/fast.ts";
import { createRunLogger, teeEvents, logsDir } from "./runlog.ts";
import { listMcpServers } from "./mcp.ts";
import { join } from "node:path";
import type { ChatMessage } from "./providers/index.ts";

export const PLAN_PROMPT = SYSTEM_PROMPT + "\n\nPLAN MODE: You are in plan mode. You may ONLY use read-only tools (read_file, glob, grep, list_dir, web_fetch, load_skill, todo_write) — no writes, edits, or commands. Investigate the codebase, then output a concrete step-by-step implementation plan. Do NOT make any changes. End your reply with the plan clearly formatted.";

export const SUBAGENT_ACT_PROMPT = SYSTEM_PROMPT + "\n\nYou are a sub-agent spawned by a parent agent. Complete the delegated task autonomously and report back concisely: what you did, key findings, files changed, and anything the parent must know. You cannot spawn further sub-agents.";

export const SUBAGENT_EXPLORE_PROMPT = "You are a read-only exploration sub-agent. Investigate the workspace using read_file, glob, grep, and list_dir only — make NO changes. Report concise findings: relevant files, how things work, and answers to the delegated question.";

export const READONLY_TOOLS = new Set(["read_file", "glob", "grep", "list_dir", "web_fetch", "todo_write", "load_skill", "ask_question"]);

/** MCP servers with at most this many tools stay always-on; bigger ones need mcp_activate. */
export const MCP_LAZY_MIN_TOOLS = 12;

/** MCP defs visible to the model: non-MCP defs and small servers always; large servers only once activated. */
export function visibleMcpDefs(session: SessionState): ToolDef[] {
  const defs = session.mcpDefs ?? [];
  const counts = new Map<string, number>();
  for (const d of defs) if (d.mcpServer) counts.set(d.mcpServer, (counts.get(d.mcpServer) ?? 0) + 1);
  const activated = session.mcpActivated ?? new Set<string>();
  // manual servers never auto-expose — even small ones — until the user approves activation
  const manual = new Set(Object.entries(listMcpServers()).filter(([, c]) => c.manual && !c.disabled).map(([n]) => n));
  return defs.filter((d) => !d.mcpServer || activated.has(d.mcpServer) || (!manual.has(d.mcpServer) && (counts.get(d.mcpServer) ?? 0) <= MCP_LAZY_MIN_TOOLS));
}

/** Provider to use for side work (compaction summaries, read-only sub-agents): the configured fastModel when set, else the main provider. */
export function sideProvider(provider: ResolvedProvider): ResolvedProvider {
  return provider.fastModel && provider.fastModel !== provider.model ? { ...provider, model: provider.fastModel } : provider;
}

export interface SessionState {
  provider: ResolvedProvider | null;
  cwd: string;
  mode: "act" | "plan";
  history: ChatMessage[];
  usage: { input: number; output: number };
  costUsd: number | null;
  steps: number;
  sessionFile?: string;
  approveState: { all: boolean; approved: Set<string> };
  todos: TodoItem[];
  mcpDefs?: ToolDef[];
  mcpCtl?: ToolContext["mcp"];
  /** MCP servers whose tool schemas are exposed this session (lazy loading). */
  mcpActivated?: Set<string>;
  /** Deferred tool groups/names activated via load_tools this session. */
  loadedTools?: Set<string>;
  /** Tenant sessions: exclude ~/.brosai rules+skills from the system prompt. */
  includeGlobalContext?: boolean;
  /** Tenant sessions: hide global skills / force user-scope memory in tools. */
  noGlobalSkills?: boolean;
  /** Skill names the user activated for this session (chatbox selector). */
  activeSkills?: string[];
  memoryUserOnly?: boolean;
  /** JSONL run-log file for this session (created on first turn). */
  logFile?: string;
  /** Tenant sessions: root dir for session files (instead of ~/.brosai). */
  sessionDir?: string;
}

export interface TurnOptions {
  maxSteps?: number;
  contextWindow?: number;
  noCheckpoint?: boolean;
  images?: string[];
  signal?: AbortSignal;
  approve: (cmd: string) => Promise<boolean> | boolean;
  /** Interactive question channel; absent in headless/sub-agent contexts. */
  ask?: (q: { question: string; options?: string[] }) => Promise<string | null>;
  events?: AgentEvents;
  onCompacted?: (before: number, after: number) => void;
  /** Whose user memory this turn uses; defaults to BROS_USER / config memory.user / "owner". */
  userId?: string;
  /** Reasoning effort hint: "high" | "medium" | "low" | "none". */
  reasoning?: string;
}

export async function runRuntimeTurn(session: SessionState, prompt: string, opts: TurnOptions): Promise<string> {
  if (!session.provider) throw new Error("No provider configured");
  const provider = session.provider;
  const contextWindow = opts.contextWindow ?? provider.contextWindow ?? guessContextWindow(provider.def.id, provider.model);
  // Files may have changed outside the agent (editor, git, other tools) since the last turn.
  invalidateFileListCache();

  if (!opts.noCheckpoint && session.mode !== "plan") {
    await createCheckpoint(session.cwd, prompt);
  }
  const side = sideProvider(provider);
  const userId = resolveUserId(opts.userId);
  // Read once per turn: edits made during the turn (by the agent or by hand) apply next turn.
  const memoryPrompt = loadMemoryPrompt(userId);
  // Extended run log: ~/.brosai/logs/<session>.log.jsonl — prompt, statuses,
  // every tool call + result, approvals, usage, final reply.
  const log = createRunLogger({
    file: session.logFile ?? (session.sessionFile ? join(logsDir(), session.sessionFile.replace(/\.json$/i, ".log.jsonl")) : undefined),
    session: session.sessionFile ?? null,
    provider: provider.def.id,
    model: provider.model,
    cwd: session.cwd,
    prompt,
  });
  session.logFile = log.file;
  const approve = async (cmd: string) => {
    const ok = await opts.approve(cmd);
    log.record("approval", { cmd: cmd.slice(0, 500), ok: Boolean(ok) });
    return ok;
  };
  const ask = opts.ask
    ? async (q: { question: string; options?: string[] }) => {
        const answer = await opts.ask!(q);
        log.record("question", { question: q.question.slice(0, 500), options: q.options, answer: answer?.slice(0, 500) ?? null });
        return answer;
      }
    : undefined;
  if (session.mode !== "plan" && session.history.length > 6) {
    const before = session.history.length;
    const res = await compactHistory(side, session.history, contextWindow, false, provider);
    if (res.action !== "none") {
      session.history = res.messages;
      log.record("compaction", { before, after: res.messages.length, action: res.action });
      opts.onCompacted?.(before, res.messages.length);
    }
  }

  const basePrompt = session.mode === "plan" ? PLAN_PROMPT : SYSTEM_PROMPT;
  const todoContext = session.todos.length
    ? "\n\nCurrent task list (use todo_write to update):\n" + session.todos.map((t) => "- [" + (t.status === "completed" ? "x" : t.status === "in_progress" ? ">" : " ") + "] " + t.content).join("\n")
    : "";

  const allDefs = () => session.mode === "plan"
    ? TOOLS.filter((d) => READONLY_TOOLS.has(d.name))
    : [
        ...TOOLS.filter((d) => !d.group || session.loadedTools?.has(d.group) || session.loadedTools?.has(d.name)),
        ...MCP_MANAGE_TOOLS,
        ...visibleMcpDefs(session),
      ];

  // Incremental persistence: the session is saved as the turn progresses
  // (at most once per 3s), so a connection drop or crash mid-turn loses at
  // most the last tool step — not the whole turn. --continue/--resume then
  // picks up from the last completed step instead of the previous turn.
  // Saved history must end on a complete exchange: an assistant message with
  // unanswered tool_calls (or a partial tool-result run) would be rejected by
  // providers on resume. Trim trailing incomplete tool-call sequences.
  const safeHistory = (h: ChatMessage[]) => {
    let end = h.length;
    let i = end - 1;
    if (i >= 0 && h[i].role === "tool") {
      while (i >= 0 && h[i].role === "tool") i--;
      const m = h[i];
      const need = m?.role === "assistant" ? m.tool_calls?.length ?? 0 : 0;
      if (m?.role !== "assistant" || end - 1 - i < need) end = i;
    } else if (i >= 0 && h[i].role === "assistant" && h[i].tool_calls?.length) {
      end = i;
    }
    return h.slice(0, end);
  };

  let lastPersist = 0;
  const persist = (force = false) => {
    const now = Date.now();
    if (!force && now - lastPersist < 3_000) return;
    lastPersist = now;
    try {
      session.sessionFile = saveSession({
        file: session.sessionFile,
        provider: provider.def.id,
        model: provider.model,
        cwd: session.cwd,
        history: safeHistory(session.history),
        usage: session.usage,
        costUsd: session.costUsd,
        steps: session.steps,
        loadedTools: session.loadedTools ? [...session.loadedTools] : undefined,
        activeSkills: session.activeSkills,
      }, session.sessionDir);
    } catch {} // persistence is best-effort mid-turn; the final save below reports failures
  };

  // The user prompt is persisted BEFORE the turn starts, so even a hard crash
  // resumes with the question that started the work, not just the tool results.
  session.history.push({ role: "user", content: prompt, images: opts.images?.length ? opts.images : undefined });
  persist(true);

  // Deferred-tool pre-activation: obvious intents in the prompt seed the
  // matching group so the model doesn't have to discover load_tools first.
  // Conservative patterns — a false positive only costs one group's schemas.
  const PRELOAD: [RegExp, string][] = [
    [/https?:\/\/|www\.|\bweb search\b|\bsearch the web\b|\binternet\b|\blatest news\b|\bcurrent events\b/i, "web"],
    [/\b(?:generate|create|make|draw|design|logo|icon|illustration|wallpaper)\b[^.\n]{0,50}\b(?:image|picture|art|diagram|poster|avatar)/i, "media"],
    [/\bimage\b[^.\n]{0,30}\b(?:of|for|showing|depicting)/i, "media"],
    [/\bsub-?agents?\b|\bspawn\b|\bdelegate\b|\bparallel agents?\b/i, "agents"],
    [/\bconnect\b[^.\n]{0,40}\b(?:account|service|github|app|integration|oauth)/i, "services"],
    [/\.(?:patch|diff)\b/i, "services"],
    [/\b(?:design|visual|layout|responsive|ui|page|site)\b[^.\n]{0,40}\b(?:audit|review|check|overflow|qa|broken)\b|\b(?:audit|review|check)\b[^.\n]{0,25}\b(?:design|visual|layout|responsive|ui)\b|\b(?:horizontal overflow|broken images?|overlapping elements?|clipped text)\b|\bdesign_audit\b/i, "design"],
  ];
  for (const [re, g] of PRELOAD) if (re.test(prompt)) (session.loadedTools ??= new Set<string>()).add(g);

  // Models have no clock: without this they answer "today"/"latest" queries with
  // their training-cutoff year (e.g. searching "June 2025" in late 2026).
  const now = new Date();
  const dateLine = `\n\nCurrent date/time: ${now.toLocaleString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" })} (${now.toISOString()}). Resolve "today", "latest", "recent", dates and years from this — never assume the current year.`;

  let result;
  try {
    result = await runAgent(prompt, {
    provider,
    cwd: session.cwd,
    // session.history already ends with this prompt; runAgent appends it
    // itself, so pass the history without it to avoid a duplicate user message.
    history: session.history.slice(0, -1),
    systemPrompt: basePrompt + todoContext + loadContextFiles(session.cwd, { includeGlobal: session.includeGlobalContext !== false, activeSkills: session.activeSkills }) + memoryPrompt + dateLine,
    toolDefs: allDefs,
    maxSteps: opts.maxSteps ?? 500,
    contextWindow,
    compactProvider: side,
    signal: opts.signal,
    onNewMessage: (m) => {
      session.history.push(m);
      persist();
    },
    ctx: {
      approve,
      ask,
      todos: session.todos,
      mcp: session.mcpCtl,
      userId,
      loadedTools: (session.loadedTools ??= new Set<string>()),
      noGlobalSkills: session.noGlobalSkills,
      memoryUserOnly: session.memoryUserOnly,
      subagent: async (sp: string, readOnly: boolean) => {
        const childDefs = readOnly
          ? TOOLS.filter((d) => READONLY_TOOLS.has(d.name))
          : TOOLS.filter((d) => d.name !== "spawn_agent");
        const childOpts = {
          cwd: session.cwd,
          systemPrompt: (readOnly ? SUBAGENT_EXPLORE_PROMPT : SUBAGENT_ACT_PROMPT) + memoryPrompt + dateLine,
          toolDefs: childDefs,
          maxSteps: 25,
          signal: opts.signal,
          ctx: { approve: opts.approve, todos: session.todos, userId },
        };
        // Side work runs on the fast model when configured; if that provider
        // call fails outright, retry once on the main model.
        let used = side;
        let res;
        try {
          res = await runAgent(sp, { provider: side, ...childOpts });
        } catch (e) {
          if (side === provider) throw e;
          used = provider;
          res = await runAgent(sp, { provider, ...childOpts });
        }
        const cost = estimateCost(used.def.id, used.model, res.usage.input, res.usage.output, res.usage.cacheRead, res.usage.cacheWrite);
        session.usage.input += res.usage.input;
        session.usage.output += res.usage.output;
        log.record("subagent", { readOnly, model: used.model, input: res.usage.input, output: res.usage.output });
        if (cost != null) session.costUsd = (session.costUsd ?? 0) + cost;
        recordUsage(res.usage.input, res.usage.output, cost);
        const last = res.messages.at(-1);
        return last?.role === "assistant" ? (last.content ?? "") : "";
      },
    },
    events: {
      ...teeEvents(opts.events, log),
      onUsage: (i, o) => {
        session.usage.input += i;
        session.usage.output += o;
        opts.events?.onUsage?.(i, o);
        log.events.onUsage?.(i, o);
      },
    },
    images: opts.images?.length ? opts.images : undefined,
    reasoning: opts.reasoning,
    });
  } catch (e) {
    log.record("error", { message: e instanceof Error ? e.message : String(e) });
    log.close();
    throw e;
  }

  // result.messages were already appended to session.history via onNewMessage.
  session.steps += result.steps;

  const turnCost = estimateCost(provider.def.id, provider.model, result.usage.input, result.usage.output, result.usage.cacheRead, result.usage.cacheWrite);
  if (turnCost != null) session.costUsd = (session.costUsd ?? 0) + turnCost;
  recordUsage(result.usage.input, result.usage.output, turnCost);

  session.sessionFile = saveSession({
    file: session.sessionFile,
    provider: provider.def.id,
    model: provider.model,
    cwd: session.cwd,
    history: session.history,
    usage: session.usage,
    costUsd: session.costUsd,
    steps: session.steps,
    loadedTools: session.loadedTools ? [...session.loadedTools] : undefined,
    activeSkills: session.activeSkills,
  }, session.sessionDir);
  lastPersist = Date.now();

  // Provider failure reported by the agent loop: the partial turn is saved above
  // (so resume works), then the error surfaces to the caller.
  if (result.error) {
    log.record("error", { message: result.error, partial: true, steps: result.steps });
    log.record("turn", { steps: result.steps, cancelled: result.cancelled, usage: result.usage });
    log.close();
    throw new Error(result.error);
  }

  log.record("turn", { steps: result.steps, cancelled: result.cancelled, usage: result.usage });

  const last = result.messages.at(-1);
  const reply = last?.role === "assistant" ? (last.content ?? "") : "";
  log.record("reply", { text: reply.slice(0, 8_000) });
  log.close();
  return reply;
}

export async function fetchModelList(baseUrl: string): Promise<string[]> {
  try {
    const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    for (const u of [baseUrl.replace(/\/+$/, "") + "/models", root + "/api/tags"]) {
      const res = await fetch(u, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) continue;
      const d: any = await res.json();
      const names = (d.data ?? d.models ?? []).map((m: any) => String(m.id ?? m.name ?? "")).filter(Boolean);
      if (names.length) return names;
    }
  } catch {}
  return [];
}

export function ollamaApiRoot(): string {
  const cfgBase = readConfig().providers.ollama?.settings?.baseUrl;
  const defBase = getProvider("ollama")?.baseUrl ?? "http://localhost:11434/v1";
  const raw = (process.env.BROSAI_OLLAMA_URL?.trim() || process.env.OLLAMA_BASE_URL?.trim() || cfgBase || defBase).replace(/\/+$/, "");
  return raw.endsWith("/v1") ? raw.slice(0, -3) : raw;
}
