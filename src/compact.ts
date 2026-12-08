import { chatOnce, type ChatMessage } from "./providers/index.ts";
import type { ResolvedProvider } from "./secrets.ts";

/** Rough token estimate: ~3.5 chars per token (code/JSON tokenizes denser than prose). */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) chars += JSON.stringify({ ...m, images: m.images?.length ? `[${m.images.length} image(s)]` : undefined }).length;
  return Math.ceil(chars / 3.5);
}

const SUMMARIZE_PROMPT = `You are compressing a coding-agent conversation to save context. Summarize the conversation so far, preserving:
- the user's goal and requirements
- decisions made and why
- files created/modified and key contents or diffs
- commands run and their outcomes
- current state and next steps
Be dense and factual. Output only the summary.`;

// Tool results dominate history size (each can be ~15k chars) but are only
// useful while recent — the model can always re-read a file or re-run a
// command. Once a result is well behind the tail, stub it out.
const TOOL_PRUNE_KEEP = 15;
const TOOL_PRUNE_MIN_CHARS = 800;

export function pruneOldToolOutputs(messages: ChatMessage[]): void {
  const cutoff = messages.length - TOOL_PRUNE_KEEP;
  for (let i = 1; i < cutoff; i++) {
    const m = messages[i];
    if (m.role === "tool" && typeof m.content === "string" && m.content.length > TOOL_PRUNE_MIN_CHARS) {
      m.content = `[${m.name ?? "tool"} output omitted — ${m.content.length} chars]`;
    }
  }
}

export interface CompactionResult {
  messages: ChatMessage[];
  /** "none" = unchanged (under budget or impossible); "summarized" = model summary; "truncated" = summarize failed, oldest messages dropped. */
  action: "none" | "summarized" | "truncated";
  before: number;
  after: number;
}

const TRUNCATED_NOTE = "[Earlier conversation was truncated to fit the context window — summarization was unavailable. Re-read files or re-run commands if you need details from before this point.]";

// After a summarize failure, don't pay the timeout cost again for a while —
// slow providers (e.g. CPU colibri) can take minutes to fail, once per turn.
const SUMMARIZE_COOLDOWN_MS = 10 * 60_000;
const summarizeCooldown = new Map<string, number>();
const cooldownKey = (p: ResolvedProvider) => `${p.def.id}:${p.model}`;

async function summarize(provider: ResolvedProvider, serialized: string): Promise<string | null> {
  try {
    const res = await chatOnce(provider, {
      messages: [
        { role: "system", content: SUMMARIZE_PROMPT },
        { role: "user", content: `Conversation to summarize:\n\n${serialized}` },
      ],
      tools: [],
      maxTokens: 2048,
    });
    return res.content?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * If history exceeds ~80% of maxTokens, summarize the older portion via the
 * provider and keep the most recent messages verbatim. When summarization
 * fails, falls back to hard-truncating the oldest messages at tool-group
 * boundaries so the history always shrinks back under budget.
 */
export async function compactHistory(
  provider: ResolvedProvider,
  history: ChatMessage[],
  maxTokens: number,
  force = false,
  fallback?: ResolvedProvider,
): Promise<CompactionResult> {
  const done = (messages: ChatMessage[], action: CompactionResult["action"]): CompactionResult =>
    ({ messages, action, before: history.length, after: messages.length });
  const budget = Math.floor(maxTokens * 0.8);
  if (!force && estimateTokens(history) <= budget) return done(history, "none");

  // Keep the last ~10 messages. The split must not land inside a tool group:
  // a "tool" result is only valid next to its assistant tool_call, so scan back
  // to the first non-tool message. Any non-tool role (user or assistant) is a
  // clean boundary — this also lets a first turn (one user message) compact.
  let cut = Math.max(0, history.length - 10);
  while (cut > 0 && history[cut]?.role === "tool") cut--;
  if (cut === 0) return done(history, "none"); // can't find a safe split

  const older = history.slice(0, cut);
  const tail = history.slice(cut);

  // Serialize older messages, capped so the summarization call itself fits
  let serialized = "";
  for (const m of older) {
    const line = `${m.role}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}${m.tool_calls ? " [tool_calls]" : ""}\n`;
    if (serialized.length + line.length > 64_000) { serialized += "…[truncated]"; break; }
    serialized += line;
  }

  // Try the requested provider first (usually the fast model); on failure or an
  // empty summary, fall back to the main model once. Skip entirely during the
  // post-failure cooldown — a dead/slow provider would otherwise burn minutes
  // in timeouts on every compaction attempt.
  let summary: string | null = null;
  const key = cooldownKey(provider);
  if (Date.now() >= (summarizeCooldown.get(key) ?? 0)) {
    summary = await summarize(provider, serialized);
    if (!summary && fallback && fallback !== provider) summary = await summarize(fallback, serialized);
    if (!summary) summarizeCooldown.set(key, Date.now() + SUMMARIZE_COOLDOWN_MS);
  }
  if (summary) {
    return done([
      { role: "user", content: `[Summary of earlier conversation — details may be compressed]\n${summary}` },
      { role: "assistant", content: "Understood. Continuing from the summary." },
      ...tail,
    ], "summarized");
  }

  // Summarization unavailable — deterministic fallback: drop the older portion
  // and keep shrinking the tail (at safe boundaries) until it fits the budget.
  // Better a lossy history the model can actually read than an oversized one
  // it silently fails on.
  if (estimateTokens(history) <= budget) return done(history, "none");
  const note: ChatMessage = { role: "user", content: TRUNCATED_NOTE };
  let kept = tail;
  while (kept.length > 2 && estimateTokens([note, ...kept]) > budget) {
    let i = 1;
    while (i < kept.length && kept[i].role === "tool") i++;
    if (i >= kept.length) break;
    kept = kept.slice(i);
  }
  return done([note, ...kept], "truncated");
}
