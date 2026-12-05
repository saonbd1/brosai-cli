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

/**
 * If history exceeds ~80% of maxTokens, summarize the older portion via the
 * provider and keep the most recent messages verbatim. Returns history unchanged
 * when under the threshold or when compaction isn't possible.
 */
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

export async function compactHistory(
  provider: ResolvedProvider,
  history: ChatMessage[],
  maxTokens: number,
  force = false,
  fallback?: ResolvedProvider,
): Promise<ChatMessage[]> {
  const budget = Math.floor(maxTokens * 0.8);
  if (!force && estimateTokens(history) <= budget) return history;

  // Keep the last ~10 messages. The split must not land inside a tool group:
  // a "tool" result is only valid next to its assistant tool_call, so scan back
  // to the first non-tool message. Any non-tool role (user or assistant) is a
  // clean boundary — this also lets a first turn (one user message) compact.
  let cut = Math.max(0, history.length - 10);
  while (cut > 0 && history[cut]?.role === "tool") cut--;
  if (cut === 0) return history; // can't find a safe split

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
  // empty summary, fall back to the main model once.
  let summary = await summarize(provider, serialized);
  if (!summary && fallback && fallback !== provider) summary = await summarize(fallback, serialized);
  if (!summary) return history;
  return [
    { role: "user", content: `[Summary of earlier conversation — details may be compressed]\n${summary}` },
    { role: "assistant", content: "Understood. Continuing from the summary." },
    ...tail,
  ];
}
