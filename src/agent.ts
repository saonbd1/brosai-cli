import { chatStream, type ChatMessage, type ToolSpec } from "./providers/index.ts";
import { compactHistory, estimateTokens, pruneOldToolOutputs } from "./compact.ts";
import { runTool, toolSpecs, TOOLS, type ToolContext, type ToolDef, type ToolResult } from "./tools/index.ts";
import { recordStep, stepEstimate } from "./perf.ts";
import { recordToolCall } from "./toolstats.ts";
import type { ResolvedProvider } from "./secrets.ts";
import { guessContextWindow } from "./modelctx.ts";

export interface AgentEvents {
  onText?: (delta: string) => void;
  onToolStart?: (name: string, args: string, callId?: string) => void;
  onToolEnd?: (name: string, result: ToolResult, callId?: string) => void;
  onUsage?: (input: number, output: number) => void;
  /** Phase updates for UIs: "step N", "compacting context", etc. */
  onStatus?: (text: string) => void;
}

export interface AgentOptions {
  provider: ResolvedProvider;
  cwd: string;
  history?: ChatMessage[];
  systemPrompt?: string;
  maxSteps?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  tools?: ToolSpec[];
  /** Static list, or a getter re-evaluated each step so hot-added tools (e.g. new MCP servers) become available mid-turn. */
  toolDefs?: ToolDef[] | (() => ToolDef[]);
  ctx?: Partial<ToolContext>;
  events?: AgentEvents;
  /** Data-URL images attached to this turn's user message. */
  images?: string[];
  /** Model context window; enables mid-turn compaction when history grows too large. */
  contextWindow?: number;
  /** Cheaper model for mid-turn compaction summaries; falls back to `provider` on failure. */
  compactProvider?: ResolvedProvider;
  /** Called for each message the agent produces (assistant/tool) as it happens, so hosts can persist progress incrementally. */
  onNewMessage?: (m: ChatMessage) => void;
  /** Reasoning effort hint for the model: "high" | "medium" | "low" | "none". */
  reasoning?: string;
}

export interface AgentResult {
  messages: ChatMessage[];
  steps: number;
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  cancelled: boolean;
  /** Set when a provider failure ended the turn mid-flight; the partial messages above are still valid. */
  error?: string;
}

const PARALLEL_SAFE = new Set(["read_file", "glob", "grep", "list_dir", "web_fetch", "load_skill", "web_search", "mcp_list"]);
const MAX_PARALLEL = 5;

/** True when a call cannot change workspace state and never prompts, so it may run alongside its neighbours. */
function parallelSafe(tc: { name: string; arguments: string }, defs: ToolDef[]): boolean {
  if (PARALLEL_SAFE.has(tc.name)) return true;
  if (tc.name === "memory") { try { return JSON.parse(tc.arguments || "{}").action === "view"; } catch { return false; } }
  if (tc.name === "spawn_agent") { try { return JSON.parse(tc.arguments || "{}").read_only === true; } catch { return false; } }
  // MCP tools flagged readOnlyHint by the server, plus any built-in marked readOnly.
  const def = defs.find((d) => d.name === tc.name);
  return def?.readOnly === true;
}

