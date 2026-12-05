import { appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { brosDir } from "./config.ts";
import type { AgentEvents } from "./agent.ts";

/**
 * Extended per-run log: one JSONL file per agent turn under ~/.brosai/logs/.
 * Records the prompt, every status/tool_call/tool_result (with ok flag and
 * truncated output), per-step usage, approvals, compaction, and the final reply —
 * everything needed to reconstruct what the agent did and whether it worked.
 */

export function logsDir(): string {
  const d = join(brosDir(), "logs");
  if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

const ARGS_CHARS = 2_000;
const OUTPUT_CHARS = 8_000;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `…[${s.length - n} chars omitted]` : s);

export interface RunLogger {
  /** File this run is appended to. */
  file: string;
  /** AgentEvents that tee into the log (compose with caller's events). */
  events: AgentEvents;
  /** Write a non-stream record (prompt meta, approvals, compaction, errors). */
  record: (type: string, data?: Record<string, unknown>) => void;
  close: () => void;
}

export function createRunLogger(opts: {
  file?: string;
  session?: string | null;
  provider?: string;
  model?: string;
  cwd?: string;
  prompt?: string;
}): RunLogger {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = opts.file ?? join(logsDir(), `${stamp}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
  let textBuf = "";

  const write = (obj: Record<string, unknown>) => {
    try { appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n"); } catch {}
  };
  const flushText = () => {
    if (textBuf) { write({ type: "assistant_text", text: textBuf }); textBuf = ""; }
  };

  write({
    type: "run",
    session: opts.session ?? null,
    provider: opts.provider,
    model: opts.model,
    cwd: opts.cwd,
    prompt: opts.prompt != null ? clip(opts.prompt, 4_000) : undefined,
  });

  const record = (type: string, data?: Record<string, unknown>) => {
    flushText();
    write({ type, ...data });
  };

  return {
    file,
    record,
    events: {
      onText: (d) => {
        textBuf += d;
        if (textBuf.length > 200_000) flushText(); // bound memory on huge replies
      },
      onStatus: (s) => record("status", { text: s }),
      onToolStart: (name, args) => record("tool_call", { name, args: clip(args, ARGS_CHARS) }),
      onToolEnd: (name, result) =>
        record("tool_result", { name, ok: result.ok, output: clip(String(result.output ?? ""), OUTPUT_CHARS) }),
      onUsage: (input, output) => record("usage", { input, output }),
    },
    close: () => flushText(),
  };
}

/** Merge a RunLogger's events under caller-supplied events (both fire). */
export function teeEvents(base: AgentEvents | undefined, log: RunLogger): AgentEvents {
  const keys = ["onText", "onStatus", "onToolStart", "onToolEnd", "onUsage"] as const;
  const out: AgentEvents = { ...base };
  for (const k of keys) {
    const a = base?.[k] as ((...args: any[]) => void) | undefined;
    const b = log.events[k] as ((...args: any[]) => void) | undefined;
    if (a || b) out[k] = ((...args: any[]) => { a?.(...args); b?.(...args); }) as any;
  }
  return out;
}
