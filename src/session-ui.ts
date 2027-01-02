import { saveSession } from "./session.ts";
import { MarkdownRenderer } from "./markdown.ts";
import { runRuntimeTurn } from "./runtime.ts";
import { cachedContextWindow, guessContextWindow, warmContextWindow } from "./modelctx.ts";
import type { AgentEvents } from "./agent.ts";
import type { ChatMessage } from "./providers/index.ts";
import type { TodoItem, ToolDef, ToolContext } from "./tools/index.ts";
import type { ResolvedProvider } from "./secrets.ts";
import { C, ask, type CliOpts } from "./ui.ts";
import { securityMode } from "./config.ts";
import { isAllowlisted, isReadOnlyCommand } from "./allow.ts";

export function makeApprover(state: { all: boolean; approved: Set<string> }) {
  const trusted = securityMode() === "trusted";
  return async (cmd: string) => {
    if (trusted || state.all || state.approved.has(cmd) || isAllowlisted(cmd) || isReadOnlyCommand(cmd)) return true;
    const ans = await ask(`${C.yellow(`run command? ${cmd}`)}\n  [y=once n=deny a=all-session] `);
    if (/^a/i.test(ans)) { state.all = true; return true; }
    if (!/^y/i.test(ans)) { console.log(C.dim("  denied")); return false; }
    state.approved.add(cmd);
    return true;
  };
}

/** Interactive asker for ask_question: numbered options or free text; "" means nobody answered. */
export async function askUser(q: { question: string; options?: string[] }): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const opts = q.options?.length ? q.options : [];
  const list = opts.length ? `\n${opts.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}\n  (number or type your own)` : "";
  const ans = await ask(`${C.cyan("?")} ${q.question}${list}\n${C.dim(">")} `);
  if (!ans) return null;
  if (/^\d+$/.test(ans)) {
    const n = Number(ans);
    if (n >= 1 && n <= opts.length) return opts[n - 1];
  }
  return ans;
}


export interface Session {
  provider: ResolvedProvider;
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
  mcpActivated?: Set<string>;
  loadedTools?: Set<string>;
  pendingImages?: string[];
  /** Skill names the user activated for this session (chatbox selector). */
  activeSkills?: string[];
}

export function makeEvents(session: Session, jsonMode: boolean, raw = false) {
  if (jsonMode) {
    return {
      onText: (d: string) => console.log(JSON.stringify({ type: "text", delta: d })),
      onToolStart: (name: string, args: string) => {
        let parsed: any = args;
        try { parsed = JSON.parse(args); } catch {}
        console.log(JSON.stringify({ type: "tool_start", name, args: parsed }));
      },
      onToolEnd: (name: string, result: any) => {
        console.log(JSON.stringify({ type: "tool_end", name, ok: result.ok, output: result.output.slice(0, 2000) }));
      },
      onUsage: (i: number, o: number) => {
        console.log(JSON.stringify({ type: "usage", input: i, output: o }));
      },
      onStatus: (s: string) => console.log(JSON.stringify({ type: "status", text: s })),
    };
  }
  const md = new MarkdownRenderer();
  const toolStart = new Map<string, number[]>();
  return {
    onText: (d: string) => process.stdout.write(raw ? d : md.push(d)),
    onToolStart: (name: string, args: string) => {
      if (!raw) process.stdout.write(md.flush());
      const q = toolStart.get(name) ?? [];
      q.push(Date.now());
      toolStart.set(name, q);
      let short = args;
      try {
        const p = JSON.parse(args);
        short = p.command ?? p.path ?? p.file ?? p.pattern ?? p.url ?? p.query ?? JSON.stringify(p).slice(0, 80);
      } catch {}
      console.log(`\n${C.dim("+")} ${C.cyan(name)} ${C.dim(String(short).slice(0, 120))}`);
    },
    onToolEnd: (name: string, result: any) => {
      const q = toolStart.get(name);
      const t0 = q?.length ? q.shift() : undefined;
      if (q?.length === 0) toolStart.delete(name);
      const ms = t0 ? Date.now() - t0 : 0;
      const first = (result.output ?? "").split("\n").map((l: string) => l.trim()).find(Boolean) ?? "";
      const snippet = first ? ` · ${first.slice(0, 90)}` : "";
      console.log(C.dim(`  |- ${result.ok ? "ok" : "failed"} · ${ms}ms${ms >= 1000 ? " (" + (ms / 1000).toFixed(1) + "s)" : ""}${snippet}`));
    },
    onUsage: () => {},
    onStatus: (s: string) => process.stdout.write(C.dim(`\n· ${s} ·\n`)),
    flush: () => { if (!raw) process.stdout.write(md.flush()); },
  };
}