export async function runAgent(prompt: string, opts: AgentOptions): Promise<AgentResult> {
  const resolveDefs = () => (typeof opts.toolDefs === "function" ? opts.toolDefs() : opts.toolDefs ?? TOOLS);
  const ctx: ToolContext = { cwd: opts.cwd, ...opts.ctx, signal: opts.signal };
  const maxSteps = opts.maxSteps ?? 500;

  const messages: ChatMessage[] = [
    { role: "system", content: opts.systemPrompt ?? "" },
    ...(opts.history ?? []),
    { role: "user", content: prompt, images: opts.images?.length ? opts.images : undefined },
  ];

  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let steps = 0;
  let cancelled = false;
  // Messages produced by THIS turn, collected separately: mid-turn compaction
  // splices `messages`, so positional slicing can't be trusted to find them.
  const newMsgs: ChatMessage[] = [];
  const pushNew = (m: ChatMessage) => { messages.push(m); newMsgs.push(m); opts.onNewMessage?.(m); };
  // Compact at most once per turn: if history is still over budget afterwards
  // it's because the kept tail dominates, and re-summarizing every step just
  // burns tokens without shrinking anything.
  let compactedThisTurn = false;
  // Per-provider step telemetry: makes slow models legible instead of looking hung.
  const perfKey = opts.provider.def.id + ":" + opts.provider.model;
  let lastStep: { ms: number; tps: number } | null = null;

  while (steps < maxSteps) {
    steps++;
    const defs = resolveDefs();
    ctx.toolDefs = defs;
    const tools = opts.tools ?? defs.map(({ name, description, parameters }) => ({ name, description, parameters }));
    let turnContent = "";
    const toolCalls: { id: string; name: string; arguments: string }[] = [];

    // Pruning rewrites old tool outputs, which breaks the prompt-cache prefix —
    // so batch it: only once we're past ~60% of the window, then stub every
    // eligible output in one pass. Below the threshold history stays byte-stable.
    const ctxWindow = opts.contextWindow ?? opts.provider.contextWindow ?? guessContextWindow(opts.provider.def.id, opts.provider.model);
    if (estimateTokens(messages) > ctxWindow * 0.6) pruneOldToolOutputs(messages);
    // Mid-turn compaction: one turn can grow history far past the window (500 steps
    // × tool outputs), and turn-start compaction alone can't catch that. Check before
    // every model call; compactHistory early-returns cheaply when under budget.
    if (opts.contextWindow && steps > 1 && !compactedThisTurn) {
      const rest = messages.slice(1);
      const budget = Math.floor(opts.contextWindow * 0.8);
      // Only pay for the check when it's plausibly over budget — keeps the
      // status line honest and avoids a summarize call every single step.
      if (estimateTokens(rest) > budget) {
        compactedThisTurn = true;
        opts.events?.onStatus?.("compacting context");
        // Pass the full window — compactHistory applies its 0.8 budget factor itself.
        const compacted = await compactHistory(opts.compactProvider ?? opts.provider, rest, opts.contextWindow, false, opts.provider);
        if (compacted.action !== "none") {
          messages.splice(1, messages.length - 1, ...compacted.messages);
          opts.events?.onText?.("\n\n_(context " + (compacted.action === "summarized" ? "compacted" : "truncated — summarization unavailable") + ")_\n\n");
        }
      }
    }

    const est = stepEstimate(perfKey);
    const estTxt = est ? " · ~" + Math.max(1, Math.round(est.avgMs / 1000)) + "s/step" : "";
    const lastTxt = lastStep ? " · last " + Math.round(lastStep.ms / 1000) + "s" + (lastStep.tps ? "/" + lastStep.tps.toFixed(1) + "t/s" : "") : "";
    opts.events?.onStatus?.("step " + steps + estTxt + lastTxt);
    const stepStart = Date.now();
    let stepIn = 0, stepOut = 0;
    try {
      for await (const ev of chatStream(opts.provider, { messages, tools, signal: opts.signal, maxTokens: opts.maxTokens, reasoning: opts.reasoning })) {
        if (ev.type === "text") { turnContent += ev.delta; opts.events?.onText?.(ev.delta); }
        else if (ev.type === "tool_call") toolCalls.push({ id: ev.id, name: ev.name, arguments: ev.arguments });
        else if (ev.type === "usage") {
          stepIn = ev.input; stepOut = ev.output;
          usage.input += ev.input; usage.output += ev.output;
          usage.cacheRead += ev.cacheRead ?? 0; usage.cacheWrite += ev.cacheWrite ?? 0;
          opts.events?.onUsage?.(ev.input, ev.output);
        }
        else if (ev.type === "warning") opts.events?.onText?.("\n\n_⚠ " + ev.message + "_\n\n");
        else if (ev.type === "error") throw new Error(ev.message);
      }
    } catch (e) {
      if (opts.signal?.aborted) { cancelled = true; break; }
      // Provider failure mid-turn: don't discard everything. Any partial text
      // becomes a (possibly unfinished) assistant message so the saved history
      // stays usable for resume, and the error is reported on the result.
      // Usage already counted this step's streamed tokens via onUsage.
      const msg = e instanceof Error ? e.message : String(e);
      if (turnContent || toolCalls.length) {
        pushNew({
          role: "assistant",
          content: turnContent || null,
          tool_calls: toolCalls.length
            ? toolCalls.map((tc) => ({ id: tc.id, type: "function" as const, function: { name: tc.name, arguments: tc.arguments } }))
            : undefined,
        });
        // Emitting tool_calls without results would corrupt history on resume.
        for (const tc of toolCalls) {
          pushNew({ role: "tool", tool_call_id: tc.id, name: tc.name, content: "Provider error before this tool ran" });
        }
      }
      return { messages: newMsgs, steps, usage, cancelled: false, error: msg };
    }
    if (opts.signal?.aborted) { cancelled = true; break; }
    {
      const ms = Date.now() - stepStart;
      recordStep(perfKey, ms, estimateTokens(messages), stepOut);
      lastStep = { ms, tps: ms > 500 && stepOut > 0 ? stepOut / (ms / 1000) : 0 };
    }

    pushNew({
      role: "assistant",
      content: turnContent || null,
      tool_calls: toolCalls.length
        ? toolCalls.map((tc) => ({ id: tc.id, type: "function" as const, function: { name: tc.name, arguments: tc.arguments } }))
        : undefined,
    });

    if (toolCalls.length === 0) break;

    // Read-only calls the model emitted together (e.g. 4x read_file, grep + glob) run concurrently;
    // anything that can change state keeps strict order. Results are appended in the original order.
    let i = 0;
    while (i < toolCalls.length) {
      // Every tool_call must get a tool message, even after Ctrl+C, or the saved history is invalid.
      if (cancelled || opts.signal?.aborted) {
        cancelled = true;
        for (; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          pushNew({ role: "tool", tool_call_id: tc.id, name: tc.name, content: "Cancelled by user before this tool ran" });
        }
        break;
      }
      let j = i + 1;
      // Consecutive read-only calls run concurrently, capped at MAX_PARALLEL per
      // batch; state-changing calls break the batch and run strictly in order.
      if (parallelSafe(toolCalls[i], defs)) while (j < toolCalls.length && j - i < MAX_PARALLEL && parallelSafe(toolCalls[j], defs)) j++;
      const batch = toolCalls.slice(i, j);
      for (const tc of batch) opts.events?.onToolStart?.(tc.name, tc.arguments, tc.id);
      const timed = async (tc: { id: string; name: string; arguments: string }) => {
        const t0 = Date.now();
        try {
          const r = await runTool(tc.name, tc.arguments, ctx);
          recordToolCall(tc.name, Date.now() - t0, r.ok);
          return r;
        } catch (e) {
          recordToolCall(tc.name, Date.now() - t0, false);
          throw e;
        }
      };
      // Identical read-only calls in one batch (model retrying the same read) run once.
      const dedup = new Map<string, Promise<ToolResult>>();
      const results = batch.length === 1
        ? [await timed(batch[0])]
        : await Promise.all(batch.map((tc) => {
            const key = tc.name + "\n" + tc.arguments;
            let p = dedup.get(key);
            if (!p) { p = timed(tc); dedup.set(key, p); }
            return p;
          }));
      batch.forEach((tc, k) => {
        opts.events?.onToolEnd?.(tc.name, results[k], tc.id);
        pushNew({ role: "tool", tool_call_id: tc.id, name: tc.name, content: results[k].output });
      });
      i = j;
      if (opts.signal?.aborted) cancelled = true;
    }
    if (cancelled) break;
  }

  return { messages: newMsgs, steps, usage, cancelled };
}
