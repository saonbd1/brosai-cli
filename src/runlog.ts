import { appendFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync, renameSync, writeFileSync } from "node:fs";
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

/* ------------------------------------------------------------------ */
/* Secret redaction: logs keep prompts and tool output, which can hold credentials */
/* ------------------------------------------------------------------ */

const REDACTIONS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED:private-key]"],
  [/\bsk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{16,}/g, "[REDACTED:api-key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g, "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, "[REDACTED:github-token]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:aws-key-id]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:slack-token]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:google-key]"],
  [/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, "[REDACTED:telegram-token]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:jwt]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{16,}/gi, "$1 [REDACTED]"],
  [/(https?:\/\/)[^\s\/:@]+:[^\s\/@]+@/g, "$1[REDACTED]@"],
  // NAME=value / "name": "value" for credential-looking names (value >= 8 chars to avoid noise like max_tokens=4096).
  // Name affixes are BOUNDED ({0,40}): an open-ended prefix is quadratic on long base64-like runs.
  [/\b([A-Za-z0-9_.-]{0,40}(?:api[_-]?key|secret|token|passw(?:or)?d|pwd|private[_-]?key|access[_-]?key|authorization)[A-Za-z0-9_.-]{0,40})(["']?\s*[:=]\s*["']?)([^\s"',;&]{8,})/gi, "$1$2[REDACTED]"],
];

export function redactSecrets(s: string): string {
  let out = s;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

function redactDeep(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return redactSecrets(v);
  if (depth > 6 || v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1));
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = redactDeep(x, depth + 1);
  return o;
}

/* ------------------------------------------------------------------ */
/* Retention: logs must not grow forever */
/* ------------------------------------------------------------------ */

export interface PruneOptions { maxAgeDays?: number; maxTotalMB?: number; keepNewest?: number; protect?: string; now?: number }
export interface PruneResult { deleted: number; freedBytes: number; kept: number }

const envNum = (v: string | undefined, d: number) => {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : d;
};

/**
 * Delete old run logs. Defaults: older than 30 days (BROSAI_LOG_RETENTION_DAYS, 0 = never by age),
 * then oldest-first until the folder is under 200 MB (BROSAI_LOG_MAX_MB, 0 = no cap).
 * The newest `keepNewest` files and `protect` are never deleted. Only *.jsonl files are touched.
 */
export function pruneLogs(opts: PruneOptions = {}): PruneResult {
  const maxAgeDays = opts.maxAgeDays ?? envNum(process.env.BROSAI_LOG_RETENTION_DAYS, 30);
  const maxTotalMB = opts.maxTotalMB ?? envNum(process.env.BROSAI_LOG_MAX_MB, 200);
  const keepNewest = opts.keepNewest ?? 20;
  const now = opts.now ?? Date.now();
  const dir = logsDir();
  let files: Array<{ path: string; mtime: number; size: number }> = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(dir, name);
      try { const st = statSync(path); if (st.isFile()) files.push({ path, mtime: st.mtimeMs, size: st.size }); } catch {}
    }
  } catch { return { deleted: 0, freedBytes: 0, kept: 0 }; }
  files.sort((a, b) => b.mtime - a.mtime); // newest first
  let deleted = 0, freed = 0;
  const remove = (f: { path: string; size: number }) => { try { unlinkSync(f.path); deleted++; freed += f.size; return true; } catch { return false; } };
  const candidates = files.slice(keepNewest).filter((f) => f.path !== opts.protect);
  const gone = new Set<string>();
  if (maxAgeDays > 0) for (const f of candidates) if (now - f.mtime > maxAgeDays * 86_400_000 && remove(f)) gone.add(f.path);
  if (maxTotalMB > 0) {
    let total = files.filter((f) => !gone.has(f.path)).reduce((n, f) => n + f.size, 0);
    for (const f of [...candidates].reverse()) { // oldest first
      if (total <= maxTotalMB * 1024 * 1024) break;
      if (gone.has(f.path)) continue;
      if (remove(f)) { gone.add(f.path); total -= f.size; }
    }
  }
  return { deleted, freedBytes: freed, kept: files.length - gone.size };
}

let prunedThisProcess = false;
const PRUNE_INTERVAL_MS = 6 * 3_600_000;

/** Best-effort housekeeping: at most once per process and once per 6 hours across processes. */
function pruneLogsOnce(protect: string): void {
  if (prunedThisProcess) return;
  prunedThisProcess = true;
  try {
    const marker = join(logsDir(), ".last-prune");
    try { if (Date.now() - statSync(marker).mtimeMs < PRUNE_INTERVAL_MS) return; } catch {}
    pruneLogs({ protect });
    writeFileSync(marker, String(Date.now()), { mode: 0o600 });
  } catch {}
}

const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** A single session log can grow across many turns: move an oversized one aside so pruning can reclaim it. */
function rotateIfHuge(file: string): void {
  try {
    if (statSync(file).size > MAX_FILE_BYTES) {
      renameSync(file, file.replace(/\.jsonl$/, "") + "." + new Date().toISOString().replace(/[:.]/g, "-") + ".rotated.jsonl");
    }
  } catch {}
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
  pruneLogsOnce(file);
  rotateIfHuge(file);

  const write = (obj: Record<string, unknown>) => {
    // redact BEFORE serialising so secrets inside nested JSON strings are caught; 0600 on creation
    try { appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...(redactDeep(obj) as object) }) + "\n", { mode: 0o600 }); } catch {}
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
