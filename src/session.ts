import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync, chmodSync, renameSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { brosDir } from "./config.ts";
import type { ChatMessage } from "./providers/index.ts";

export interface SavedSession {
  version: 1;
  createdAt: string;
  updatedAt: string;
  provider: string;
  model: string;
  cwd: string;
  history: ChatMessage[];
  usage?: { input: number; output: number };
  costUsd?: number | null;
  steps?: number;
  /** Deferred tool groups the session activated via load_tools/PRELOAD. */
  loadedTools?: string[];
  /** Skill names activated via the dashboard chatbox selector. */
  activeSkills?: string[];
}

export function sessionDir(): string {
  const d = join(brosDir(), "sessions");
  if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

/** Sessions dir inside an explicit root (tenant workspaces) instead of ~/.brosai. */
export function sessionDirIn(root: string): string {
  const d = join(root, "sessions");
  if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

// Listing metadata kept out of the session files themselves, so `brosai sessions`
// doesn't have to parse every (potentially multi-MB) history JSON.
interface SessionIndexEntry {
  file: string;
  updatedAt: string;
  provider: string;
  model: string;
  cwd: string;
  turns: number;
  /** First user message, whitespace-collapsed — shown as the session title. */
  title?: string;
}

function deriveTitle(history: ChatMessage[]): string | undefined {
  const first = history.find((m) => m.role === "user" && m.content?.trim());
  const t = first?.content?.replace(/\s+/g, " ").trim().slice(0, 60);
  return t || undefined;
}

function indexPath(dir?: string): string {
  return join(dir ?? brosDir(), "sessions-index.json");
}

function readIndex(dir?: string): Record<string, SessionIndexEntry> {
  try {
    const d = JSON.parse(readFileSync(indexPath(dir), "utf8"));
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
}

function writeIndex(idx: Record<string, SessionIndexEntry>, dir?: string): void {
  try {
    const p = indexPath(dir);
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(idx), { mode: 0o600 });
    renameSync(tmp, p);
  } catch {}
}

function sessionFile(name: string, dir?: string): string {
  const file = name.endsWith(".json") ? name : `${name}.json`;
  // Reject traversal: only plain basenames inside the sessions dir are valid.
  if (file !== basename(file) || file.includes("..")) throw new Error(`invalid session file: ${name}`);
  const root = resolve(dir ? sessionDirIn(dir) : sessionDir());
  const p = resolve(root, file);
  if (!p.startsWith(root + sep)) throw new Error(`invalid session file: ${name}`);
  return p;
}

export function saveSession(s: Omit<SavedSession, "version" | "createdAt" | "updatedAt"> & { file?: string }, dir?: string): string {
  const sdir = dir ? sessionDirIn(dir) : sessionDir();
  const now = new Date().toISOString();
  let file = s.file;
  let createdAt = now;
  if (file && existsSync(sessionFile(file, dir))) {
    try {
      const prev = JSON.parse(readFileSync(sessionFile(file, dir), "utf8"));
      createdAt = prev.createdAt ?? now;
    } catch {}
  } else {
    const stamp = now.replace(/[:.]/g, "-");
    file = `${stamp}-${Math.random().toString(36).slice(2, 8)}.json`;
  }
  const data: SavedSession = {
    version: 1, createdAt, updatedAt: now, provider: s.provider, model: s.model, cwd: s.cwd, history: s.history,
    ...(s.usage ? { usage: s.usage } : {}),
    ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
    ...(s.steps !== undefined ? { steps: s.steps } : {}),
    ...(s.loadedTools?.length ? { loadedTools: s.loadedTools } : {}),
    ...(s.activeSkills?.length ? { activeSkills: s.activeSkills } : {}),
  };
  const p = sessionFile(file, dir);
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 }); // compact JSON — history can be large
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, p);
  const idx = readIndex(dir);
  const old = idx[file];
  idx[file] = { file, updatedAt: now, provider: s.provider, model: s.model, cwd: s.cwd, turns: s.history.length, title: old?.title ?? deriveTitle(s.history) };
  writeIndex(idx, dir);
  return file;
}

export function deleteSession(file: string, dir?: string): boolean {
  try {
    const p = sessionFile(file, dir);
    if (!existsSync(p)) return false;
    unlinkSync(p);
    const idx = readIndex(dir);
    if (idx[file]) { delete idx[file]; writeIndex(idx, dir); }
    return true;
  } catch {
    return false;
  }
}

export function loadSession(file?: string, dir?: string): SavedSession | null {
  try {
    let p: string;
    if (file) {
      p = sessionFile(file, dir);
      if (!existsSync(p)) return null;
    } else {
      const files = readdirSync(dir ? sessionDirIn(dir) : sessionDir()).filter((f) => f.endsWith(".json")).sort();
      if (!files.length) return null;
      p = join(dir ? sessionDirIn(dir) : sessionDir(), files[files.length - 1]);
    }
    const d = JSON.parse(readFileSync(p, "utf8"));
    if (d?.version !== 1 || !Array.isArray(d.history)) return null;
    return d as SavedSession;
  } catch {
    return null;
  }
}

export function listSessions(dir?: string): { file: string; updatedAt: string; provider: string; model: string; cwd: string; turns: number; title?: string }[] {
  try {
    const sdir = dir ? sessionDirIn(dir) : sessionDir();
    const idx = readIndex(dir);
    const indexed = Object.values(idx)
      .filter((e) => e.file.endsWith(".json") && existsSync(join(sdir, e.file)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 50);
    // Index covers sessions saved since it was introduced; fall back to a full
    // scan when it's missing entries (e.g. sessions written by older versions).
    const onDisk = new Set(readdirSync(sdir).filter((f) => f.endsWith(".json")));
    const missing = [...onDisk].filter((f) => !idx[f]);
    if (!missing.length) return indexed;
    const scanned = missing
      .sort()
      .reverse()
      .map((f) => {
        try {
          const d = JSON.parse(readFileSync(join(sdir, f), "utf8"));
          return { file: f, updatedAt: d.updatedAt ?? "", provider: d.provider ?? "", model: d.model ?? "", cwd: d.cwd ?? "", turns: d.history?.length ?? 0, title: deriveTitle(d.history ?? []) };
        } catch { return null; }
      })
      .filter(Boolean) as SessionIndexEntry[];
    return [...indexed, ...scanned].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 50);
  } catch {
    return [];
  }
}
