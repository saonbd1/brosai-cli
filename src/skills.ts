// Skill management: list/add/remove skills stored as <dir>/SKILL.md.
// Global skills live in ~/.brosai/skills, project skills in <cwd>/.brosai/skills.
// loadContextFiles() in prompt.ts injects only a name+description index; full
// bodies load on demand via the load_skill tool in tools/index.ts.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { brosDir } from "./config.ts";

export interface SkillInfo {
  name: string;
  scope: "global" | "project";
  path: string;
  description: string;
  chars: number;
}

export function globalSkillsDir(): string {
  return join(brosDir(), "skills");
}

export function projectSkillsDir(cwd: string): string {
  return join(resolve(cwd), ".brosai", "skills");
}

function sanitizeName(name: string): string {
  const n = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!n || n === "." || n === "..") throw new Error("Invalid skill name");
  return n;
}

/** Extract a one-line description from SKILL.md: frontmatter `description:` or first prose line. */
function describe(content: string): string {
  const fm = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (fm) {
    const d = fm[1].match(/^description:\s*["']?(.+?)["']?\s*$/m);
    if (d) return d[1].slice(0, 120);
  }
  for (const line of content.split("\n")) {
    const t = line.trim();
    if (t && !t.startsWith("#") && !t.startsWith("---") && !t.startsWith("name:") && !t.startsWith("description:")) {
      return t.slice(0, 120);
    }
  }
  return "";
}

function scanDir(dir: string, scope: "global" | "project"): SkillInfo[] {
  const out: SkillInfo[] = [];
  try {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir)) {
      const skillFile = join(dir, entry, "SKILL.md");
      try {
        if (!statSync(skillFile).isFile()) continue;
        const content = readFileSync(skillFile, "utf8");
        out.push({ name: entry, scope, path: skillFile, description: describe(content), chars: content.length });
      } catch {}
    }
  } catch {}
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function listSkills(cwd: string, includeGlobal = true): SkillInfo[] {
  return [...(includeGlobal ? scanDir(globalSkillsDir(), "global") : []), ...scanDir(projectSkillsDir(cwd), "project")];
}

export function getSkill(cwd: string, name: string): SkillInfo | null {
  const n = sanitizeName(name);
  for (const s of listSkills(cwd)) if (s.name === n) return s;
  return null;
}

export function readSkillFile(path: string): string {
  return readFileSync(path, "utf8");
}

/**
 * Write a skill. `content` is the SKILL.md body; frontmatter is added if absent.
 * scope "project" writes under <cwd>/.brosai/skills, "global" under ~/.brosai/skills.
 */
export function saveSkill(cwd: string, name: string, content: string, scope: "global" | "project" = "global"): SkillInfo {
  const n = sanitizeName(name);
  let body = content.trim();
  if (!body) throw new Error("Skill content is empty");
  if (!/^---\s*\n/.test(body)) {
    body = `---\nname: ${n}\ndescription: ${describe(body) || n}\n---\n\n${body}`;
  }
  const dir = scope === "project" ? projectSkillsDir(cwd) : globalSkillsDir();
  const skillDir = join(dir, n);
  mkdirSync(skillDir, { recursive: true });
  const path = join(skillDir, "SKILL.md");
  writeFileSync(path, body, { mode: 0o600 });
  return { name: n, scope, path, description: describe(body), chars: body.length };
}

export function removeSkill(cwd: string, name: string): boolean {
  const s = getSkill(cwd, name);
  if (!s) return false;
  rmSync(join(s.path, ".."), { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Per-workspace skill selection ("active" skills)
//
// The dashboard chatbox lets the user multi-select skills and activate them for
// the session; only selected skills are indexed in the system prompt. Selected
// sets persist per workspace in ~/.brosai/session-skills.json so they survive
// restarts and re-hydrate when a session for that workspace is resumed.
// ---------------------------------------------------------------------------

interface SelectionIndex {
  version: 1;
  workspaces: Record<string, { selected: string[]; updatedAt: string }>;
}

function selectionIndexPath(): string {
  return join(brosDir(), "session-skills.json");
}

function normWsKey(cwd: string): string {
  return resolve(cwd).replace(/[\\/]+$/, "").toLowerCase();
}

function readSelectionIndex(): SelectionIndex {
  try {
    const d = JSON.parse(readFileSync(selectionIndexPath(), "utf8"));
    if (d?.version === 1 && d.workspaces && typeof d.workspaces === "object") return d as SelectionIndex;
  } catch {}
  return { version: 1, workspaces: {} };
}

function writeSelectionIndex(idx: SelectionIndex): void {
  try {
    const p = selectionIndexPath();
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(idx), { mode: 0o600 });
    renameSync(tmp, p);
  } catch {}
}

/** Skill names selected for this workspace, in selection order. */
export function getSelectedSkills(cwd: string): string[] {
  return readSelectionIndex().workspaces[normWsKey(cwd)]?.selected ?? [];
}

export function setSelectedSkills(cwd: string, names: string[]): string[] {
  const clean = [...new Set(names.map((n) => sanitizeName(String(n))).filter(Boolean))];
  const idx = readSelectionIndex();
  const key = normWsKey(cwd);
  if (clean.length) idx.workspaces[key] = { selected: clean, updatedAt: new Date().toISOString() };
  else delete idx.workspaces[key];
  writeSelectionIndex(idx);
  return clean;
}

/**
 * Filter to skills that still exist on disk (selections outlive uninstalls).
 * Selection is a filter, not an add: with a selection active, unselected skills
 * stay installed but are hidden from the skill index.
 */
export function resolveActiveSkills(cwd: string, includeGlobal = true): SkillInfo[] {
  const all = listSkills(cwd, includeGlobal);
  const selected = new Set(getSelectedSkills(cwd));
  if (!selected.size) return all;
  const active = all.filter((s) => selected.has(s.name));
  const missing = [...selected].filter((n) => !all.some((s) => s.name === n));
  if (missing.length) {
    // Prune uninstalls lazily so the stored selection stays truthful.
    setSelectedSkills(cwd, active.map((s) => s.name));
  }
  return active;
}