const GREETING_RE = /^\s*(hi+|hello+|hey+|yo|hiya|howdy|sup|greetings?|good\s+(morning|afternoon|evening|day))[!.,\s]*$/i;
const CANNED_GREETING = [
  "Hey! BrosAI at your service — what are we building today?",
  "Hi there! Your personal AI pair programmer, reporting for duty. What's the mission?",
  "Hello! BrosAI online — ask me anything, or just tell me what to break.",
  "Hey hey! Fresh session, zero baggage. What should we ship?",
];

function cannedGreeting(): string {
  return CANNED_GREETING[Math.floor(Math.random() * CANNED_GREETING.length)];
}

/** Set opts.contextWindow from the provider unless the user pinned it via --context-window / BROSAI_CONTEXT_WINDOW. */
export function syncContextWindow(opts: CliOpts, p: ResolvedProvider): void {
  if (process.env.BROSAI_CONTEXT_WINDOW || process.argv.includes("--context-window")) return;
  warmContextWindow(p.baseUrl, p.model, p.apiKey);
  opts.contextWindow = p.contextWindow ?? cachedContextWindow(p.baseUrl, p.model) ?? guessContextWindow(p.def.id, p.model);
}

export async function runTurn(session: Session, prompt: string, opts: CliOpts, extraImages: string[] = [], hooks?: { events?: AgentEvents; signal?: AbortSignal; reasoning?: string }): Promise<string> {
  const images = [...(opts.images ?? []), ...extraImages];
  const events = hooks?.events ?? makeEvents(session, opts.json, opts.raw);
  // Pure greetings skip the model entirely — instant canned reply, still
  // recorded in history so context stays coherent.
  if (!images.length && session.provider && GREETING_RE.test(prompt)) {
    const reply = cannedGreeting();
    session.history.push({ role: "user", content: prompt });
    session.history.push({ role: "assistant", content: reply });
    events.onText?.(reply);
    session.sessionFile = saveSession({
      file: session.sessionFile,
      provider: session.provider.def.id,
      model: session.provider.model,
      cwd: session.cwd,
      history: session.history,
      usage: session.usage,
      costUsd: session.costUsd,
      steps: session.steps,
      loadedTools: session.loadedTools ? [...session.loadedTools] : undefined,
      activeSkills: session.activeSkills,
    });
    return reply;
  }
  // Keep session cwd/mode in sync — /mode and cwd changes mutate opts, not session.
  session.cwd = opts.cwd;
  session.mode = opts.mode;
  const reply = await runRuntimeTurn(session, prompt, {
    maxSteps: opts.maxSteps,
    contextWindow: opts.contextWindow,
    noCheckpoint: opts.noCheckpoint,
    images,
    signal: hooks?.signal,
    events,
    reasoning: hooks?.reasoning ?? opts.reasoning,
    approve: opts.approveFn ?? (opts.yes ? () => true : makeApprover(session.approveState)),
    ask: opts.askFn ?? (opts.json ? undefined : askUser),
    onCompacted: (before, after) => { if (!opts.json) console.log(C.dim(`(context compacted: ${before} -> ${after} messages)`)); },
  });
  (events as any).flush?.();
  return reply;
}
