import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, renameSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { listWorkspaceFiles } from "./fast.ts";
import type { ToolContext } from "./types.ts";

export const MAX_OUTPUT = 15_000;

/** Cap a tool result so a pathological output can't flood the context window. */
export function clip(s: string): string {
  if (s.length <= MAX_OUTPUT) return s;
  // Keep head + tail: command errors and final lines matter as much as the start.
  const head = Math.floor(MAX_OUTPUT * 0.7);
  const tail = MAX_OUTPUT - head;
  return s.slice(0, head) + `\n…[${s.length - MAX_OUTPUT} chars omitted]…\n` + s.slice(-tail);
}

export function isInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/** Resolve symlinks on the deepest existing ancestor so links can't point out of the workspace. */
function realish(p: string): string {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    try { return join(realpathSync(cur), ...tail.reverse()); } catch {
      const parent = dirname(cur);
      if (parent === cur) return p;
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
    }
  }
}

export function safePath(ctx: ToolContext, p: string): string {
  const abs = isAbsolute(p) ? resolve(p) : resolve(ctx.cwd, p);
  if (!isInside(ctx.cwd, abs)) throw new Error(`Path escapes workspace: ${p} — keep scratch clones/checkouts inside the workspace as subdirectories`);
  if (!isInside(realish(ctx.cwd), realish(abs))) throw new Error(`Path escapes workspace via symlink: ${p}`);
  return abs;
}

/** Atomic write that keeps the existing file's permission bits (e.g. the +x on scripts). */
export function writeAtomic(p: string, content: string): void {
  let mode = 0o666;
  try { mode = statSync(p).mode & 0o777; } catch {}
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode });
  renameSync(tmp, p);
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Locate old_string in content, trying progressively looser matches. Returns splice coords or a miss reason. */
export function locateEdit(content: string, oldS: string): { start: number; len: number } | { ambiguous: number } | null {
  // 1) exact
  let first = content.indexOf(oldS);
  if (first >= 0) {
    if (content.indexOf(oldS, first + oldS.length) >= 0) {
      let count = 2, at = content.indexOf(oldS, first + oldS.length);
      while ((at = content.indexOf(oldS, at + oldS.length)) >= 0) count++;
      return { ambiguous: count };
    }
    return { start: first, len: oldS.length };
  }
  // 2) read_file prints "N\t<line>" gutters — models sometimes copy them into old_string
  const guttered = oldS.split("\n").map((l) => l.replace(/^\s*\d+\t/, "")).join("\n");
  if (guttered !== oldS) {
    const hit = locateEdit(content, guttered);
    if (hit && "start" in hit) return hit;
    if (hit && "ambiguous" in hit) return hit;
  }
  // 3) whitespace-flexible: trailing spaces and indentation may differ from what the model saw
  const probe = guttered !== oldS ? guttered : oldS;
  const flex = new RegExp(probe.replace(/\r\n/g, "\n").split("\n").map(escRe).join("[ \\t]*\\r?\\n[ \\t]*"), "g");
  let m: RegExpExecArray | null, count = 0, found: { start: number; len: number } | null = null;
  while ((m = flex.exec(content))) {
    count++;
    if (count === 1) found = { start: m.index, len: m[0].length };
    if (count > 1) return { ambiguous: count };
    if (m[0].length === 0) flex.lastIndex++;
  }
  return found;
}

/** When old_string misses entirely, point the model at the closest region instead of a bare failure. */
export function editMissHint(content: string, oldS: string): string {
  const flines = content.split("\n");
  const needle = oldS.split("\n").map((l) => l.trim()).filter((l) => l.length >= 12).sort((a, b) => b.length - a.length)[0];
  if (needle) {
    const at = content.indexOf(needle);
    if (at >= 0) {
      const lineNo = content.slice(0, at).split("\n").length;
      const lo = Math.max(1, lineNo - 2), hi = Math.min(flines.length, lineNo + 2);
      const ctxLines = flines.slice(lo - 1, hi).map((l, i) => `${lo + i}\t${l}`).join("\n");
      return `Closest match near line ${lineNo}:\n${ctxLines}\nRetry edit_file with old_string copied exactly from these lines.`;
    }
  }
  return `File has ${flines.length} lines; re-read it and copy old_string verbatim, including whitespace.`;
}

