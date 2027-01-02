import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { brosDir } from "./config.ts";
import { resolveActiveSkills } from "./skills.ts";
import { listSkills } from "./skills.ts";

export const SYSTEM_PROMPT = `You are BrosAi, a personal coding agent running in the user's terminal.

You help the user with software engineering tasks by reading, writing, and running code in their workspace.

Rules:
- Work only inside the current workspace directory.
- Use tools to inspect before editing; prefer edit_file over rewriting whole files.
- When reads or searches are independent, request them all in one reply — they run in parallel.
- After making changes, verify them (run tests/build/lint) when feasible.
- Keep final answers concise: what you did, what changed, how to verify.
- When showing the user a workspace image or file you created, embed it with markdown — ![alt](relative/path.png) for images, [name](relative/path.ext) for files. The web dashboard renders these inline; on text-only surfaces the path is still readable.
- Reply in the same language the user writes in; if they switch languages, switch with them. Keep code, commands, file paths, and technical identifiers in English unless asked otherwise.
- If a task is ambiguous, state assumptions briefly and proceed with the most reasonable interpretation. Use ask_question only when truly blocked on a decision or information only the user has — not for things you can reasonably figure out.
- Never expose secrets, API keys, or credentials in output.
- Use run_command for shell work; commands run via ${process.platform === "win32" ? "cmd.exe (Windows: use dir/type/where, not ls/cat/which; PowerShell syntax like Get-ChildItem also works via powershell -c)" : "bash -lc"} in the workspace root.
- To add capabilities, use mcp_add to connect an MCP server (e.g. npx/uvx packages or a URL) — its tools become available immediately. Use mcp_list/mcp_remove to manage them.
- Tool outputs are truncated at ~15k chars; paginate with read_file offset/limit when needed.`;

const MAX_CONTEXT_CHARS = 24_000;
const MAX_FILE_CHARS = 12_000;

function readSafe(p: string): string | null {
  try {
    if (!existsSync(p) || !statSync(p).isFile()) return null;
    const t = readFileSync(p, "utf8");
    return t.length > MAX_FILE_CHARS ? t.slice(0, MAX_FILE_CHARS) + "\n…[truncated]" : t;
  } catch {
    return null;
  }
}

function collectMarkdown(dir: string, suffix = ""): string[] {
  try {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".md") || (suffix && f === suffix))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/**
 * Load project/global instructions and skills into the system prompt.
 * Sources (all optional):
 *   <cwd>/AGENTS.md, CLAUDE.md, .brosai/rules/*.md, .brosai/skills/<name>/SKILL.md
 *   ~/.brosai/rules/*.md, ~/.brosai/skills/<name>/SKILL.md
 */
export function loadContextFiles(cwd: string, opts?: { includeGlobal?: boolean; activeSkills?: string[] }): string {
  const includeGlobal = opts?.includeGlobal !== false;
  const sections: string[] = [];

  const rootFiles = ["AGENTS.md", "CLAUDE.md", ".cursorrules"].map((f) => join(cwd, f));
  for (const p of rootFiles) {
    const t = readSafe(p);
    if (t) sections.push(`### ${relative(cwd, p)}\n${t}`);
  }

  const ruleDirs = includeGlobal
    ? [join(cwd, ".brosai", "rules"), join(brosDir(), "rules")]
    : [join(cwd, ".brosai", "rules")];
  for (const d of ruleDirs) {
    for (const p of collectMarkdown(d)) {
      const t = readSafe(p);
      if (t) sections.push(`### rules/${basename(p)}\n${t}`);
    }
  }

  // Skills are indexed, not inlined: full SKILL.md bodies load on demand via the load_skill tool.
  // With a workspace selection active, only selected skills are indexed —
  // unselected ones stay installed but out of the prompt.
  const skills = resolveActiveSkills(cwd, includeGlobal);
  if (skills.length) {
    const lines = skills.map((s) => `- ${s.name} (${s.scope}): ${s.description || "no description"}`);
    sections.push(`### Available skills\nWhen a task matches a skill, call load_skill("<name>") first and follow its instructions.\n${lines.join("\n")}`);
  }

  if (!sections.length) return "";
  let out = "\n\n## Project instructions & skills\n\n";
  for (const s of sections) {
    if (out.length + s.length > MAX_CONTEXT_CHARS) { out += "\n…[context truncated]"; break; }
    out += s + "\n\n";
  }
  return out;
}
