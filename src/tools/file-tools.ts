import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { isAbsolute, dirname, join, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { BinaryFileError, findGitBash, grepWorkspace, globMatcher, hasRipgrep, invalidateFileListCache, listWorkspaceFiles, readLineRange, runShell } from "./fast.ts";
import { MAX_OUTPUT, safePath, writeAtomic, locateEdit, editMissHint, pathHint, commandHint, inputHint, softInputHint, globToRegex, clip } from "./helpers.ts";
import type { ToolContext, ToolDef, ToolResult } from "./types.ts";

export const FILE_TOOLS: ToolDef[] = [
  {
    name: "read_file",
    description: "Read a text file with line numbers (max 2000 lines per call; page with offset/limit). Rejects binary files. NEVER guess paths — use glob or list_dir first when unsure; a wrong guess wastes a step.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer", description: "1-based start line" },
        limit: { type: "integer" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const p = safePath(ctx, args.path);
      if (!existsSync(p)) {
        const hint = await pathHint(ctx, args.path);
        return { ok: false, output: `File not found: ${args.path}${hint ? `. ${hint}` : ""}` };
      }
      if (statSync(p).isDirectory()) return { ok: false, output: `${args.path} is a directory; use list_dir` };
      try {
        const r = readLineRange(p, Number(args.offset) || 1, Number(args.limit) || 2000, MAX_OUTPUT);
        if (!r.lines.length) return { ok: true, output: r.size === 0 ? "(empty file)" : `(no lines in range; file has fewer than ${r.first} lines)` };
        const body = r.lines.map((l, i) => `${r.first + i}\t${l}`).join("\n");
        const next = r.first + r.lines.length;
        return { ok: true, output: r.more ? `${body}\n…[more lines available; continue with offset=${next}]` : body };
      } catch (e) {
        if (e instanceof BinaryFileError) return { ok: false, output: `${args.path}: ${e.message}; not read` };
        throw e;
      }
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a file in the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const p = safePath(ctx, args.path);
      mkdirSync(dirname(p), { recursive: true });
      writeAtomic(p, args.content);
      invalidateFileListCache();
      return { ok: true, output: `Wrote ${relative(ctx.cwd, p)} (${args.content.length} bytes)` };
    },
  },
  {
    name: "edit_file",
    description: "Replace an exact string in a file. Read the file first and copy old_string verbatim — whitespace must match. Fails if old_string is missing or not unique.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const p = safePath(ctx, args.path);
      if (!existsSync(p)) {
        const hint = await pathHint(ctx, args.path);
        return { ok: false, output: `File not found: ${args.path}${hint ? `. ${hint}` : ""}` };
      }
      const content = readFileSync(p, "utf8");
      let oldS: string = args.old_string, newS: string = args.new_string;
      // CRLF files: the model sees/produces LF-only text, so match and write in the file's own line endings
      if (content.includes("\r\n") && !oldS.includes("\r\n") && oldS.includes("\n")) {
        oldS = oldS.replace(/\n/g, "\r\n"); newS = newS.replace(/\r?\n/g, "\r\n");
      }
      if (!oldS) return { ok: false, output: "old_string must not be empty" };
      const hit = locateEdit(content, oldS);
      if (!hit) return { ok: false, output: `old_string not found in file. ${editMissHint(content, oldS)}` };
      if ("ambiguous" in hit) return { ok: false, output: `old_string appears ${hit.ambiguous} times; provide more context` };
      // slice-splice: no regex/replacement-pattern semantics at all
      writeAtomic(p, content.slice(0, hit.start) + newS + content.slice(hit.start + hit.len));
      invalidateFileListCache();
      return { ok: true, output: `Edited ${relative(ctx.cwd, p)}` };
    },
  },
  {
    name: "run_command",
    description: `Run a shell command in the workspace root (stdin closed; use 'cd dir && ...' for subdirs). Shell: ${process.platform === "win32" ? "cmd.exe — use dir/type/where/findstr; Unix-style commands (pipes, head, grep) auto-retry once via Git Bash when installed" : "bash -lc"}. Returns output and exit code.`,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_ms: { type: "integer" },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const cmd = String(args.command);
      // Repo-wide staging (`git add -A`, `git add .`, `git add --all`) is only
      // safe at the repo root. From a subdirectory it still stages the WHOLE
      // repo — including unrelated/untracked files — and from a non-repo dir
      // inside a parent repo it can try to hash an enormous tree (this once
      // pegged a VM for hours on `git add -A` inside ~/.brosai).
      if (/\bgit\s+(?:-C\s+\S+\s+)?add\s+(?:-A|--all|\.)(?=\s|$)/.test(cmd)) {
        const scoped = /\bgit\s+-C\s+(\S+)/.exec(cmd)?.[1];
        const probeDir = scoped ? join(ctx.cwd, scoped) : ctx.cwd;
        try {
          const top = execFileSync("git", ["-C", probeDir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
          const norm = (p: string) => resolve(p).replace(/[\\/]+$/, "").toLowerCase();
          if (top && norm(top) !== norm(probeDir)) {
            return { ok: false, output: `Blocked: \`git add -A\` here would stage the entire repo at ${top} (cwd is ${probeDir}). cd into the repo root, scope the paths (e.g. git add src/), or use git -C <repo> add -A if that is really intended.` };
          }
        } catch { /* not a repo / git missing — let the command fail naturally */ }
      }
      if (ctx.approve && !(await ctx.approve(args.command))) return { ok: false, output: "Command denied by user" };
      // Cheap up-front refusal of known-doomed invocations (cmd-only syntax that
      // also breaks the Git Bash auto-retry) — one failure with the fix spelled
      // out instead of two confusing ones.
      const inputWarn = inputHint(cmd);
      if (inputWarn) return { ok: false, output: inputWarn };
      const timeout = Math.min(Math.max(Number(args.timeout_ms) || 120_000, 1000), 600_000);
      // cmd.exe /c runs only the first line of a multi-line command and still exits 0.
      const multiline = process.platform === "win32" && /\n/.test(cmd.trim());
      const bashForLines = multiline ? findGitBash() : null;
      if (multiline && !bashForLines) return { ok: false, output: "Not run: cmd.exe would execute only the first line. Join the steps with && or write a script file and run it." };
      let r = await runShell(cmd, ctx.cwd, timeout, ctx.signal, bashForLines);
      let viaBash = !!bashForLines;
      // cmd.exe cannot parse Unix syntax — if it failed on an unknown command and Git Bash
      // exists, retry once under bash (same command string the user approved).
      if (process.platform === "win32" && !viaBash && r.code !== 0 && !r.timedOut && !r.cancelled
          && (/is not recognized as an internal or external command|command not found|was unexpected at this time|syntax of the command is incorrect/i.test(r.stderr)
            || (cmd.includes("/dev/null") && /cannot find the path specified/i.test(r.stderr)))) {
        const bash = findGitBash();
        if (bash) {
          const r2 = await runShell(cmd, ctx.cwd, timeout, ctx.signal, bash);
          r = r2; viaBash = true;
        }
      }
      invalidateFileListCache(); // commands can create/delete/rename files
      const notes = [r.timedOut ? `[timed out after ${Math.round(timeout / 1000)}s and killed]` : "", r.cancelled ? "[cancelled]" : "", viaBash ? (bashForLines ? "[ran via Git Bash: multi-line command]" : "[auto-retried via Git Bash]") : ""].filter(Boolean).join("\n");
      const hint = r.code !== 0 && !r.timedOut && !r.cancelled ? [commandHint(r), viaBash ? softInputHint(cmd) : ""].filter(Boolean).join(" ") : "";
      return {
        ok: r.code === 0 && !r.timedOut && !r.cancelled,
        output: `$ ${cmd}\n${r.stdout}${r.stderr ? "\n[stderr]\n" + r.stderr : ""}${hint ? "\n" + hint : ""}\n${notes ? notes + "\n" : ""}[exit ${r.code}]`,
      };
    },
  },
  {
    name: "glob",
    description: "Find workspace files by glob, e.g. 'src/**/*.{ts,tsx}' or '*.ts' (any depth). A directory name lists the files under it. Optional path limits the search to a folder. Respects .gitignore.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string", description: "Folder to search in; the pattern is relative to it" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const base = args.path ? safePath(ctx, String(args.path)) : ctx.cwd;
      if (!existsSync(base) || !statSync(base).isDirectory()) {
        const hint = await pathHint(ctx, String(args.path));
        return { ok: false, output: `Not a directory: ${args.path}${hint ? `. ${hint}` : ""}` };
      }
      let pattern = String(args.pattern).replace(/\\/g, "/");
      if (isAbsolute(pattern)) pattern = relative(base, pattern).replace(/\\/g, "/");
      pattern = pattern.replace(/^(\.\/)+/, "");
      if (pattern === ".." || pattern.startsWith("../")) return { ok: false, output: `Pattern is outside the search folder: ${args.pattern}` };
      const dir = pattern.replace(/\/+$/, "");
      const isDir = dir !== "" && existsSync(join(base, dir)) && statSync(join(base, dir)).isDirectory();
      if (isDir) pattern = `${dir}/**`;

      const files = await listWorkspaceFiles(ctx.cwd, base);
      const prefix = relative(ctx.cwd, base).replace(/\\/g, "/");
      const cut = prefix ? prefix.length + 1 : 0;
      const find = (flags: string) => {
        const match = globMatcher(globToRegex, pattern, flags);
        return files.filter((f) => match(f.slice(cut)));
      };
      let hits = find("");
      if (!hits.length) hits = find("i"); // wrong-case guesses like readme.md
      if (!hits.length) return { ok: true, output: `No matches (searched ${files.length} files)` };
      const total = hits.length;
      if (total > 500) {
        // too many to show: keep the most recently modified
        const mtime = new Map<string, number>();
        let n = 0;
        for (const f of hits) {
          // statSync is several times faster than thousands of async stats; yield now and then
          try { mtime.set(f, statSync(join(ctx.cwd, f)).mtimeMs); } catch {}
          if (++n % 4000 === 0) await new Promise<void>((r) => setImmediate(r));
        }
        hits = hits.sort((a, b) => (mtime.get(b) ?? 0) - (mtime.get(a) ?? 0)).slice(0, 500);
      }
      return { ok: true, output: hits.join("\n") + (total > 500 ? `\n…[${total - 500} older matches omitted; narrow the pattern or set path]` : "") };
    },
  },
  {
    name: "list_dir",
    description: "List directory contents (name, type, size). Optional recursive walk.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path relative to workspace (default: root)" },
        recursive: { type: "boolean", description: "Recurse into subdirectories (default false)" },
      },
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const p = safePath(ctx, args.path ?? ".");
      if (!existsSync(p)) {
        const hint = await pathHint(ctx, args.path ?? ".");
        return { ok: false, output: `Not found: ${args.path ?? "."}${hint ? `. ${hint}` : ""}` };
      }
      const st = statSync(p);
      if (!st.isDirectory()) return { ok: true, output: `${relative(ctx.cwd, p)}  (${st.size} bytes)` };
      const lines: string[] = [];
      const walk = (dir: string, depth: number, prefix: string) => {
        if (lines.length > 500 || depth > 8) return;
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const e of entries) {
          if (e.name === ".git" || (e.name.startsWith(".") && e.name !== ".env.example")) continue;
          const full = join(dir, e.name);
          const rel = relative(ctx.cwd, full);
          if (e.isDirectory()) {
            lines.push(`${prefix}${e.name}/`);
            if (args.recursive) walk(full, depth + 1, prefix + "  ");
          } else {
            let size = "";
            try { size = `  ${statSync(full).size}B`; } catch {}
            lines.push(`${prefix}${e.name}${size}`);
          }
          if (lines.length > 500) return;
        }
      };
      walk(p, 0, "");
      const more = lines.length > 500 ? "\n…[listing truncated at 500 entries; list a subdirectory]" : "";
      return { ok: true, output: clip(lines.length ? lines.slice(0, 500).join("\n") + more : "(empty directory)") };
    },
  },
  {
    name: "move_file",
    description: "Move or rename a file/dir within the workspace.",
    parameters: {
      type: "object",
      properties: { from: { type: "string" }, to: { type: "string" } },
      required: ["from", "to"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const src = safePath(ctx, args.from);
      const dst = safePath(ctx, args.to);
      if (!existsSync(src)) {
        const hint = await pathHint(ctx, args.from);
        return { ok: false, output: `Not found: ${args.from}${hint ? `. ${hint}` : ""}` };
      }
      if (existsSync(dst)) return { ok: false, output: `Destination exists: ${args.to}` };
      mkdirSync(dirname(dst), { recursive: true });
      renameSync(src, dst);
      invalidateFileListCache();
      return { ok: true, output: `Moved ${relative(ctx.cwd, src)} -> ${relative(ctx.cwd, dst)}` };
    },
  },
  {
    name: "grep",
    description: "Regex search of file contents (ripgrep if installed). Returns path:line:text.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string", description: "e.g. '*.ts'" },
        ignore_case: { type: "boolean" },
        context: { type: "integer", description: "Context lines (max 10)" },
        files_only: { type: "boolean" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      try { new RegExp(args.pattern); } catch (e) {
        // JS regex rejected it; ripgrep may still accept it (e.g. (?i) flags), so only fail when rg is unavailable
        if (!hasRipgrep()) return { ok: false, output: `Bad regex: ${e}` };
      }
      const abs = args.path ? safePath(ctx, args.path) : ctx.cwd;
      if (!existsSync(abs)) return { ok: false, output: `Not found: ${args.path}` };
      const target = relative(ctx.cwd, abs) || ".";
      const out = await grepWorkspace({
        pattern: String(args.pattern), cwd: ctx.cwd, target, glob: args.glob ? String(args.glob) : undefined,
        ignoreCase: args.ignore_case === true, context: Math.max(0, Number(args.context) || 0), filesOnly: args.files_only === true,
        maxResults: 300, signal: ctx.signal,
      }, globToRegex, abs);
      if (out.startsWith("Bad regex:")) return { ok: false, output: out };
      return { ok: true, output: clip(out) };
    },
  },
];
