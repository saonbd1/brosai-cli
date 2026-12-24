import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brosDir } from "./config.ts";

/**
 * Per-tool call statistics, persisted to ~/.brosai/toolstats.json.
 * Records count, errors, total/avg/max duration per tool name so slow or
 * flaky tools are visible instead of buried in per-turn logs.
 */

interface ToolStat {
  count: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
  lastSeen: string;
}

export interface ToolStatRow {
  name: string;
  count: number;
  errors: number;
  avgMs: number;
  maxMs: number;
  /** avg >= 1s over >= 3 calls — candidate for caching/replacing. */
  slow: boolean;
}

const MAX_TOOLS = 200;
let cache: Record<string, ToolStat> | null = null;
let dirty = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function file(): string {
  return join(brosDir(), "toolstats.json");
}

function load(): Record<string, ToolStat> {
  if (cache) return cache;
  try {
    cache = existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : {};
  } catch {
    cache = {};
  }
  return cache!;
}

function flush() {
  if (!dirty || !cache) return;
  dirty = false;
  try {
    const dir = brosDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file(), JSON.stringify(cache));
  } catch {}
}

/** Record one tool call's wall-clock duration and outcome. Cheap: in-memory + debounced disk write. */
export function recordToolCall(name: string, ms: number, ok: boolean): void {
  const all = load();
  const s = (all[name] ??= { count: 0, errors: 0, totalMs: 0, maxMs: 0, lastMs: 0, lastSeen: "" });
  s.count++;
  if (!ok) s.errors++;
  s.totalMs += ms;
  s.maxMs = Math.max(s.maxMs, ms);
  s.lastMs = ms;
  s.lastSeen = new Date().toISOString();
  dirty = true;
  if (Object.keys(all).length > MAX_TOOLS) {
    // Bound the file: drop the least-recently-seen entries beyond the cap.
    const entries = Object.entries(all).sort((a, b) => a[1].lastSeen.localeCompare(b[1].lastSeen));
    for (const [k] of entries.slice(0, entries.length - MAX_TOOLS)) delete all[k];
  }
  saveTimer ??= setTimeout(() => { saveTimer = undefined; flush(); }, 5_000);
  saveTimer.unref?.();
}

/** Snapshot for dashboards/APIs: sorted by total time spent, slowest contributors first. */
export function toolStats(limit = 50): ToolStatRow[] {
  const all = load();
  return Object.entries(all)
    .map(([name, s]) => ({
      name,
      count: s.count,
      errors: s.errors,
      avgMs: Math.round(s.totalMs / s.count),
      maxMs: s.maxMs,
      slow: s.count >= 3 && s.totalMs / s.count >= 1000,
    }))
    .sort((a, b) => b.count * b.avgMs - a.count * a.avgMs)
    .slice(0, limit);
}

/** Force-persist pending stats (call on shutdown paths that matter). */
export function flushToolStats(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = undefined;
  flush();
}