/** Suggest similarly-named workspace paths when a tool gets a bad path. */
export async function pathHint(ctx: ToolContext, bad: string): Promise<string> {
  try {
    const norm = String(bad).replace(/\\/g, "/").replace(/^\.?\//, "");
    const parent = norm.includes("/") ? norm.slice(0, norm.lastIndexOf("/")) : "";
    const base = norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
    try {
      const dirAbs = safePath(ctx, parent || ".");
      if (existsSync(dirAbs) && statSync(dirAbs).isDirectory()) {
        const near = readdirSync(dirAbs).filter((e) => { const el = e.toLowerCase(); return el.includes(base) || base.includes(el); }).slice(0, 8);
        if (near.length) return `Similar names in ${parent || "."}: ${near.join(", ")}`;
      }
    } catch {}
    const files = await listWorkspaceFiles(ctx.cwd, ctx.cwd);
    const hits = files.filter((f) => { const b = f.split("/").pop()!.toLowerCase(); return b === base || b.includes(base) || base.includes(b); }).slice(0, 5);
    if (hits.length) return `Similar files: ${hits.join(", ")}`;
  } catch {}
  return "";
}

export function commandHint(r: { code: number; stderr: string }): string {
  const e = r.stderr;
  if (r.code === 127 || /not recognized|command not found/i.test(e))
    return "Hint: command not found — check the name and that it is on PATH (Windows: `where <cmd>`).";
  if (/no such file or directory|cannot find the (path|file) specified/i.test(e))
    return "Hint: a path in the command does not exist — check it with list_dir or glob.";
  if (/is not a git repository/i.test(e))
    return "Hint: not inside a git repository — run `git init` or cd into the repo first.";
  if (/permission denied/i.test(e))
    return "Hint: permission denied — check file locks/permissions; on Windows try a different shell invocation.";
  return "";
}

/**
 * Windows-only syntax traps seen repeatedly in real failed commands: refuse the
 * doomed invocation up front (one cheap failure with the fix spelled out)
 * instead of letting it die in cmd.exe and then again on the Git Bash
 * auto-retry. Returns "" when the command looks fine; never refuses on
 * non-Windows platforms where these are legitimate.
 */
export function inputHint(cmd: string): string {
  if (process.platform !== "win32") return "";
  const c = String(cmd);
  if (/\bcd\s+\/d\b/i.test(c))
    return "Not run: `cd /d` is cmd-only syntax that also breaks the Git Bash auto-retry (\"cd: too many arguments\"). Use plain `cd <dir> && ...` from the workspace root.";
  if (/(?:\bcd|\bpushd)\s+\/(?:c|Users|mnt)\b|\/workspace\b/.test(c))
    return "Not run: Unix-style paths (/c/..., /mnt/..., /workspace) do not exist on this Windows workspace. Use plain `cd <subdir> && ...` relative to the workspace root; the repo lives at C:\\Users\\saonb\\.brosai\\brosai-cli.";
  if (/\bpython3?\s+(?:-\S+\s+)*-c\s*["'][^"']*\n/.test(c))
    return "Not run: multi-line `python -c` bodies get mangled by cmd.exe. Write the code to a temp .py file with write_file, then run `python file.py`.";
  if (/<<\s*['"]?[A-Za-z_]/.test(c))
    return "Not run: heredoc bodies get mangled by cmd.exe. Write the script to a file with write_file and run it (`python file.py`).";
  if (/\bapt(?:-get)?\s+(?:install|update|upgrade)\b/i.test(c))
    return "Not run: there is no apt on Windows. Use winget, or `pip install <pkg>` for Python packages.";
  return "";
}

/**
 * Appended only when a Windows command already failed and was retried via Git
 * Bash: these constructs sometimes work in cmd.exe, so they are not refused up
 * front, but they explain a confusing failure of the retried command.
 */
export function softInputHint(cmd: string): string {
  const c = String(cmd);
  if (/2>\s*nul\b/i.test(c))
    return "Note: `2>nul` breaks under bash (it creates a file literally named `nul`) — delete that file and drop the redirect; stderr is useful.";
  if (/findstr[^|]*\|\s*(?:head|tail|grep)\b/i.test(c) || /\b(?:head|tail|grep)\b[^|]*\|\s*findstr/i.test(c))
    return "Note: findstr (cmd-only) piped into Unix-only filters (head/tail/grep) — pipe tools from one toolset only.";
  if (/\bpython3\b/.test(c))
    return "Note: `python3` is not on PATH here — use `python`.";
  return "";
}

export function globToRegex(glob: string, flags = ""): RegExp {
  let re = "", depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
        else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[" && glob.indexOf("]", i + 2) > 0) {
      const end = glob.indexOf("]", i + 2);
      let body = glob.slice(i + 1, end).replace(/[\\[\]]/g, "\\$&");
      if (body[0] === "!" || body[0] === "^") body = "^/" + body.slice(1);
      try { new RegExp(`[${body}]`); re += `[${body}]`; i = end; } catch { re += "\\["; }
    } else if (c === "{" && closingBrace(glob, i) > 0) { re += "(?:"; depth++; }
    else if (c === "}" && depth) { re += ")"; depth--; }
    else if (c === "," && depth) re += "|";
    else if ("\\^$.|+()[]{}".includes(c)) re += "\\" + c;
    else re += c;
  }
  return new RegExp(`^${re}$`, flags);
}

/** Index of the "}" matching the "{" at `open`, or -1 (then the brace is literal). */
function closingBrace(glob: string, open: number): number {
  for (let i = open, depth = 0; i < glob.length; i++) {
    if (glob[i] === "{") depth++;
    else if (glob[i] === "}" && --depth === 0) return i;
  }
  return -1;
}
